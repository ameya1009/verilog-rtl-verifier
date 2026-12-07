import { buildParamMap, evalConstExpr, evalRangeWidth } from "./rules.ts";
import type {
  Diagnostic,
  ExprAst,
  ModuleAst,
  PortDecl,
  SignalDecl,
  SourceLocation,
  StmtAst,
} from "./types.ts";

export interface TbCheckOptions {
  strict?: boolean;
}

export function isTestbenchModule(mod: ModuleAst): boolean {
  if (mod.ports.length === 0) {
    return (
      mod.initialBlocks.length > 0 ||
      mod.instances.length > 0 ||
      /(^tb_|_tb$|testbench)/i.test(mod.name)
    );
  }
  return false;
}

function exprHasCaseEquality(expr: ExprAst): boolean {
  switch (expr.kind) {
    case "binary":
      if (expr.op === "===" || expr.op === "!==" || expr.op === "==" || expr.op === "!=") {
        return true;
      }
      return exprHasCaseEquality(expr.left) || exprHasCaseEquality(expr.right);
    case "unary":
      return exprHasCaseEquality(expr.operand);
    case "ternary":
      return (
        exprHasCaseEquality(expr.cond) ||
        exprHasCaseEquality(expr.thenExpr) ||
        exprHasCaseEquality(expr.elseExpr)
      );
    default:
      return false;
  }
}

interface StmtScan {
  hasTermination: boolean;
  hasSelfCheck: boolean;
  assignmentsBySignal: Map<string, { values: (bigint | undefined)[]; hasInversion: boolean; count: number }>;
}

function scanStmt(stmt: StmtAst, out: StmtScan): void {
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.statements) scanStmt(s, out);
      break;
    case "syscall":
      if (stmt.name === "$finish" || stmt.name === "$stop") {
        out.hasTermination = true;
      }
      if (stmt.name === "$error" || stmt.name === "$fatal") {
        out.hasSelfCheck = true;
      }
      break;
    case "assert":
      out.hasSelfCheck = true;
      break;
    case "if":
      out.hasSelfCheck = true;
      if (exprHasCaseEquality(stmt.cond)) {
        out.hasSelfCheck = true;
      }
      scanStmt(stmt.thenBranch, out);
      if (stmt.elseBranch) scanStmt(stmt.elseBranch, out);
      break;
    case "case":
      out.hasSelfCheck = true;
      for (const item of stmt.items) scanStmt(item.body, out);
      if (stmt.defaultBranch) scanStmt(stmt.defaultBranch, out);
      break;
    case "for":
      scanStmt(stmt.body, out);
      break;
    case "repeat":
      scanStmt(stmt.body, out);
      break;
    case "delay":
      if (stmt.stmt) scanStmt(stmt.stmt, out);
      break;
    case "event":
      if (stmt.stmt) scanStmt(stmt.stmt, out);
      break;
    case "assign": {
      if (stmt.target.kind === "ident") {
        const name = stmt.target.name;
        const entry = out.assignmentsBySignal.get(name) ?? {
          values: [],
          hasInversion: false,
          count: 0,
        };
        entry.count += 1;
        if (stmt.value.kind === "number") {
          entry.values.push(stmt.value.value);
        } else if (
          stmt.value.kind === "unary" &&
          (stmt.value.op === "~" || stmt.value.op === "!") &&
          stmt.value.operand.kind === "ident" &&
          stmt.value.operand.name === name
        ) {
          entry.hasInversion = true;
        } else {
          entry.values.push(undefined);
        }
        out.assignmentsBySignal.set(name, entry);
      }
      break;
    }
    case "empty":
      break;
  }
}

function isClockPortName(name: string): boolean {
  return /^(clk|clock|clk_i|i_clk|clk_in)$/i.test(name);
}

function isResetPortName(name: string): boolean {
  return /^(rst|rst_n|rstn|reset|reset_n|resetn|resetn_i|rst_ni|arst|arst_n)$/i.test(name);
}

