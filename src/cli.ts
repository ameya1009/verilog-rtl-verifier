#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseVerilog } from "./parser.ts";
import { lintModules } from "./rules.ts";
import { checkTestbenches } from "./tbChecker.ts";
import { runVectorSuite } from "./testbench.ts";
import type { Diagnostic, ModuleAst, SimulationResult, VectorTestSuite } from "./types.ts";

export interface LintReport {
  command: "lint" | "check";
  files: string[];
  modules: string[];
  strict: boolean;
  errorCount: number;
  warningCount: number;
  diagnostics: Diagnostic[];
  simulation?: SimulationResult;
  passed: boolean;
}

interface ParsedCliArgs {
  command: "lint" | "sim" | "check" | "help";
  files: string[];
  tbPath?: string;
  topModule?: string;
  strict: boolean;
  json: boolean;
  error?: string;
}

function parseArgs(argv: string[]): ParsedCliArgs {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    return { command: "help", files: [], strict: false, json: false };
  }

  const cmd = argv[0];
  if (cmd !== "lint" && cmd !== "sim" && cmd !== "check") {
    return {
      command: "help",
      files: [],
      strict: false,
      json: false,
      error: `Unknown command '${cmd}'. Expected 'lint', 'sim', or 'check'.`,
    };
  }

  const files: string[] = [];
  let tbPath: string | undefined;
  let topModule: string | undefined;
  let strict = false;
  let json = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--tb") {
      if (i + 1 >= argv.length) {
        return {
          command: cmd,
          files,
          strict,
          json,
          error: "Missing file path after '--tb'.",
        };
      }
      tbPath = argv[++i];
    } else if (arg === "--top") {
      if (i + 1 >= argv.length) {
        return {
          command: cmd,
          files,
          strict,
          json,
          error: "Missing module name after '--top'.",
        };
      }
      topModule = argv[++i];
    } else if (arg === "-h" || arg === "--help") {
      return { command: "help", files: [], strict: false, json: false };
    } else if (arg.startsWith("-")) {
      return {
        command: cmd,
        files,
        strict,
        json,
        error: `Unknown option '${arg}'.`,
      };
    } else {
      files.push(arg);
    }
  }

  if (files.length === 0) {
    return {
      command: cmd,
      files,
      tbPath,
      topModule,
      strict,
      json,
      error: "At least one Verilog/SystemVerilog source file must be provided.",
    };
  }

  if (cmd === "sim" && !tbPath) {
    return {
      command: cmd,
      files,
      tbPath,
      topModule,
      strict,
      json,
      error: "The 'sim' command requires '--tb <vectors.json>'.",
    };
  }

  return { command: cmd, files, tbPath, topModule, strict, json };
}

function formatDiagnostic(d: Diagnostic): string {
  const sev = d.severity.toUpperCase();
  const base = `[${d.ruleId}] ${sev} ${d.location.file}:${d.location.line}:${d.location.column} - ${d.message}`;
  return d.hint ? `${base}\n  hint: ${d.hint}` : base;
}

function printHelp(): string {
  return [
    "verilog-rtl-verifier (rtl-verify) — Static Verilog/RTL Linter, TB Checker & Simulator",
    "",
    "Usage:",
    "  node src/cli.ts lint <files...> [--strict] [--json]",
    "  node src/cli.ts sim <files...> --tb <vectors.json> [--top <module>] [--json]",
    "  node src/cli.ts check <files...> [--tb <vectors.json>] [--strict] [--json]",
    "",
    "Exit Codes:",
    "  0  Clean or warnings-only (without --strict)",
    "  1  Any error diagnostic, warning under --strict, invalid CLI usage, or simulation failure",
  ].join("\n");
}

export function runAnalysis(
  fileEntries: { file: string; source: string }[],
  strict = false,
): { modules: ModuleAst[]; diagnostics: Diagnostic[] } {
  const allModules: ModuleAst[] = [];
  const allDiagnostics: Diagnostic[] = [];

  for (const entry of fileEntries) {
    const parsed = parseVerilog(entry.source, entry.file);
    allModules.push(...parsed.modules);
    allDiagnostics.push(...parsed.diagnostics);
  }

  const ruleDiags = lintModules(allModules, { strict });
  const tbDiags = checkTestbenches(allModules, { strict });
  allDiagnostics.push(...ruleDiags, ...tbDiags);

  return { modules: allModules, diagnostics: allDiagnostics };
}

