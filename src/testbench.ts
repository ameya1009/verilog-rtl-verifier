import {
  RtlSimulator,
  formatBin,
  formatHex,
  makeKnownValue,
  makeUnknownValue,
  maskForWidth,
  parseLiteralToLogic,
} from "./evaluator.ts";
import type { LogicValue } from "./evaluator.ts";
import { parseNumberLiteral } from "./parser.ts";
import type {
  ModuleAst,
  SimulationResult,
  SourceLocation,
  VectorCaseResult,
  VectorExpectMismatch,
  VectorTestSuite,
  VectorValue,
} from "./types.ts";

const DUMMY_LOC: SourceLocation = { file: "<vectors>", line: 1, column: 1 };

export function parseVectorValue(raw: VectorValue, width: number): LogicValue {
  if (typeof raw === "number") {
    return makeKnownValue(BigInt(Math.trunc(raw)), width, false);
  }
  const s = raw.trim();
  if (/^[xXzZ]+$/.test(s)) {
    return makeUnknownValue(width, false);
  }
  if (s.includes("'")) {
    const lit = parseNumberLiteral(s, DUMMY_LOC);
    return parseLiteralToLogic(lit, width);
  }
  if (s.startsWith("0x") || s.startsWith("0X")) {
    return makeKnownValue(BigInt(s), width, false);
  }
  if (s.startsWith("0b") || s.startsWith("0B")) {
    return makeKnownValue(BigInt(s), width, false);
  }
  return makeKnownValue(BigInt(s), width, false);
}

export function runVectorSuite(
  modules: ModuleAst[],
  suite: VectorTestSuite,
  topOverride?: string,
): SimulationResult {
  const topModule = topOverride ?? suite.topModule;
  const paramOverrides = new Map<string, bigint>();
  if (suite.parameters) {
    for (const [k, v] of Object.entries(suite.parameters)) {
      if (typeof v === "number") {
        paramOverrides.set(k, BigInt(Math.trunc(v)));
      } else {
        const lv = parseVectorValue(v, 32);
        paramOverrides.set(k, lv.value);
      }
    }
  }

  const sim = new RtlSimulator(modules, topModule, paramOverrides);
  let totalCycles = 0;

  if (!sim.isHalted() && suite.reset) {
    const activeLow = suite.reset.activeLow ?? true;
    const activeVal = activeLow ? 0n : 1n;
    const inactiveVal = activeLow ? 1n : 0n;
    const rstCycles = suite.reset.cycles ?? 1;

    sim.setInput(suite.reset.signal, activeVal);
    const rstEdges = new Map<string, "posedge" | "negedge">();
    rstEdges.set(suite.reset.signal, activeLow ? "negedge" : "posedge");
    sim.triggerEdges(rstEdges);

    if (suite.clock) {
      for (let c = 0; c < rstCycles && !sim.isHalted(); c += 1) {
        sim.stepClock(suite.clock);
        totalCycles += 1;
      }
    }
    sim.setInput(suite.reset.signal, inactiveVal);
    sim.settleCombinational();
  }

  const results: VectorCaseResult[] = [];
  let passedVectors = 0;
  let failedVectors = 0;

  for (let idx = 0; idx < suite.vectors.length; idx += 1) {
    const vec = suite.vectors[idx];
    const formattedInputs: Record<string, string> = {};

    for (const [sigName, rawVal] of Object.entries(vec.inputs)) {
      const w = sim.getPortWidth(sigName) ?? 1;
      const lv = parseVectorValue(rawVal, w);
      sim.setInput(sigName, lv.value, lv.xMask);
      formattedInputs[sigName] = formatHex(lv);
    }

    sim.settleCombinational();

    const cyclesToRun = vec.cycles ?? (suite.clock ? 1 : 0);
    if (suite.clock && cyclesToRun > 0) {
      for (let c = 0; c < cyclesToRun && !sim.isHalted(); c += 1) {
        sim.stepClock(suite.clock);
        totalCycles += 1;
      }
    }

    const mismatches: VectorExpectMismatch[] = [];
    for (const [sigName, expectedRaw] of Object.entries(vec.expect)) {
      const actual = sim.getSignal(sigName);
      if (!actual) {
        mismatches.push({
          signal: sigName,
          expectedHex: String(expectedRaw),
          expectedBin: String(expectedRaw),
          actualHex: "<missing>",
          actualBin: "<missing>",
        });
        continue;
      }
      const expected = parseVectorValue(expectedRaw, actual.width);
      const mask = maskForWidth(actual.width);
      const actV = actual.value & mask;
      const actX = actual.xMask & mask;
      const expV = expected.value & mask;
      const expX = expected.xMask & mask;
      if (actV !== expV || actX !== expX) {
        mismatches.push({
          signal: sigName,
          expectedHex: formatHex(expected),
          expectedBin: formatBin(expected),
          actualHex: formatHex(actual),
          actualBin: formatBin(actual),
        });
      }
    }

    const passed = !sim.isHalted() && mismatches.length === 0;
    if (passed) passedVectors += 1;
    else failedVectors += 1;

    results.push({
      index: idx,
      description: vec.description ?? `Vector #${idx + 1}`,
      passed,
      cycle: totalCycles,
      inputs: formattedInputs,
      mismatches,
    });
  }

  const diagnostics = sim.getDiagnostics();
  const hasDiagErrors = diagnostics.some((d) => d.severity === "error");

  return {
    topModule,
    passed: failedVectors === 0 && !hasDiagErrors,
    totalVectors: suite.vectors.length,
    passedVectors,
    failedVectors,
    totalCycles,
    diagnostics,
    results,
  };
}