function inferSimpleExprWidth(
  expr: ExprAst,
  sigWidths: Map<string, number>,
  params: Map<string, bigint>,
): number | undefined {
  switch (expr.kind) {
    case "number":
      return expr.isUnsized ? undefined : expr.width;
    case "ident":
      return sigWidths.get(expr.name);
    case "index":
      return 1;
    case "slice": {
      if (expr.indexedDirection) {
        const w = evalConstExpr(expr.lsb, params);
        return w !== undefined ? Number(w) : undefined;
      }
      const msb = evalConstExpr(expr.msb, params);
      const lsb = evalConstExpr(expr.lsb, params);
      if (msb === undefined || lsb === undefined) return undefined;
      return Number((msb >= lsb ? msb - lsb : lsb - msb) + 1n);
    }
    case "concat": {
      let sum = 0;
      for (const p of expr.parts) {
        const w = inferSimpleExprWidth(p, sigWidths, params);
        if (w === undefined) return undefined;
        sum += w;
      }
      return sum;
    }
    case "repeat": {
      const c = evalConstExpr(expr.count, params);
      const w = inferSimpleExprWidth(expr.expr, sigWidths, params);
      return c !== undefined && w !== undefined ? Number(c) * w : undefined;
    }
    default:
      return undefined;
  }
}