export function executeCli(argv: string[]): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const args = parseArgs(argv);
  if (args.error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${args.error}\n\n${printHelp()}\n`,
    };
  }
  if (args.command === "help") {
    return { exitCode: 0, stdout: `${printHelp()}\n`, stderr: "" };
  }

  const fileEntries: { file: string; source: string }[] = [];
  for (const f of args.files) {
    try {
      const resolved = resolve(f);
      const source = readFileSync(resolved, "utf8");
      fileEntries.push({ file: f, source });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Error reading Verilog file '${f}': ${msg}\n`,
      };
    }
  }

  let vectorSuite: VectorTestSuite | undefined;
  if (args.tbPath) {
    try {
      const rawTb = readFileSync(resolve(args.tbPath), "utf8");
      vectorSuite = JSON.parse(rawTb) as VectorTestSuite;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Error loading testbench vector JSON '${args.tbPath}': ${msg}\n`,
      };
    }
  }

  if (args.command === "sim") {
    const parsedModules: ModuleAst[] = [];
    const parseDiags: Diagnostic[] = [];
    for (const entry of fileEntries) {
      const p = parseVerilog(entry.source, entry.file);
      parsedModules.push(...p.modules);
      parseDiags.push(...p.diagnostics);
    }

    if (parseDiags.some((d) => d.severity === "error")) {
      if (args.json) {
        return {
          exitCode: 1,
          stdout: JSON.stringify(
            {
              command: "sim",
              passed: false,
              diagnostics: parseDiags,
            },
            null,
            2,
          ) + "\n",
          stderr: "",
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: parseDiags.map(formatDiagnostic).join("\n") + "\n",
      };
    }

    let simResult: SimulationResult;
    try {
      simResult = runVectorSuite(parsedModules, vectorSuite!, args.topModule);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, stdout: "", stderr: `Simulation error: ${msg}\n` };
    }

    if (args.json) {
      return {
        exitCode: simResult.passed ? 0 : 1,
        stdout: JSON.stringify(simResult, null, 2) + "\n",
        stderr: "",
      };
    }

    const lines: string[] = [
      `Simulation top: ${simResult.topModule} (${simResult.passedVectors}/${simResult.totalVectors} vectors passed, ${simResult.totalCycles} cycles)`,
    ];
    for (const r of simResult.results) {
      const status = r.passed ? "PASS" : "FAIL";
      lines.push(`  [${status}] #${r.index + 1} (cycle ${r.cycle}): ${r.description}`);
      for (const m of r.mismatches) {
        lines.push(
          `    mismatch ${m.signal}: expected ${m.expectedHex} (${m.expectedBin}), got ${m.actualHex} (${m.actualBin})`,
        );
      }
    }
    for (const d of simResult.diagnostics) {
      lines.push(formatDiagnostic(d));
    }

    return {
      exitCode: simResult.passed ? 0 : 1,
      stdout: lines.join("\n") + "\n",
      stderr: "",
    };
  }

  // 'lint' or 'check'
  const { modules, diagnostics } = runAnalysis(fileEntries, args.strict);
  let simResult: SimulationResult | undefined;

  if (args.command === "check" && vectorSuite && !diagnostics.some((d) => d.severity === "error")) {
    try {
      simResult = runVectorSuite(modules, vectorSuite, args.topModule);
      diagnostics.push(...simResult.diagnostics);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { exitCode: 1, stdout: "", stderr: `Simulation error: ${msg}\n` };
    }
  }

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  const simPassed = simResult ? simResult.passed : true;
  const passed = errorCount === 0 && simPassed;

  const report: LintReport = {
    command: args.command,
    files: args.files,
    modules: modules.map((m) => m.name),
    strict: args.strict,
    errorCount,
    warningCount,
    diagnostics,
    ...(simResult ? { simulation: simResult } : {}),
    passed,
  };

  if (args.json) {
    return {
      exitCode: passed ? 0 : 1,
      stdout: JSON.stringify(report, null, 2) + "\n",
      stderr: "",
    };
  }

  const lines: string[] = [];
  if (diagnostics.length === 0) {
    lines.push(
      `OK: ${modules.length} module(s) checked (${modules.map((m) => m.name).join(", ") || "none"}), 0 errors, 0 warnings.`,
    );
  } else {
    for (const d of diagnostics) {
      lines.push(formatDiagnostic(d));
    }
    lines.push(`Summary: ${errorCount} error(s), ${warningCount} warning(s).`);
  }

  if (simResult) {
    lines.push(
      `Simulation top: ${simResult.topModule} (${simResult.passedVectors}/${simResult.totalVectors} vectors passed, ${simResult.totalCycles} cycles)`,
    );
    for (const r of simResult.results) {
      if (!r.passed) {
        lines.push(`  [FAIL] #${r.index + 1} (cycle ${r.cycle}): ${r.description}`);
        for (const m of r.mismatches) {
          lines.push(
            `    mismatch ${m.signal}: expected ${m.expectedHex} (${m.expectedBin}), got ${m.actualHex} (${m.actualBin})`,
          );
        }
      }
    }
  }

  return {
    exitCode: passed ? 0 : 1,
    stdout: lines.join("\n") + "\n",
    stderr: "",
  };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const result = executeCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
