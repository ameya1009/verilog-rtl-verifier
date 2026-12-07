import type {
  AlwaysBlock,
  Diagnostic,
  ExprAst,
  ModuleAst,
  ParamDecl,
  PortDecl,
  RangeAst,
  SignalDecl,
  SourceLocation,
  StmtAst,
} from "./types.ts";

export interface LintOptions {
  strict?: boolean;
}

export function evalConstExpr(
  expr: ExprAst,
  params: Map<string, bigint>,
): bigint | undefined {
  switch (expr.kind) {
    case "number":
      return expr.hasX || expr.hasZ ? undefined : expr.value;
    case "ident":
      return params.get(expr.name);
    case "unary": {
      const val = evalConstExpr(expr.operand, params);
      if (val === undefined) return undefined;
      switch (expr.op) {
        case "+":
          return val;
        case "-":
          return -val;
        case "!":
          return val === 0n ? 1n : 0n;
        case "~":
          return ~val;
        default:
          return undefined;
      }
    }
    case "binary": {
      const l = evalConstExpr(expr.left, params);
      const r = evalConstExpr(expr.right, params);
      if (l === undefined || r === undefined) return undefined;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0n ? undefined : l / r;
        case "%":
          return r === 0n ? undefined : l % r;
        case "<<":
        case "<<<":
          return l << r;
        case ">>":
        case ">>>":
          return l >> r;
        case "&":
          return l & r;
        case "|":
          return l | r;
        case "^":
          return l ^ r;
        case "==":
        case "===":
          return l === r ? 1n : 0n;
        case "!=":
        case "!==":
          return l !== r ? 1n : 0n;
        case "<":
          return l < r ? 1n : 0n;
        case "<=":
          return l <= r ? 1n : 0n;
        case ">":
          return l > r ? 1n : 0n;
        case ">=":
          return l >= r ? 1n : 0n;
        case "&&":
          return l !== 0n && r !== 0n ? 1n : 0n;
        case "||":
          return l !== 0n || r !== 0n ? 1n : 0n;
        default:
          return undefined;
      }
    }
    case "ternary": {
      const c = evalConstExpr(expr.cond, params);
      if (c === undefined) return undefined;
      return c !== 0n
        ? evalConstExpr(expr.thenExpr, params)
        : evalConstExpr(expr.elseExpr, params);
    }
    case "call": {
      if (expr.name === "$clog2" && expr.args.length === 1) {
        const v = evalConstExpr(expr.args[0], params);
        if (v === undefined || v <= 0n) return undefined;
        let n = v - 1n;
        let bits = 0n;
        while (n > 0n) {
          bits += 1n;
          n >>= 1n;
        }
        return bits;
      }
      if ((expr.name === "$signed" || expr.name === "$unsigned") && expr.args.length === 1) {
        return evalConstExpr(expr.args[0], params);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

export function buildParamMap(
  parameters: ParamDecl[],
  overrides?: Map<string, bigint>,
): Map<string, bigint> {
  const map = new Map<string, bigint>();
  for (const p of parameters) {
    if (overrides && !p.isLocal && overrides.has(p.name)) {
      map.set(p.name, overrides.get(p.name)!);
      continue;
    }
    const val = evalConstExpr(p.defaultValue, map);
    if (val !== undefined) {
      map.set(p.name, val);
    }
  }
  return map;
}

export function evalRangeWidth(
  range: RangeAst | undefined,
  params: Map<string, bigint>,
): number | undefined {
  if (!range) return 1;
  const msb = evalConstExpr(range.msb, params);
  const lsb = evalConstExpr(range.lsb, params);
  if (msb === undefined || lsb === undefined) return undefined;
  const diff = msb >= lsb ? msb - lsb : lsb - msb;
  return Number(diff + 1n);
}

interface WidthRange {
  min: number;
  max: number;
  adaptsToTarget?: boolean;
  unsizedValue?: bigint;
}

function inferExprWidthRange(
  expr: ExprAst,
  sigWidths: Map<string, number>,
  params: Map<string, bigint>,
): WidthRange | undefined {
  switch (expr.kind) {
    case "number": {
      if (!expr.isUnsized && expr.width !== undefined) {
        return { min: expr.width, max: expr.width };
      }
      // SV unsized fill literals '0, '1, 'x, 'z adapt to any width
      if (
        expr.raw === "'0" ||
        expr.raw === "'1" ||
        expr.raw === "'x" ||
        expr.raw === "'X" ||
        expr.raw === "'z" ||
        expr.raw === "'Z"
      ) {
        return { min: 1, max: 1, adaptsToTarget: true, unsizedValue: expr.value ?? 0n };
      }
      return {
        min: 1,
        max: 32,
        adaptsToTarget: true,
        unsizedValue: expr.value,
      };
    }
    case "ident": {
      if (params.has(expr.name)) {
        return {
          min: 1,
          max: 32,
          adaptsToTarget: true,
          unsizedValue: params.get(expr.name),
        };
      }
      const w = sigWidths.get(expr.name);
      return w !== undefined ? { min: w, max: w } : undefined;
    }
    case "index":
      return { min: 1, max: 1 };
    case "slice": {
      if (expr.indexedDirection) {
        const w = evalConstExpr(expr.lsb, params);
        if (w === undefined) return undefined;
        const n = Number(w);
        return { min: n, max: n };
      }
      const msb = evalConstExpr(expr.msb, params);
      const lsb = evalConstExpr(expr.lsb, params);
      if (msb === undefined || lsb === undefined) return undefined;
      const w = Number((msb >= lsb ? msb - lsb : lsb - msb) + 1n);
      return { min: w, max: w };
    }
    case "concat": {
      let minSum = 0;
      let maxSum = 0;
      for (const p of expr.parts) {
        const pw = inferExprWidthRange(p, sigWidths, params);
        if (!pw || pw.adaptsToTarget) return undefined;
        minSum += pw.min;
        maxSum += pw.max;
      }
      return { min: minSum, max: maxSum };
    }
    case "repeat": {
      const count = evalConstExpr(expr.count, params);
      const inner = inferExprWidthRange(expr.expr, sigWidths, params);
      if (count === undefined || !inner || inner.adaptsToTarget) return undefined;
      const c = Number(count);
      return { min: c * inner.min, max: c * inner.max };
    }
    case "unary": {
      if (
        expr.op === "!" ||
        expr.op === "&" ||
        expr.op === "~&" ||
        expr.op === "|" ||
        expr.op === "~|" ||
        expr.op === "^" ||
        expr.op === "~^" ||
        expr.op === "^~"
      ) {
        return { min: 1, max: 1 };
      }
      return inferExprWidthRange(expr.operand, sigWidths, params);
    }
    case "binary": {
      if (
        expr.op === "&&" ||
        expr.op === "||" ||
        expr.op === "==" ||
        expr.op === "!=" ||
        expr.op === "===" ||
        expr.op === "!==" ||
        expr.op === "==?" ||
        expr.op === "!=?" ||
        expr.op === "<" ||
        expr.op === "<=" ||
        expr.op === ">" ||
        expr.op === ">="
      ) {
        return { min: 1, max: 1 };
      }
      const l = inferExprWidthRange(expr.left, sigWidths, params);
      const r = inferExprWidthRange(expr.right, sigWidths, params);
      if (expr.op === "<<" || expr.op === ">>" || expr.op === "<<<" || expr.op === ">>>") {
        return l;
      }
      if (!l || !r) return undefined;

      const fixedWidths: number[] = [];
      if (!l.adaptsToTarget) fixedWidths.push(l.min);
      if (!r.adaptsToTarget) fixedWidths.push(r.min);
      if (fixedWidths.length === 0) {
        return { min: 1, max: 32, adaptsToTarget: true };
      }
      const baseMin = Math.max(...fixedWidths);
      const baseMax = Math.max(
        l.adaptsToTarget ? 0 : l.max,
        r.adaptsToTarget ? 0 : r.max,
      );

      if (expr.op === "+" || expr.op === "-") {
        return { min: baseMin, max: baseMax + 1 };
      }
      if (expr.op === "*") {
        const prodMax =
          (l.adaptsToTarget ? baseMax : l.max) + (r.adaptsToTarget ? baseMax : r.max);
        return { min: baseMin, max: prodMax };
      }
      return { min: baseMin, max: baseMax };
    }
    case "ternary": {
      const t = inferExprWidthRange(expr.thenExpr, sigWidths, params);
      const e = inferExprWidthRange(expr.elseExpr, sigWidths, params);
      if (!t || !e) return undefined;
      if (t.adaptsToTarget && e.adaptsToTarget) return t;
      if (t.adaptsToTarget) return e;
      if (e.adaptsToTarget) return t;
      return { min: Math.min(t.min, e.min), max: Math.max(t.max, e.max) };
    }
    case "call": {
      if ((expr.name === "$signed" || expr.name === "$unsigned") && expr.args.length === 1) {
        return inferExprWidthRange(expr.args[0], sigWidths, params);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function isWidthCompatible(targetWidth: number, rhs: WidthRange): boolean {
  if (rhs.adaptsToTarget) {
    if (rhs.unsizedValue !== undefined && rhs.unsizedValue >= 0n) {
      if (targetWidth >= 64) return true;
      return rhs.unsizedValue < (1n << BigInt(targetWidth));
    }
    return true;
  }
  return targetWidth >= rhs.min && targetWidth <= rhs.max;
}

function collectExprReads(expr: ExprAst, out: { name: string; location: SourceLocation }[]): void {
  switch (expr.kind) {
    case "ident":
      out.push({ name: expr.name, location: expr.location });
      break;
    case "unary":
      collectExprReads(expr.operand, out);
      break;
    case "binary":
      collectExprReads(expr.left, out);
      collectExprReads(expr.right, out);
      break;
    case "ternary":
      collectExprReads(expr.cond, out);
      collectExprReads(expr.thenExpr, out);
      collectExprReads(expr.elseExpr, out);
      break;
    case "index":
      collectExprReads(expr.target, out);
      collectExprReads(expr.index, out);
      break;
    case "slice":
      collectExprReads(expr.target, out);
      collectExprReads(expr.msb, out);
      collectExprReads(expr.lsb, out);
      break;
    case "concat":
      for (const p of expr.parts) collectExprReads(p, out);
      break;
    case "repeat":
      collectExprReads(expr.count, out);
      collectExprReads(expr.expr, out);
      break;
    case "call":
      for (const a of expr.args) collectExprReads(a, out);
      break;
    default:
      break;
  }
}

function collectLValueTargets(
  lvalue: ExprAst,
  params: Map<string, bigint>,
  out: { name: string; sliceKey: string; expr: ExprAst; location: SourceLocation }[],
  readsInIndex: { name: string; location: SourceLocation }[],
): void {
  switch (lvalue.kind) {
    case "ident":
      out.push({ name: lvalue.name, sliceKey: "*", expr: lvalue, location: lvalue.location });
      break;
    case "index": {
      const idx = evalConstExpr(lvalue.index, params);
      if (lvalue.target.kind === "ident") {
        out.push({
          name: lvalue.target.name,
          sliceKey: idx !== undefined ? `[${idx}]` : "*",
          expr: lvalue,
          location: lvalue.location,
        });
      } else {
        collectLValueTargets(lvalue.target, params, out, readsInIndex);
      }
      collectExprReads(lvalue.index, readsInIndex);
      break;
    }
    case "slice": {
      const msb = evalConstExpr(lvalue.msb, params);
      const lsb = evalConstExpr(lvalue.lsb, params);
      if (lvalue.target.kind === "ident") {
        out.push({
          name: lvalue.target.name,
          sliceKey: msb !== undefined && lsb !== undefined ? `[${msb}:${lsb}]` : "*",
          expr: lvalue,
          location: lvalue.location,
        });
      } else {
        collectLValueTargets(lvalue.target, params, out, readsInIndex);
      }
      collectExprReads(lvalue.msb, readsInIndex);
      collectExprReads(lvalue.lsb, readsInIndex);
      break;
    }
    case "concat":
      for (const p of lvalue.parts) {
        collectLValueTargets(p, params, out, readsInIndex);
      }
      break;
    default:
      break;
  }
}

function slicesOverlap(a: string, b: string): boolean {
  if (a === "*" || b === "*") return true;
  if (a === b) return true;
  const parseRange = (s: string): [number, number] | undefined => {
    const single = /^\[(\d+)\]$/.exec(s);
    if (single) {
      const v = Number.parseInt(single[1], 10);
      return [v, v];
    }
    const range = /^\[(\d+):(\d+)\]$/.exec(s);
    if (range) {
      const x = Number.parseInt(range[1], 10);
      const y = Number.parseInt(range[2], 10);
      return [Math.min(x, y), Math.max(x, y)];
    }
    return undefined;
  };
  const ra = parseRange(a);
  const rb = parseRange(b);
  if (!ra || !rb) return true;
  return ra[0] <= rb[1] && rb[0] <= ra[1];
}

interface StmtAnalysis {
  writes: { name: string; sliceKey: string; expr: ExprAst; value: ExprAst; blocking: boolean; location: SourceLocation; inForLoopHeader?: boolean }[];
  assignChecks: { target: ExprAst; value: ExprAst; location: SourceLocation }[];
  reads: { name: string; location: SourceLocation; isScopeArg?: boolean }[];
  forLoopVars: Set<string>;
}

function analyzeStmt(stmt: StmtAst, out: StmtAnalysis, inForHeader = false): void {
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.statements) analyzeStmt(s, out, inForHeader);
      break;
    case "assign": {
      const targets: { name: string; sliceKey: string; expr: ExprAst; location: SourceLocation }[] = [];
      collectLValueTargets(stmt.target, new Map(), targets, out.reads);
      if (!inForHeader) {
        out.assignChecks.push({ target: stmt.target, value: stmt.value, location: stmt.location });
      }
      for (const t of targets) {
        if (inForHeader) {
          out.forLoopVars.add(t.name);
        }
        out.writes.push({
          name: t.name,
          sliceKey: t.sliceKey,
          expr: t.expr,
          value: stmt.value,
          blocking: stmt.blocking,
          location: stmt.location,
          inForLoopHeader: inForHeader,
        });
      }
      collectExprReads(stmt.value, out.reads);
      break;
    }
    case "if":
      collectExprReads(stmt.cond, out.reads);
      analyzeStmt(stmt.thenBranch, out);
      if (stmt.elseBranch) analyzeStmt(stmt.elseBranch, out);
      break;
    case "case":
      collectExprReads(stmt.expr, out.reads);
      for (const item of stmt.items) {
        for (const p of item.patterns) collectExprReads(p, out.reads);
        analyzeStmt(item.body, out);
      }
      if (stmt.defaultBranch) analyzeStmt(stmt.defaultBranch, out);
      break;
    case "for":
      if (stmt.init) analyzeStmt(stmt.init, out, true);
      if (stmt.cond) collectExprReads(stmt.cond, out.reads);
      if (stmt.step) analyzeStmt(stmt.step, out, true);
      analyzeStmt(stmt.body, out);
      break;
    case "repeat":
      collectExprReads(stmt.count, out.reads);
      analyzeStmt(stmt.body, out);
      break;
    case "delay":
      collectExprReads(stmt.delay, out.reads);
      if (stmt.stmt) analyzeStmt(stmt.stmt, out);
      break;
    case "event":
      for (const s of stmt.sensitivity) {
        out.reads.push({ name: s.signal, location: s.location });
      }
      if (stmt.stmt) analyzeStmt(stmt.stmt, out);
      break;
    case "syscall": {
      const isDumpScope = stmt.name === "$dumpvars" || stmt.name === "$fsdbDumpvars";
      for (const a of stmt.args) {
        const tmpReads: { name: string; location: SourceLocation }[] = [];
        collectExprReads(a, tmpReads);
        for (const r of tmpReads) {
          out.reads.push({ name: r.name, location: r.location, isScopeArg: isDumpScope });
        }
      }
      break;
    }
    case "assert":
      if (stmt.expr) collectExprReads(stmt.expr, out.reads);
      break;
    case "empty":
      break;
  }
}

function lvalueContainsName(lvalue: ExprAst, targetName: string): boolean {
  switch (lvalue.kind) {
    case "ident":
      return lvalue.name === targetName;
    case "index":
    case "slice":
      return lvalue.target.kind === "ident" && lvalue.target.name === targetName;
    case "concat":
      return lvalue.parts.some((p) => lvalueContainsName(p, targetName));
    default:
      return false;
  }
}

function isGuaranteedAssigned(stmt: StmtAst, targetName: string): boolean {
  switch (stmt.kind) {
    case "assign":
      return lvalueContainsName(stmt.target, targetName);
    case "block":
      return stmt.statements.some((s) => isGuaranteedAssigned(s, targetName));
    case "if":
      return (
        stmt.elseBranch !== undefined &&
        isGuaranteedAssigned(stmt.thenBranch, targetName) &&
        isGuaranteedAssigned(stmt.elseBranch, targetName)
      );
    case "case":
      return (
        stmt.defaultBranch !== undefined &&
        stmt.items.every((item) => isGuaranteedAssigned(item.body, targetName)) &&
        isGuaranteedAssigned(stmt.defaultBranch, targetName)
      );
    default:
      return false;
  }
}

function isSequentialAlways(block: AlwaysBlock): boolean {
  if (block.kind === "always_ff") return true;
  return block.sensitivity.some((s) => s.edge === "posedge" || s.edge === "negedge");
}

function isCombinationalAlways(block: AlwaysBlock): boolean {
  if (block.kind === "always_comb") return true;
  if (block.kind === "always_ff" || block.kind === "always_latch") return false;
  if (block.delay) return false;
  if (block.isStar) return true;
  return block.sensitivity.length > 0 && !isSequentialAlways(block);
}

function isResetName(name: string): boolean {
  return /^(rst|reset|arst|srst)/i.test(name) || /(rst|reset)(_?n|_?b)?$/i.test(name);
}

function checkResetConditionPolarity(
  cond: ExprAst,
  rstName: string,
): "active-low" | "active-high" | undefined {
  if (cond.kind === "ident" && cond.name === rstName) {
    return "active-high";
  }
  if (
    cond.kind === "unary" &&
    (cond.op === "!" || cond.op === "~") &&
    cond.operand.kind === "ident" &&
    cond.operand.name === rstName
  ) {
    return "active-low";
  }
  if (cond.kind === "binary" && (cond.op === "==" || cond.op === "===")) {
    const checkPair = (idSide: ExprAst, numSide: ExprAst) => {
      if (idSide.kind === "ident" && idSide.name === rstName && numSide.kind === "number") {
        if (numSide.value === 0n) return "active-low" as const;
        if (numSide.value === 1n) return "active-high" as const;
      }
      return undefined;
    };
    return checkPair(cond.left, cond.right) ?? checkPair(cond.right, cond.left);
  }
  return undefined;
}

function collectCombReadsBeforeUnconditionalWrite(
  stmt: StmtAst,
  writtenSet: Set<string>,
  reads: Set<string>,
): void {
  switch (stmt.kind) {
    case "block":
      for (const s of stmt.statements) {
        collectCombReadsBeforeUnconditionalWrite(s, writtenSet, reads);
      }
      break;
    case "assign": {
      const exprReads: { name: string; location: SourceLocation }[] = [];
      collectExprReads(stmt.value, exprReads);
      for (const r of exprReads) {
        if (!writtenSet.has(r.name)) {
          reads.add(r.name);
        }
      }
      // Full-signal assignment marks signal as unconditionally written
      if (stmt.target.kind === "ident") {
        writtenSet.add(stmt.target.name);
      }
      break;
    }
    case "if": {
      const condReads: { name: string; location: SourceLocation }[] = [];
      collectExprReads(stmt.cond, condReads);
      for (const r of condReads) {
        if (!writtenSet.has(r.name)) reads.add(r.name);
      }
      const thenWritten = new Set(writtenSet);
      collectCombReadsBeforeUnconditionalWrite(stmt.thenBranch, thenWritten, reads);
      if (stmt.elseBranch) {
        const elseWritten = new Set(writtenSet);
        collectCombReadsBeforeUnconditionalWrite(stmt.elseBranch, elseWritten, reads);
        for (const k of thenWritten) {
          if (elseWritten.has(k)) writtenSet.add(k);
        }
      }
      break;
    }
    case "case": {
      const caseReads: { name: string; location: SourceLocation }[] = [];
      collectExprReads(stmt.expr, caseReads);
      for (const r of caseReads) {
        if (!writtenSet.has(r.name)) reads.add(r.name);
      }
      for (const item of stmt.items) {
        collectCombReadsBeforeUnconditionalWrite(item.body, new Set(writtenSet), reads);
      }
      if (stmt.defaultBranch) {
        collectCombReadsBeforeUnconditionalWrite(stmt.defaultBranch, new Set(writtenSet), reads);
      }
      break;
    }
    default: {
      const analysis: StmtAnalysis = { writes: [], assignChecks: [], reads: [], forLoopVars: new Set() };
      analyzeStmt(stmt, analysis);
      for (const r of analysis.reads) {
        if (!writtenSet.has(r.name)) reads.add(r.name);
      }
      break;
    }
  }
}

export function lintModules(
  modules: ModuleAst[],
  options: LintOptions = {},
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const moduleMap = new Map<string, ModuleAst>();
  for (const mod of modules) {
    moduleMap.set(mod.name, mod);
  }

  for (const mod of modules) {
    const params = buildParamMap(mod.parameters);
    const portMap = new Map<string, PortDecl>();
    const signalMap = new Map<string, SignalDecl>();
    const sigWidths = new Map<string, number>();

    for (const p of mod.ports) {
      portMap.set(p.name, p);
      const w = evalRangeWidth(p.range, params);
      if (w !== undefined) {
        sigWidths.set(p.name, w);
      }
    }
    for (const s of mod.signals) {
      signalMap.set(s.name, s);
      const w = s.kind === "integer" ? 32 : evalRangeWidth(s.range, params);
      if (w !== undefined) {
        sigWidths.set(s.name, w);
      }
    }

    const isDeclared = (name: string): boolean =>
      portMap.has(name) || signalMap.has(name) || params.has(name) || mod.parameters.some((p) => p.name === name);

    const getSignalKind = (name: string) => {
      const p = portMap.get(name);
      if (p) return p.kind;
      const s = signalMap.get(name);
      if (s) return s.kind;
      return "unspecified" as const;
    };

    const readSignals = new Set<string>();
    const drivenSignals = new Set<string>();

    // Track driver records for RTL003
    interface DriverEntry {
      source: "assign" | "always" | "instance";
      blockIndex?: number;
      sliceKey: string;
      location: SourceLocation;
    }
    const drivers = new Map<string, DriverEntry[]>();
    const addDriver = (name: string, entry: DriverEntry): void => {
      drivenSignals.add(name);
      const list = drivers.get(name) ?? [];
      list.push(entry);
      drivers.set(name, list);
    };

    // Combinational dependency graph for RTL011
    const combAdj = new Map<string, { to: string; location: SourceLocation }[]>();
    const addCombEdge = (from: string, to: string, location: SourceLocation): void => {
      if (!isDeclared(from) || !isDeclared(to)) return;
      const list = combAdj.get(from) ?? [];
      list.push({ to, location });
      combAdj.set(from, list);
    };

    // 1. Continuous assigns
    for (const a of mod.assigns) {
      const targets: { name: string; sliceKey: string; expr: ExprAst; location: SourceLocation }[] = [];
      const indexReads: { name: string; location: SourceLocation }[] = [];
      collectLValueTargets(a.target, params, targets, indexReads);

      const rhsReads: { name: string; location: SourceLocation }[] = [...indexReads];
      collectExprReads(a.value, rhsReads);

      for (const r of rhsReads) {
        readSignals.add(r.name);
        if (!isDeclared(r.name)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared identifier '${r.name}' in continuous assignment`,
            location: r.location,
          });
        }
      }

      for (const t of targets) {
        if (!isDeclared(t.name)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared target '${t.name}' in continuous assignment`,
            location: t.location,
          });
          continue;
        }
        const kind = getSignalKind(t.name);
        if (kind === "reg" || kind === "integer") {
          diagnostics.push({
            ruleId: "RTL004",
            severity: "error",
            message: `Continuous 'assign' cannot drive ${kind} '${t.name}'`,
            location: t.location,
            hint: `Use 'wire' or 'logic' for continuous assignment targets, or assign '${t.name}' inside an 'always' block.`,
          });
        }
        const p = portMap.get(t.name);
        if (p && p.direction === "input") {
          diagnostics.push({
            ruleId: "RTL004",
            severity: "error",
            message: `Continuous 'assign' cannot drive input port '${t.name}'`,
            location: t.location,
          });
        }
        addDriver(t.name, { source: "assign", sliceKey: t.sliceKey, location: a.location });

        for (const r of rhsReads) {
          addCombEdge(r.name, t.name, a.location);
        }
      }

      // RTL008 width check on continuous assign
      const lhsWidth = inferExprWidthRange(a.target, sigWidths, params);
      const rhsWidth = inferExprWidthRange(a.value, sigWidths, params);
      if (lhsWidth && !lhsWidth.adaptsToTarget && rhsWidth && !isWidthCompatible(lhsWidth.min, rhsWidth)) {
        const rhsDesc =
          rhsWidth.min === rhsWidth.max ? `${rhsWidth.min}` : `${rhsWidth.min}..${rhsWidth.max}`;
        diagnostics.push({
          ruleId: "RTL008",
          severity: "warning",
          message: `Bit-width mismatch in continuous assignment: LHS is ${lhsWidth.min}-bit, RHS is ${rhsDesc}-bit`,
          location: a.location,
        });
      }
    }

    // 2. Always blocks
    mod.alwaysBlocks.forEach((block, blockIndex) => {
      const analysis: StmtAnalysis = { writes: [], assignChecks: [], reads: [], forLoopVars: new Set() };
      analyzeStmt(block.body, analysis);

      // Sensitivity list undeclared checks
      for (const s of block.sensitivity) {
        readSignals.add(s.signal);
        if (!isDeclared(s.signal)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared signal '${s.signal}' in always sensitivity list`,
            location: s.location,
          });
        }
      }

      // Reads undeclared check
      for (const r of analysis.reads) {
        if (r.isScopeArg && (moduleMap.has(r.name) || mod.instances.some((inst) => inst.instanceName === r.name))) {
          continue;
        }
        readSignals.add(r.name);
        if (!isDeclared(r.name)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared identifier '${r.name}' in always block`,
            location: r.location,
          });
        }
      }

      const seq = isSequentialAlways(block);
      const comb = isCombinationalAlways(block);

      const blockTargets = new Set<string>();
      for (const w of analysis.writes) {
        if (!isDeclared(w.name)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared target '${w.name}' in procedural assignment`,
            location: w.location,
          });
          continue;
        }
        blockTargets.add(w.name);

        const kind = getSignalKind(w.name);
        const port = portMap.get(w.name);
        if (kind === "wire" || (port && port.direction === "output" && port.kind === "unspecified")) {
          diagnostics.push({
            ruleId: "RTL004",
            severity: "error",
            message: `Procedural assignment in always block cannot drive wire '${w.name}'`,
            location: w.location,
            hint: `Declare '${w.name}' as 'reg' or 'logic'.`,
          });
        }
        if (port && port.direction === "input") {
          diagnostics.push({
            ruleId: "RTL004",
            severity: "error",
            message: `Procedural assignment cannot drive input port '${w.name}'`,
            location: w.location,
          });
        }

        if (!w.inForLoopHeader && !analysis.forLoopVars.has(w.name)) {
          addDriver(w.name, {
            source: "always",
            blockIndex,
            sliceKey: w.sliceKey,
            location: w.location,
          });
        }

        // RTL005: blocking vs non-blocking
        if (seq && w.blocking && !w.inForLoopHeader && !analysis.forLoopVars.has(w.name)) {
          diagnostics.push({
            ruleId: "RTL005",
            severity: "warning",
            message: `Blocking assignment '=' used in sequential always block for '${w.name}'`,
            location: w.location,
            hint: "Use non-blocking '<=' inside edge-triggered sequential always blocks.",
          });
        } else if (comb && !w.blocking) {
          diagnostics.push({
            ruleId: "RTL005",
            severity: "warning",
            message: `Non-blocking assignment '<=' used in combinational always block for '${w.name}'`,
            location: w.location,
            hint: "Use blocking '=' inside combinational always blocks.",
          });
        }
      }

      // RTL008 width check on full LHS/RHS of procedural assignments
      for (const ac of analysis.assignChecks) {
        const lhsWidth = inferExprWidthRange(ac.target, sigWidths, params);
        const rhsWidth = inferExprWidthRange(ac.value, sigWidths, params);
        if (lhsWidth && !lhsWidth.adaptsToTarget && rhsWidth && !isWidthCompatible(lhsWidth.min, rhsWidth)) {
          const rhsDesc =
            rhsWidth.min === rhsWidth.max ? `${rhsWidth.min}` : `${rhsWidth.min}..${rhsWidth.max}`;
          diagnostics.push({
            ruleId: "RTL008",
            severity: "warning",
            message: `Bit-width mismatch in procedural assignment: LHS is ${lhsWidth.min}-bit, RHS is ${rhsDesc}-bit`,
            location: ac.location,
          });
        }
      }

      // RTL006: potential inferred latch in combinational always
      if (comb && block.kind !== "always_latch") {
        for (const target of blockTargets) {
          if (analysis.forLoopVars.has(target)) continue;
          if (!isGuaranteedAssigned(block.body, target)) {
            diagnostics.push({
              ruleId: "RTL006",
              severity: "warning",
              message: `Potential inferred latch for '${target}' in combinational ${block.kind} block`,
              location: block.location,
              hint: `Assign a default value to '${target}' at the top of the block or cover all 'if'/'else' and 'case'/'default' branches.`,
            });
          }
        }
      }

      // RTL007: incomplete explicit sensitivity list
      if (comb && !block.isStar && block.sensitivity.length > 0) {
        const sensSet = new Set(block.sensitivity.map((s) => s.signal));
        const missing = new Set<string>();
        for (const r of analysis.reads) {
          if (
            !sensSet.has(r.name) &&
            !params.has(r.name) &&
            !analysis.forLoopVars.has(r.name) &&
            !blockTargets.has(r.name) &&
            isDeclared(r.name)
          ) {
            missing.add(r.name);
          }
        }
        if (missing.size > 0) {
          diagnostics.push({
            ruleId: "RTL007",
            severity: "warning",
            message: `Incomplete sensitivity list in always block: missing ${[...missing].map((m) => `'${m}'`).join(", ")}`,
            location: block.location,
            hint: "Use 'always @(*)' or 'always_comb' or include all read signals in the sensitivity list.",
          });
        }
      }

      // RTL010: async reset polarity mismatch
      if (seq && block.sensitivity.length >= 2) {
        const firstIf =
          block.body.kind === "if"
            ? block.body
            : block.body.kind === "block" && block.body.statements[0]?.kind === "if"
              ? block.body.statements[0]
              : undefined;
        if (firstIf) {
          for (const s of block.sensitivity) {
            if (!s.edge) continue;
            const polarity = checkResetConditionPolarity(firstIf.cond, s.signal);
            if (!polarity) continue;
            if (s.edge === "negedge" && polarity === "active-high") {
              diagnostics.push({
                ruleId: "RTL010",
                severity: "warning",
                message: `Async reset polarity mismatch: sensitivity uses 'negedge ${s.signal}' but condition checks active-high '${s.signal}'`,
                location: firstIf.cond.location,
                hint: `Use 'if (!${s.signal})' for active-low async reset.`,
              });
            } else if (s.edge === "posedge" && isResetName(s.signal) && polarity === "active-low") {
              diagnostics.push({
                ruleId: "RTL010",
                severity: "warning",
                message: `Async reset polarity mismatch: sensitivity uses 'posedge ${s.signal}' but condition checks active-low '!${s.signal}'`,
                location: firstIf.cond.location,
                hint: `Use 'if (${s.signal})' for active-high async reset.`,
              });
            }
          }
        }
      }

      // Combinational dependency edges for RTL011
      if (comb) {
        const externalReads = new Set<string>();
        collectCombReadsBeforeUnconditionalWrite(block.body, new Set(), externalReads);
        for (const t of blockTargets) {
          for (const r of externalReads) {
            addCombEdge(r, t, block.location);
          }
        }
      }
    });

    // 3. Initial blocks (only check undeclared & RTL004, NOT RTL003 against always clock generator)
    for (const init of mod.initialBlocks) {
      const analysis: StmtAnalysis = { writes: [], assignChecks: [], reads: [], forLoopVars: new Set() };
      analyzeStmt(init.body, analysis);
      for (const r of analysis.reads) {
        if (r.isScopeArg && (moduleMap.has(r.name) || mod.instances.some((inst) => inst.instanceName === r.name))) {
          continue;
        }
        readSignals.add(r.name);
        if (!isDeclared(r.name)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared identifier '${r.name}' in initial block`,
            location: r.location,
          });
        }
      }
      for (const w of analysis.writes) {
        if (!isDeclared(w.name)) {
          diagnostics.push({
            ruleId: "RTL002",
            severity: "error",
            message: `Undeclared target '${w.name}' in initial block`,
            location: w.location,
          });
          continue;
        }
        drivenSignals.add(w.name);
        const kind = getSignalKind(w.name);
        if (kind === "wire") {
          diagnostics.push({
            ruleId: "RTL004",
            severity: "error",
            message: `Procedural assignment in initial block cannot drive wire '${w.name}'`,
            location: w.location,
          });
        }
      }
    }

    // 4. Module instantiations (RTL002, RTL008, RTL009, RTL003/RTL004 for output ports)
    for (const inst of mod.instances) {
      // Check parameter override expressions
      const childMod = moduleMap.get(inst.moduleName);
      const childOverrides = new Map<string, bigint>();
      for (let idx = 0; idx < inst.paramOverrides.length; idx += 1) {
        const ov = inst.paramOverrides[idx];
        const ovReads: { name: string; location: SourceLocation }[] = [];
        collectExprReads(ov.expr, ovReads);
        for (const r of ovReads) {
          readSignals.add(r.name);
          if (!isDeclared(r.name)) {
            diagnostics.push({
              ruleId: "RTL002",
              severity: "error",
              message: `Undeclared identifier '${r.name}' in parameter override for '${inst.instanceName}'`,
              location: r.location,
            });
          }
        }
        const val = evalConstExpr(ov.expr, params);
        if (val !== undefined && childMod) {
          const targetParamName = ov.paramName ?? childMod.parameters[idx]?.name;
          if (targetParamName) {
            childOverrides.set(targetParamName, val);
          }
        }
      }

      const childParams = childMod ? buildParamMap(childMod.parameters, childOverrides) : undefined;
      const connectedPorts = new Set<string>();

      for (let idx = 0; idx < inst.connections.length; idx += 1) {
        const conn = inst.connections[idx];
        const childPort = childMod
          ? conn.portName
            ? childMod.ports.find((p) => p.name === conn.portName)
            : childMod.ports[idx]
          : undefined;

        if (conn.portName) {
          connectedPorts.add(conn.portName);
          if (childMod && !childPort) {
            diagnostics.push({
              ruleId: "RTL009",
              severity: "warning",
              message: `Unknown port '.${conn.portName}' on instance '${inst.instanceName}' of module '${inst.moduleName}'`,
              location: conn.location,
            });
          }
        }

        if (conn.isExplicitOpen) {
          if (childPort && childPort.direction === "input") {
            diagnostics.push({
              ruleId: "RTL009",
              severity: "warning",
              message: `Input port '.${childPort.name}()' left explicitly open on instance '${inst.instanceName}'`,
              location: conn.location,
            });
          }
          continue;
        }

        if (!conn.expr) continue;
        const exprReads: { name: string; location: SourceLocation }[] = [];
        collectExprReads(conn.expr, exprReads);
        for (const r of exprReads) {
          if (!isDeclared(r.name)) {
            diagnostics.push({
              ruleId: "RTL002",
              severity: "error",
              message: `Undeclared signal '${r.name}' in port connection on '${inst.instanceName}'`,
              location: r.location,
            });
          }
        }

        const dir = childPort?.direction ?? "input";
        if (dir === "output" || dir === "inout") {
          const targets: { name: string; sliceKey: string; expr: ExprAst; location: SourceLocation }[] = [];
          const idxReads: { name: string; location: SourceLocation }[] = [];
          collectLValueTargets(conn.expr, params, targets, idxReads);
          for (const t of targets) {
            if (dir === "output") {
              const kind = getSignalKind(t.name);
              if (kind === "reg" || kind === "integer") {
                diagnostics.push({
                  ruleId: "RTL004",
                  severity: "error",
                  message: `Module output port '.${childPort?.name ?? idx}' cannot connect to ${kind} '${t.name}'`,
                  location: conn.location,
                });
              }
              addDriver(t.name, { source: "instance", sliceKey: t.sliceKey, location: conn.location });
            } else {
              drivenSignals.add(t.name);
              readSignals.add(t.name);
            }
          }
          for (const r of idxReads) readSignals.add(r.name);
        } else {
          for (const r of exprReads) readSignals.add(r.name);
        }

        // RTL008 port width mismatch
        if (childPort && childParams) {
          const portWidth = evalRangeWidth(childPort.range, childParams);
          const connWidth = inferExprWidthRange(conn.expr, sigWidths, params);
          if (portWidth !== undefined && connWidth && !isWidthCompatible(portWidth, connWidth)) {
            const connDesc =
              connWidth.min === connWidth.max ? `${connWidth.min}` : `${connWidth.min}..${connWidth.max}`;
            diagnostics.push({
              ruleId: "RTL008",
              severity: "warning",
              message: `Port '${childPort.name}' width mismatch on '${inst.instanceName}': port is ${portWidth}-bit, connected expression is ${connDesc}-bit`,
              location: conn.location,
            });
          }
        }
      }

      if (childMod) {
        const usesNamed = inst.connections.some((c) => c.portName !== undefined);
        if (usesNamed) {
          for (const p of childMod.ports) {
            if (!connectedPorts.has(p.name)) {
              diagnostics.push({
                ruleId: "RTL009",
                severity: "warning",
                message: `Unconnected port '${p.name}' on instance '${inst.instanceName}' of module '${inst.moduleName}'`,
                location: inst.location,
              });
            }
          }
        } else if (inst.connections.length !== childMod.ports.length) {
          diagnostics.push({
            ruleId: "RTL009",
            severity: "warning",
            message: `Port count mismatch on instance '${inst.instanceName}' of '${inst.moduleName}': expected ${childMod.ports.length}, got ${inst.connections.length}`,
            location: inst.location,
          });
        }
      }
    }

    // 5. Evaluate RTL003 multiple-driver conflicts
    for (const [sigName, entryList] of drivers.entries()) {
      if (entryList.length < 2) continue;
      let reported = false;
      for (let i = 0; i < entryList.length && !reported; i += 1) {
        for (let j = i + 1; j < entryList.length; j += 1) {
          const a = entryList[i];
          const b = entryList[j];
          // Multiple writes to same signal within the SAME always block are normal procedural code
          if (a.source === "always" && b.source === "always" && a.blockIndex === b.blockIndex) {
            continue;
          }
          if (slicesOverlap(a.sliceKey, b.sliceKey)) {
            diagnostics.push({
              ruleId: "RTL003",
              severity: "error",
              message: `Multiple drivers on signal '${sigName}' (${a.source} and ${b.source})`,
              location: b.location,
              hint: `Ensure '${sigName}' is driven by a single continuous assignment, module output, or always block.`,
            });
            reported = true;
            break;
          }
        }
      }
    }

    // 6. RTL009 unused / undriven signals & ports (only when module has ports or non-TB signals)
    const isTestbenchLike = mod.ports.length === 0 && mod.initialBlocks.length > 0;
    if (!isTestbenchLike) {
      for (const p of mod.ports) {
        if (p.direction === "input" && !readSignals.has(p.name)) {
          diagnostics.push({
            ruleId: "RTL009",
            severity: "warning",
            message: `Unused input port '${p.name}' in module '${mod.name}'`,
            location: p.location,
          });
        }
        if (p.direction === "output" && !drivenSignals.has(p.name)) {
          diagnostics.push({
            ruleId: "RTL009",
            severity: "warning",
            message: `Undriven output port '${p.name}' in module '${mod.name}'`,
            location: p.location,
          });
        }
      }
      for (const s of mod.signals) {
        if (!readSignals.has(s.name) && !drivenSignals.has(s.name)) {
          diagnostics.push({
            ruleId: "RTL009",
            severity: "warning",
            message: `Unused signal '${s.name}' in module '${mod.name}'`,
            location: s.location,
          });
        } else if (!readSignals.has(s.name)) {
          diagnostics.push({
            ruleId: "RTL009",
            severity: "warning",
            message: `Signal '${s.name}' is driven but never read in module '${mod.name}'`,
            location: s.location,
          });
        } else if (!drivenSignals.has(s.name)) {
          diagnostics.push({
            ruleId: "RTL009",
            severity: "warning",
            message: `Signal '${s.name}' is read but never driven in module '${mod.name}'`,
            location: s.location,
          });
        }
      }
    }

    // 7. RTL011 combinational cycle detection
    const visitState = new Map<string, "visiting" | "visited">();
    const stack: string[] = [];
    let cycleFound = false;

    const dfs = (node: string, edgeLoc: SourceLocation): void => {
      if (cycleFound) return;
      visitState.set(node, "visiting");
      stack.push(node);
      for (const edge of combAdj.get(node) ?? []) {
        const st = visitState.get(edge.to);
        if (st === "visiting") {
          const cycleStart = stack.indexOf(edge.to);
          const cyclePath = [...stack.slice(cycleStart), edge.to].join(" -> ");
          diagnostics.push({
            ruleId: "RTL011",
            severity: "error",
            message: `Combinational feedback loop detected: ${cyclePath}`,
            location: edge.location,
            hint: "Break zero-delay combinational cycles with a sequential register or remove feedback.",
          });
          cycleFound = true;
          return;
        }
        if (!st) {
          dfs(edge.to, edge.location);
        }
      }
      stack.pop();
      visitState.set(node, "visited");
    };

    for (const node of combAdj.keys()) {
      if (!visitState.has(node) && !cycleFound) {
        dfs(node, mod.location);
      }
    }
  }

  if (options.strict) {
    return diagnostics.map((d) =>
      d.severity === "warning" ? { ...d, severity: "error" } : d,
    );
  }
  return diagnostics;
}