export function checkTestbenches(
  modules: ModuleAst[],
  options: TbCheckOptions = {},
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const moduleMap = new Map<string, ModuleAst>();
  for (const m of modules) {
    moduleMap.set(m.name, m);
  }

  const tbModules = modules.filter((m) => isTestbenchModule(m));

  for (const tb of tbModules) {
    // TB001: No DUT instantiated
    if (tb.instances.length === 0) {
      diagnostics.push({
        ruleId: "TB001",
        severity: "error",
        message: `Testbench '${tb.name}' instantiates no DUT module`,
        location: tb.location,
        hint: "Instantiate the design under test inside the testbench module.",
      });
    }

    const tbParams = buildParamMap(tb.parameters);
    const tbSignals = new Map<string, SignalDecl>();
    const tbWidths = new Map<string, number>();
    for (const s of tb.signals) {
      tbSignals.set(s.name, s);
      const w = s.kind === "integer" ? 32 : evalRangeWidth(s.range, tbParams);
      if (w !== undefined) {
        tbWidths.set(s.name, w);
      }
    }

    const scan: StmtScan = {
      hasTermination: false,
      hasSelfCheck: tb.assertions.length > 0,
      assignmentsBySignal: new Map(),
    };
    for (const init of tb.initialBlocks) {
      scanStmt(init.body, scan);
    }
    for (const alw of tb.alwaysBlocks) {
      scanStmt(alw.body, scan);
    }

    // TB002: DUT instantiation port-map / direction / bit-width mismatch
    const connectedClockSignals = new Set<string>();
    const connectedResetSignals = new Set<string>();

    for (const inst of tb.instances) {
      const dut = moduleMap.get(inst.moduleName);
      if (!dut) continue;

      const overrides = new Map<string, bigint>();
      for (let i = 0; i < inst.paramOverrides.length; i += 1) {
        const ov = inst.paramOverrides[i];
        const val = evalConstExpr(ov.expr, tbParams);
        const pName = ov.paramName ?? dut.parameters[i]?.name;
        if (val !== undefined && pName) {
          overrides.set(pName, val);
        }
      }
      const dutParams = buildParamMap(dut.parameters, overrides);
      const seenPorts = new Set<string>();
      const usesNamed = inst.connections.some((c) => c.portName !== undefined);

      for (let i = 0; i < inst.connections.length; i += 1) {
        const conn = inst.connections[i];
        const dutPort: PortDecl | undefined = conn.portName
          ? dut.ports.find((p) => p.name === conn.portName)
          : dut.ports[i];

        if (conn.portName) {
          seenPorts.add(conn.portName);
          if (!dutPort) {
            diagnostics.push({
              ruleId: "TB002",
              severity: "error",
              message: `Unknown DUT port '.${conn.portName}' on '${inst.instanceName}' (${dut.name})`,
              location: conn.location,
            });
            continue;
          }
        }

        if (!dutPort) continue;

        if (conn.isExplicitOpen) {
          if (dutPort.direction === "input") {
            diagnostics.push({
              ruleId: "TB002",
              severity: "error",
              message: `DUT input port '.${dutPort.name}()' is left open in testbench '${tb.name}'`,
              location: conn.location,
            });
          }
          continue;
        }

        if (!conn.expr) continue;

        if (conn.expr.kind === "ident") {
          const tbSig = tbSignals.get(conn.expr.name);
          if (!tbSig && !tbParams.has(conn.expr.name)) {
            diagnostics.push({
              ruleId: "TB002",
              severity: "error",
              message: `Undeclared testbench signal '${conn.expr.name}' connected to DUT port '${dutPort.name}'`,
              location: conn.location,
            });
          } else if (tbSig) {
            if (dutPort.direction === "output" && (tbSig.kind === "reg" || tbSig.kind === "integer")) {
              diagnostics.push({
                ruleId: "TB002",
                severity: "error",
                message: `DUT output port '${dutPort.name}' cannot drive testbench ${tbSig.kind} '${tbSig.name}'`,
                location: conn.location,
                hint: `Declare '${tbSig.name}' as 'wire' or 'logic'.`,
              });
            }
          }

          if (dutPort.direction === "input") {
            if (isClockPortName(dutPort.name)) {
              connectedClockSignals.add(conn.expr.name);
            }
            if (isResetPortName(dutPort.name)) {
              connectedResetSignals.add(conn.expr.name);
            }
          }
        }

        const dutPortWidth = evalRangeWidth(dutPort.range, dutParams);
        const connWidth = inferSimpleExprWidth(conn.expr, tbWidths, tbParams);
        if (dutPortWidth !== undefined && connWidth !== undefined && dutPortWidth !== connWidth) {
          diagnostics.push({
            ruleId: "TB002",
            severity: "error",
            message: `DUT port '${dutPort.name}' width mismatch: DUT expects ${dutPortWidth}-bit, testbench connects ${connWidth}-bit`,
            location: conn.location,
          });
        }
      }

      if (usesNamed) {
        for (const p of dut.ports) {
          if (!seenPorts.has(p.name)) {
            diagnostics.push({
              ruleId: "TB002",
              severity: "error",
              message: `Missing DUT port connection '.${p.name}' on instance '${inst.instanceName}'`,
              location: inst.location,
            });
          }
        }
      } else if (inst.connections.length !== dut.ports.length) {
        diagnostics.push({
          ruleId: "TB002",
          severity: "error",
          message: `DUT port count mismatch on '${inst.instanceName}': expected ${dut.ports.length}, got ${inst.connections.length}`,
          location: inst.location,
        });
      }
    }

    // TB003: Missing $finish / $stop
    if (!scan.hasTermination) {
      diagnostics.push({
        ruleId: "TB003",
        severity: "warning",
        message: `Testbench '${tb.name}' lacks simulation termination ('$finish' or '$stop')`,
        location: tb.location,
        hint: "Add '$finish;' at the end of the test sequence.",
      });
    }

    // TB004: Missing clock toggle or reset stimulus for clocked/reset DUT
    for (const clkSig of connectedClockSignals) {
      const info = scan.assignmentsBySignal.get(clkSig);
      const hasToggle =
        info !== undefined && (info.hasInversion || info.count >= 2);
      if (!hasToggle) {
        diagnostics.push({
          ruleId: "TB004",
          severity: "warning",
          message: `Testbench '${tb.name}' connects clock signal '${clkSig}' without a recognizable clock toggle`,
          location: tb.location,
          hint: `Add a clock generator such as 'always #5 ${clkSig} = ~${clkSig};'.`,
        });
      }
    }

    for (const rstSig of connectedResetSignals) {
      const info = scan.assignmentsBySignal.get(rstSig);
      const hasTransition =
        info !== undefined &&
        (info.count >= 2 ||
          info.hasInversion ||
          new Set(info.values.filter((v) => v !== undefined)).size >= 2);
      if (!hasTransition) {
        diagnostics.push({
          ruleId: "TB004",
          severity: "warning",
          message: `Testbench '${tb.name}' connects reset signal '${rstSig}' without reset assertion/deassertion stimulus`,
          location: tb.location,
          hint: `Assert and deassert '${rstSig}' in 'initial' (e.g., '${rstSig} = 0; #15 ${rstSig} = 1;').`,
        });
      }
    }

    // TB005: Non-self-checking testbench
    if (!scan.hasSelfCheck) {
      diagnostics.push({
        ruleId: "TB005",
        severity: "warning",
        message: `Testbench '${tb.name}' is not self-checking (no 'if', '===', '$error', or 'assert' checks found)`,
        location: tb.location,
        hint: "Add conditional output checks (e.g., 'if (out !== expected) $error(...)') so failures are detected automatically.",
      });
    }
  }

  if (options.strict) {
    return diagnostics.map((d) =>
      d.severity === "warning" ? { ...d, severity: "error" } : d,
    );
  }
  return diagnostics;
}
