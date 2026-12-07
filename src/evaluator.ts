import { buildParamMap, evalConstExpr, evalRangeWidth } from "./rules.ts";
import type {
  AlwaysBlock,
  Diagnostic,
  ExprAst,
  ModuleAst,
  ModuleInstance,
  RangeAst,
  SourceLocation,
  StmtAst,
} from "./types.ts";

export interface LogicValue {
  value: bigint;
  xMask: bigint;
  width: number;
  signed: boolean;
}

const MAX_DELTA_CYCLES = 256;
const MAX_FOR_ITERATIONS = 4096;

export function maskForWidth(width: number): bigint {
  if (width <= 0) return 0n;
  return (1n << BigInt(width)) - 1n;
}

export function makeKnownValue(val: bigint, width: number, signed = false): LogicValue {
  const w = Math.max(1, width);
  const m = maskForWidth(w);
  return { value: val & m, xMask: 0n, width: w, signed };
}

export function makeUnknownValue(width: number, signed = false): LogicValue {
  const w = Math.max(1, width);
  const m = maskForWidth(w);
  return { value: 0n, xMask: m, width: w, signed };
}

export function parseLiteralToLogic(
  expr: Extract<ExprAst, { kind: "number" }>,
  targetWidth?: number,
): LogicValue {
  const rawClean = expr.raw.replace(/_/g, "");
  const tickIdx = rawClean.indexOf("'");
  if (tickIdx === -1) {
    const w = targetWidth ?? 32;
    return makeKnownValue(expr.value ?? 0n, w, true);
  }

  const sizePart = rawClean.slice(0, tickIdx);
  let rest = rawClean.slice(tickIdx + 1);
  let isSigned = false;
  if (rest.startsWith("s") || rest.startsWith("S")) {
    isSigned = true;
    rest = rest.slice(1);
  }

  const w = sizePart.length > 0 ? Math.max(1, Number.parseInt(sizePart, 10)) : (targetWidth ?? 32);
  const m = maskForWidth(w);

  if (rest === "0") {
    return { value: 0n, xMask: 0n, width: w, signed: isSigned };
  }
  if (rest === "1") {
    return { value: m, xMask: 0n, width: w, signed: isSigned };
  }
  if (rest.toLowerCase() === "x" || rest.toLowerCase() === "z") {
    return { value: 0n, xMask: m, width: w, signed: isSigned };
  }

  const base = rest[0]?.toLowerCase() ?? "d";
  const digits = rest.slice(1).toLowerCase();
  if (!expr.hasX && !expr.hasZ && expr.value !== undefined) {
    return { value: expr.value & m, xMask: 0n, width: w, signed: isSigned };
  }

  // Per-digit 4-state decoding for binary/hex/octal with x/z
  let val = 0n;
  let xMask = 0n;
  if (base === "b") {
    for (const ch of digits) {
      val <<= 1n;
      xMask <<= 1n;
      if (ch === "1") val |= 1n;
      else if (ch === "x" || ch === "z" || ch === "?") xMask |= 1n;
    }
    return { value: val & m, xMask: xMask & m, width: w, signed: isSigned };
  }
  if (base === "h") {
    for (const ch of digits) {
      val <<= 4n;
      xMask <<= 4n;
      if (ch === "x" || ch === "z" || ch === "?") {
        xMask |= 0xfn;
      } else {
        const d = Number.parseInt(ch, 16);
        if (!Number.isNaN(d)) val |= BigInt(d);
      }
    }
    return { value: val & m, xMask: xMask & m, width: w, signed: isSigned };
  }
  if (base === "o") {
    for (const ch of digits) {
      val <<= 3n;
      xMask <<= 3n;
      if (ch === "x" || ch === "z" || ch === "?") {
        xMask |= 0x7n;
      } else {
        const d = Number.parseInt(ch, 8);
        if (!Number.isNaN(d)) val |= BigInt(d);
      }
    }
    return { value: val & m, xMask: xMask & m, width: w, signed: isSigned };
  }
  return makeUnknownValue(w, isSigned);
}

export function resizeLogic(lv: LogicValue, targetWidth: number): LogicValue {
  const w = Math.max(1, targetWidth);
  const m = maskForWidth(w);
  if (w <= lv.width) {
    return {
      value: lv.value & m,
      xMask: lv.xMask & m,
      width: w,
      signed: lv.signed,
    };
  }
  if (lv.signed) {
    const msbShift = BigInt(lv.width - 1);
    const msbX = (lv.xMask >> msbShift) & 1n;
    const msbV = (lv.value >> msbShift) & 1n;
    const extMask = maskForWidth(w) ^ maskForWidth(lv.width);
    return {
      value: lv.value | (msbV === 1n && msbX === 0n ? extMask : 0n),
      xMask: lv.xMask | (msbX === 1n ? extMask : 0n),
      width: w,
      signed: lv.signed,
    };
  }
  return {
    value: lv.value & m,
    xMask: lv.xMask & m,
    width: w,
    signed: lv.signed,
  };
}

function toSignedBigInt(lv: LogicValue): bigint {
  const m = maskForWidth(lv.width);
  const v = lv.value & m;
  if (!lv.signed) return v;
  const signBit = 1n << BigInt(lv.width - 1);
  return (v & signBit) !== 0n ? v - (1n << BigInt(lv.width)) : v;
}

function isTruthy(lv: LogicValue): boolean {
  // Known 1-bit anywhere where xMask is 0 -> true if non-zero known bits exist and no X causes ambiguity
  if (lv.xMask === 0n) return lv.value !== 0n;
  // In Verilog if any bit is known 1, condition is true; if all non-X bits are 0, false
  return (lv.value & ~lv.xMask) !== 0n;
}

function logicValuesEqual(a: LogicValue, b: LogicValue): boolean {
  return a.value === b.value && a.xMask === b.xMask && a.width === b.width;
}

export function formatHex(lv: LogicValue): string {
  const digits = Math.ceil(lv.width / 4);
  if (lv.xMask !== 0n) {
    let out = "";
    for (let i = digits - 1; i >= 0; i -= 1) {
      const shift = BigInt(i * 4);
      const xm = (lv.xMask >> shift) & 0xfn;
      const vm = (lv.value >> shift) & 0xfn;
      if (xm !== 0n) out += "x";
      else out += vm.toString(16);
    }
    return `${lv.width}'h${out}`;
  }
  return `${lv.width}'h${lv.value.toString(16).padStart(digits, "0")}`;
}

export function formatBin(lv: LogicValue): string {
  let out = "";
  for (let i = lv.width - 1; i >= 0; i -= 1) {
    const bit = 1n << BigInt(i);
    if ((lv.xMask & bit) !== 0n) out += "x";
    else out += (lv.value & bit) !== 0n ? "1" : "0";
  }
  return `${lv.width}'b${out}`;
}

function evalBitwiseAnd(a: LogicValue, b: LogicValue): LogicValue {
  const w = Math.max(a.width, b.width);
  const aa = resizeLogic(a, w);
  const bb = resizeLogic(b, w);
  const m = maskForWidth(w);
  const aZero = ~aa.value & ~aa.xMask & m;
  const bZero = ~bb.value & ~bb.xMask & m;
  const knownZero = aZero | bZero;
  const xMask = (aa.xMask | bb.xMask) & ~knownZero & m;
  const value = aa.value & bb.value & ~xMask & m;
  return { value, xMask, width: w, signed: false };
}

function evalBitwiseOr(a: LogicValue, b: LogicValue): LogicValue {
  const w = Math.max(a.width, b.width);
  const aa = resizeLogic(a, w);
  const bb = resizeLogic(b, w);
  const m = maskForWidth(w);
  const knownOne = (aa.value & ~aa.xMask) | (bb.value & ~bb.xMask);
  const xMask = (aa.xMask | bb.xMask) & ~knownOne & m;
  const value = (aa.value | bb.value) & ~xMask & m;
  return { value, xMask, width: w, signed: false };
}

function evalBitwiseXor(a: LogicValue, b: LogicValue): LogicValue {
  const w = Math.max(a.width, b.width);
  const aa = resizeLogic(a, w);
  const bb = resizeLogic(b, w);
  const m = maskForWidth(w);
  const xMask = (aa.xMask | bb.xMask) & m;
  const value = (aa.value ^ bb.value) & ~xMask & m;
  return { value, xMask, width: w, signed: false };
}

interface SignalSlot {
  name: string;
  width: number;
  lsbOffset: number;
  signed: boolean;
  isRegLike: boolean;
  current: LogicValue;
}

interface InstanceRuntime {
  module: ModuleAst;
  instanceName: string;
  params: Map<string, bigint>;
  signals: Map<string, SignalSlot>;
  children: { inst: ModuleInstance; runtime: InstanceRuntime }[];
}

interface PendingWrite {
  runtime: InstanceRuntime;
  slotName: string;
  newVal: LogicValue;
}

export class RtlSimulator {
  private readonly moduleMap = new Map<string, ModuleAst>();
  private readonly root: InstanceRuntime;
  private readonly diagnostics: Diagnostic[] = [];
  private halted = false;

  constructor(
    modules: ModuleAst[],
    topModuleName: string,
    paramOverrides?: Map<string, bigint>,
  ) {
    for (const m of modules) {
      this.moduleMap.set(m.name, m);
    }
    const topMod = this.moduleMap.get(topModuleName);
    if (!topMod) {
      throw new Error(`Top module '${topModuleName}' not found`);
    }
    this.root = this.instantiate(topMod, topModuleName, paramOverrides);
    this.runInitialBlocks(this.root);
    this.settleCombinational();
  }

  private instantiate(
    mod: ModuleAst,
    instanceName: string,
    overrides?: Map<string, bigint>,
  ): InstanceRuntime {
    const params = buildParamMap(mod.parameters, overrides);
    const signals = new Map<string, SignalSlot>();

    const registerSlot = (
      name: string,
      range: RangeAst | undefined,
      signed: boolean,
      isRegLike: boolean,
      initialExpr?: ExprAst,
    ): void => {
      const w = evalRangeWidth(range, params) ?? 1;
      let lsbOffset = 0;
      if (range) {
        const msbVal = evalConstExpr(range.msb, params);
        const lsbVal = evalConstExpr(range.lsb, params);
        if (msbVal !== undefined && lsbVal !== undefined) {
          lsbOffset = Number(msbVal >= lsbVal ? lsbVal : msbVal);
        }
      }
      const initial = isRegLike ? makeUnknownValue(w, signed) : makeKnownValue(0n, w, signed);
      signals.set(name, {
        name,
        width: w,
        lsbOffset,
        signed,
        isRegLike,
        current: initial,
      });
      if (initialExpr) {
        // Defer evaluation until slots exist
        void initialExpr;
      }
    };

    for (const p of mod.ports) {
      const isRegLike = p.kind === "reg" || p.kind === "integer";
      registerSlot(p.name, p.range, p.signed, isRegLike);
    }
    for (const s of mod.signals) {
      const isRegLike = s.kind === "reg" || s.kind === "integer" || s.kind === "logic";
      registerSlot(s.name, s.range, s.signed, isRegLike, s.initialValue);
    }

    const runtime: InstanceRuntime = {
      module: mod,
      instanceName,
      params,
      signals,
      children: [],
    };

    // Apply inline signal initializers (e.g. logic x = 1'b0;)
    for (const s of mod.signals) {
      if (s.initialValue) {
        const slot = signals.get(s.name);
        if (slot) {
          slot.current = resizeLogic(this.evalExpr(runtime, s.initialValue, slot.width), slot.width);
        }
      }
    }

    for (const inst of mod.instances) {
      const childMod = this.moduleMap.get(inst.moduleName);
      if (!childMod) continue;
      const childOverrides = new Map<string, bigint>();
      for (let i = 0; i < inst.paramOverrides.length; i += 1) {
        const ov = inst.paramOverrides[i];
        const val = evalConstExpr(ov.expr, params);
        const pName = ov.paramName ?? childMod.parameters[i]?.name;
        if (val !== undefined && pName) {
          childOverrides.set(pName, val);
        }
      }
      const childRuntime = this.instantiate(childMod, inst.instanceName, childOverrides);
      runtime.children.push({ inst, runtime: childRuntime });
    }

    return runtime;
  }

  private runInitialBlocks(rt: InstanceRuntime): void {
    for (const init of rt.module.initialBlocks) {
      const nba: PendingWrite[] = [];
      this.execStmt(rt, init.body, nba, true);
      for (const w of nba) {
        const slot = w.runtime.signals.get(w.slotName);
        if (slot) slot.current = w.newVal;
      }
    }
    for (const ch of rt.children) {
      this.runInitialBlocks(ch.runtime);
    }
  }

  getDiagnostics(): Diagnostic[] {
    return this.diagnostics;
  }

  isHalted(): boolean {
    return this.halted;
  }

  getSignal(name: string): LogicValue | undefined {
    return this.root.signals.get(name)?.current;
  }

  getPortWidth(name: string): number | undefined {
    return this.root.signals.get(name)?.width;
  }

  setInput(name: string, val: bigint, xMask = 0n): void {
    const slot = this.root.signals.get(name);
    if (!slot) {
      throw new Error(`Unknown input signal '${name}' on module '${this.root.module.name}'`);
    }
    const m = maskForWidth(slot.width);
    slot.current = {
      value: val & ~xMask & m,
      xMask: xMask & m,
      width: slot.width,
      signed: slot.signed,
    };
  }

  settleCombinational(): void {
    for (let iter = 0; iter < MAX_DELTA_CYCLES; iter += 1) {
      const changed = this.stepCombHierarchy(this.root);
      if (!changed) {
        return;
      }
    }
    this.diagnostics.push({
      ruleId: "RTL011",
      severity: "error",
      message: `Combinational oscillation / zero-delay feedback loop exceeded ${MAX_DELTA_CYCLES} delta cycles in '${this.root.module.name}'`,
      location: this.root.module.location,
    });
    this.halted = true;
  }

  private stepCombHierarchy(rt: InstanceRuntime): boolean {
    let changed = false;

    // 1. Continuous assignments
    for (const a of rt.module.assigns) {
      const targetWidth = this.inferLValueWidth(rt, a.target);
      const rhs = this.evalExpr(rt, a.value, targetWidth);
      if (this.writeTargetImmediate(rt, a.target, rhs)) {
        changed = true;
      }
    }

    // 2. Combinational always blocks
    for (const block of rt.module.alwaysBlocks) {
      if (
        block.kind === "always_comb" ||
        (block.kind === "always" &&
          !block.delay &&
          (block.isStar ||
            (block.sensitivity.length > 0 &&
              !block.sensitivity.some((s) => s.edge === "posedge" || s.edge === "negedge"))))
      ) {
        const nba: PendingWrite[] = [];
        const prevSnapshot = new Map<string, LogicValue>();
        for (const [k, s] of rt.signals) {
          prevSnapshot.set(k, s.current);
        }
        this.execStmt(rt, block.body, nba, false);
        for (const w of nba) {
          const slot = w.runtime.signals.get(w.slotName);
          if (slot) slot.current = w.newVal;
        }
        for (const [k, s] of rt.signals) {
          const prev = prevSnapshot.get(k);
          if (!prev || !logicValuesEqual(prev, s.current)) {
            changed = true;
          }
        }
      }
    }

    // 3. Propagate inputs -> children, step children, propagate outputs -> parent
    for (const { inst, runtime: child } of rt.children) {
      for (let i = 0; i < inst.connections.length; i += 1) {
        const conn = inst.connections[i];
        if (conn.isExplicitOpen || !conn.expr) continue;
        const port = conn.portName
          ? child.module.ports.find((p) => p.name === conn.portName)
          : child.module.ports[i];
        if (!port) continue;
        if (port.direction === "input" || port.direction === "inout") {
          const childSlot = child.signals.get(port.name);
          if (childSlot) {
            const val = resizeLogic(this.evalExpr(rt, conn.expr, childSlot.width), childSlot.width);
            if (!logicValuesEqual(childSlot.current, val)) {
              childSlot.current = val;
              changed = true;
            }
          }
        }
      }

      if (this.stepCombHierarchy(child)) {
        changed = true;
      }

      for (let i = 0; i < inst.connections.length; i += 1) {
        const conn = inst.connections[i];
        if (conn.isExplicitOpen || !conn.expr) continue;
        const port = conn.portName
          ? child.module.ports.find((p) => p.name === conn.portName)
          : child.module.ports[i];
        if (!port) continue;
        if (port.direction === "output" || port.direction === "inout") {
          const childSlot = child.signals.get(port.name);
          if (childSlot) {
            if (this.writeTargetImmediate(rt, conn.expr, childSlot.current)) {
              changed = true;
            }
          }
        }
      }
    }

    return changed;
  }

  /**
   * Triggers edge-sensitive sequential always blocks across the hierarchy
   * for any signal transitions provided in `edges` (e.g. clk: "posedge", rst_n: "negedge").
   * Uses strict two-phase NBA semantics so all FFs sample pre-edge values.
   */
  triggerEdges(edges: Map<string, "posedge" | "negedge">): void {
    this.settleCombinational();
    if (this.halted) return;

    const pendingNba: PendingWrite[] = [];
    this.collectSeqUpdates(this.root, edges, pendingNba);

    for (const w of pendingNba) {
      const slot = w.runtime.signals.get(w.slotName);
      if (slot) {
        slot.current = w.newVal;
      }
    }

    this.settleCombinational();
  }

  /**
   * Convenience method to pulse a clock (one posedge + optional negedge).
   */
  stepClock(clockSignal: string): void {
    const edges = new Map<string, "posedge" | "negedge">();
    edges.set(clockSignal, "posedge");
    const slot = this.root.signals.get(clockSignal);
    if (slot) {
      slot.current = makeKnownValue(1n, slot.width, slot.signed);
    }
    this.triggerEdges(edges);

    if (slot) {
      slot.current = makeKnownValue(0n, slot.width, slot.signed);
    }
    const negEdges = new Map<string, "posedge" | "negedge">();
    negEdges.set(clockSignal, "negedge");
    this.triggerEdges(negEdges);
  }

  private collectSeqUpdates(
    rt: InstanceRuntime,
    parentEdges: Map<string, "posedge" | "negedge">,
    pendingNba: PendingWrite[],
  ): void {
    for (const block of rt.module.alwaysBlocks) {
      const isSeq =
        block.kind === "always_ff" ||
        block.sensitivity.some((s) => s.edge === "posedge" || s.edge === "negedge");
      if (!isSeq) continue;

      const triggered = block.sensitivity.some((s) => {
        const activeEdge = parentEdges.get(s.signal);
        return activeEdge !== undefined && (s.edge === undefined || s.edge === activeEdge);
      });
      if (!triggered) continue;

      // Capture pre-edge signal state so blocking writes inside the same block don't leak to other blocks
      const preEdgeSaved = new Map<string, LogicValue>();
      for (const [k, s] of rt.signals) preEdgeSaved.set(k, s.current);

      const blockNba: PendingWrite[] = [];
      this.execStmt(rt, block.body, blockNba, true);

      // Capture any blocking assignments performed inside this sequential block as pending commits too,
      // then restore preEdgeSaved so sibling always blocks still see pre-edge state.
      for (const [k, s] of rt.signals) {
        const pre = preEdgeSaved.get(k)!;
        if (!logicValuesEqual(pre, s.current)) {
          pendingNba.push({ runtime: rt, slotName: k, newVal: s.current });
          s.current = pre;
        }
      }
      pendingNba.push(...blockNba);
    }

    for (const { inst, runtime: child } of rt.children) {
      const childEdges = new Map<string, "posedge" | "negedge">();
      for (let i = 0; i < inst.connections.length; i += 1) {
        const conn = inst.connections[i];
        if (!conn.expr || conn.isExplicitOpen) continue;
        const port = conn.portName
          ? child.module.ports.find((p) => p.name === conn.portName)
          : child.module.ports[i];
        if (!port || port.direction !== "input") continue;
        if (conn.expr.kind === "ident") {
          const edge = parentEdges.get(conn.expr.name);
          if (edge) {
            childEdges.set(port.name, edge);
          }
        }
      }
      if (childEdges.size > 0) {
        this.collectSeqUpdates(child, childEdges, pendingNba);
      }
    }
  }

  private execStmt(
    rt: InstanceRuntime,
    stmt: StmtAst,
    nba: PendingWrite[],
    deferNba: boolean,
  ): void {
    switch (stmt.kind) {
      case "block":
        for (const s of stmt.statements) {
          this.execStmt(rt, s, nba, deferNba);
        }
        break;
      case "assign": {
        const targetWidth = this.inferLValueWidth(rt, stmt.target);
        const val = this.evalExpr(rt, stmt.value, targetWidth);
        if (stmt.blocking || !deferNba) {
          this.writeTargetImmediate(rt, stmt.target, val);
        } else {
          this.queueTargetNba(rt, stmt.target, val, nba);
        }
        break;
      }
      case "if": {
        const cond = this.evalExpr(rt, stmt.cond);
        if (isTruthy(cond)) {
          this.execStmt(rt, stmt.thenBranch, nba, deferNba);
        } else if (stmt.elseBranch) {
          this.execStmt(rt, stmt.elseBranch, nba, deferNba);
        }
        break;
      }
      case "case": {
        const sel = this.evalExpr(rt, stmt.expr);
        let matched = false;
        for (const item of stmt.items) {
          for (const patExpr of item.patterns) {
            const pat = resizeLogic(this.evalExpr(rt, patExpr, sel.width), sel.width);
            if (this.caseMatches(stmt.variant, sel, pat)) {
              this.execStmt(rt, item.body, nba, deferNba);
              matched = true;
              break;
            }
          }
          if (matched) break;
        }
        if (!matched && stmt.defaultBranch) {
          this.execStmt(rt, stmt.defaultBranch, nba, deferNba);
        }
        break;
      }
      case "for": {
        if (stmt.init) this.execStmt(rt, stmt.init, nba, false);
        let count = 0;
        while (count < MAX_FOR_ITERATIONS) {
          if (stmt.cond && !isTruthy(this.evalExpr(rt, stmt.cond))) {
            break;
          }
          this.execStmt(rt, stmt.body, nba, deferNba);
          if (stmt.step) this.execStmt(rt, stmt.step, nba, false);
          count += 1;
        }
        break;
      }
      case "repeat": {
        const cntVal = this.evalExpr(rt, stmt.count);
        const n = cntVal.xMask === 0n ? Math.min(Number(cntVal.value), MAX_FOR_ITERATIONS) : 0;
        for (let i = 0; i < n; i += 1) {
          this.execStmt(rt, stmt.body, nba, deferNba);
        }
        break;
      }
      case "delay":
      case "event":
        if (stmt.stmt) {
          this.execStmt(rt, stmt.stmt, nba, deferNba);
        }
        break;
      case "syscall":
        if (stmt.name === "$finish" || stmt.name === "$stop") {
          this.halted = true;
        }
        break;
      case "assert":
      case "empty":
        break;
    }
  }

  private caseMatches(
    variant: "case" | "casex" | "casez",
    sel: LogicValue,
    pat: LogicValue,
  ): boolean {
    if (variant === "case") {
      return sel.value === pat.value && sel.xMask === pat.xMask;
    }
    // casex/casez treat x/z in pattern (and x in casez) as wildcards
    const careMask = ~pat.xMask & (variant === "casex" ? ~sel.xMask : maskForWidth(sel.width)) & maskForWidth(sel.width);
    return (sel.value & careMask) === (pat.value & careMask);
  }

  private inferLValueWidth(rt: InstanceRuntime, target: ExprAst): number | undefined {
    switch (target.kind) {
      case "ident":
        return rt.signals.get(target.name)?.width;
      case "index":
        return 1;
      case "slice": {
        if (target.indexedDirection) {
          const w = evalConstExpr(target.lsb, rt.params);
          return w !== undefined ? Number(w) : undefined;
        }
        const msb = evalConstExpr(target.msb, rt.params);
        const lsb = evalConstExpr(target.lsb, rt.params);
        if (msb === undefined || lsb === undefined) return undefined;
        return Number((msb >= lsb ? msb - lsb : lsb - msb) + 1n);
      }
      case "concat": {
        let sum = 0;
        for (const p of target.parts) {
          const w = this.inferLValueWidth(rt, p);
          if (w === undefined) return undefined;
          sum += w;
        }
        return sum;
      }
      default:
        return undefined;
    }
  }

  private applyLValueWrite(
    rt: InstanceRuntime,
    target: ExprAst,
    rhs: LogicValue,
    onSlotWrite: (slot: SignalSlot, nextVal: LogicValue) => void,
  ): void {
    switch (target.kind) {
      case "ident": {
        const slot = rt.signals.get(target.name);
        if (!slot) return;
        const resized = resizeLogic(rhs, slot.width);
        onSlotWrite(slot, { ...resized, signed: slot.signed });
        break;
      }
      case "index": {
        if (target.target.kind !== "ident") return;
        const slot = rt.signals.get(target.target.name);
        if (!slot) return;
        const idxVal = this.evalExpr(rt, target.index);
        if (idxVal.xMask !== 0n) return;
        const bitPos = Number(idxVal.value) - slot.lsbOffset;
        if (bitPos < 0 || bitPos >= slot.width) return;
        const bitMask = 1n << BigInt(bitPos);
        const cur = slot.current;
        const rBitV = (rhs.value & 1n) << BigInt(bitPos);
        const rBitX = (rhs.xMask & 1n) << BigInt(bitPos);
        const nextVal: LogicValue = {
          value: (cur.value & ~bitMask) | rBitV,
          xMask: (cur.xMask & ~bitMask) | rBitX,
          width: slot.width,
          signed: slot.signed,
        };
        onSlotWrite(slot, nextVal);
        break;
      }
      case "slice": {
        if (target.target.kind !== "ident") return;
        const slot = rt.signals.get(target.target.name);
        if (!slot) return;
        let lo = 0;
        let hi = 0;
        if (target.indexedDirection) {
          const base = this.evalExpr(rt, target.msb);
          const w = evalConstExpr(target.lsb, rt.params);
          if (base.xMask !== 0n || w === undefined) return;
          const b = Number(base.value);
          const wi = Number(w);
          lo = target.indexedDirection === "+:" ? b : b - wi + 1;
          hi = target.indexedDirection === "+:" ? b + wi - 1 : b;
        } else {
          const msb = evalConstExpr(target.msb, rt.params);
          const lsb = evalConstExpr(target.lsb, rt.params);
          if (msb === undefined || lsb === undefined) return;
          lo = Number(msb >= lsb ? lsb : msb);
          hi = Number(msb >= lsb ? msb : lsb);
        }
        const sliceW = hi - lo + 1;
        const relLo = lo - slot.lsbOffset;
        if (relLo < 0 || relLo + sliceW > slot.width) return;
        const shiftedMask = maskForWidth(sliceW) << BigInt(relLo);
        const r = resizeLogic(rhs, sliceW);
        const cur = slot.current;
        const nextVal: LogicValue = {
          value: (cur.value & ~shiftedMask) | ((r.value << BigInt(relLo)) & shiftedMask),
          xMask: (cur.xMask & ~shiftedMask) | ((r.xMask << BigInt(relLo)) & shiftedMask),
          width: slot.width,
          signed: slot.signed,
        };
        onSlotWrite(slot, nextVal);
        break;
      }
      case "concat": {
        const totalW = this.inferLValueWidth(rt, target);
        if (totalW === undefined) return;
        const full = resizeLogic(rhs, totalW);
        let shift = totalW;
        for (const part of target.parts) {
          const pw = this.inferLValueWidth(rt, part);
          if (pw === undefined) return;
          shift -= pw;
          const pm = maskForWidth(pw);
          const partVal: LogicValue = {
            value: (full.value >> BigInt(shift)) & pm,
            xMask: (full.xMask >> BigInt(shift)) & pm,
            width: pw,
            signed: false,
          };
          this.applyLValueWrite(rt, part, partVal, onSlotWrite);
        }
        break;
      }
      default:
        break;
    }
  }

  private writeTargetImmediate(rt: InstanceRuntime, target: ExprAst, rhs: LogicValue): boolean {
    let changed = false;
    this.applyLValueWrite(rt, target, rhs, (slot, nextVal) => {
      if (!logicValuesEqual(slot.current, nextVal)) {
        slot.current = nextVal;
        changed = true;
      }
    });
    return changed;
  }

  private queueTargetNba(
    rt: InstanceRuntime,
    target: ExprAst,
    rhs: LogicValue,
    nba: PendingWrite[],
  ): void {
    this.applyLValueWrite(rt, target, rhs, (slot, nextVal) => {
      nba.push({ runtime: rt, slotName: slot.name, newVal: nextVal });
    });
  }

  evalExpr(rt: InstanceRuntime, expr: ExprAst, targetWidth?: number): LogicValue {
    switch (expr.kind) {
      case "number":
        return parseLiteralToLogic(expr, targetWidth);
      case "string": {
        const w = Math.max(8, expr.value.length * 8);
        let val = 0n;
        for (let i = 0; i < expr.value.length; i += 1) {
          val = (val << 8n) | BigInt(expr.value.charCodeAt(i) & 0xff);
        }
        return makeKnownValue(val, w, false);
      }
      case "ident": {
        const slot = rt.signals.get(expr.name);
        if (slot) return slot.current;
        const param = rt.params.get(expr.name);
        if (param !== undefined) {
          return makeKnownValue(param, targetWidth ?? 32, true);
        }
        return makeUnknownValue(targetWidth ?? 1);
      }
      case "index": {
        const base = this.evalExpr(rt, expr.target);
        const idx = this.evalExpr(rt, expr.index);
        if (idx.xMask !== 0n) return makeUnknownValue(1);
        const lsbOff = expr.target.kind === "ident" ? (rt.signals.get(expr.target.name)?.lsbOffset ?? 0) : 0;
        const pos = Number(idx.value) - lsbOff;
        if (pos < 0 || pos >= base.width) return makeUnknownValue(1);
        const shift = BigInt(pos);
        return {
          value: (base.value >> shift) & 1n,
          xMask: (base.xMask >> shift) & 1n,
          width: 1,
          signed: false,
        };
      }
      case "slice": {
        const base = this.evalExpr(rt, expr.target);
        const lsbOff = expr.target.kind === "ident" ? (rt.signals.get(expr.target.name)?.lsbOffset ?? 0) : 0;
        let lo = 0;
        let hi = 0;
        if (expr.indexedDirection) {
          const baseIdx = this.evalExpr(rt, expr.msb);
          const w = evalConstExpr(expr.lsb, rt.params);
          if (baseIdx.xMask !== 0n || w === undefined) return makeUnknownValue(Number(w ?? 1n));
          const b = Number(baseIdx.value);
          const wi = Number(w);
          lo = expr.indexedDirection === "+:" ? b : b - wi + 1;
          hi = expr.indexedDirection === "+:" ? b + wi - 1 : b;
        } else {
          const msb = evalConstExpr(expr.msb, rt.params);
          const lsb = evalConstExpr(expr.lsb, rt.params);
          if (msb === undefined || lsb === undefined) return makeUnknownValue(1);
          lo = Number(msb >= lsb ? lsb : msb);
          hi = Number(msb >= lsb ? msb : lsb);
        }
        const sliceW = Math.max(1, hi - lo + 1);
        const relLo = lo - lsbOff;
        if (relLo < 0 || relLo + sliceW > base.width) {
          // Partial out-of-bounds returns X for out-of-bounds bits
          let val = 0n;
          let xm = 0n;
          for (let b = 0; b < sliceW; b += 1) {
            const p = relLo + b;
            if (p < 0 || p >= base.width) {
              xm |= 1n << BigInt(b);
            } else {
              val |= ((base.value >> BigInt(p)) & 1n) << BigInt(b);
              xm |= ((base.xMask >> BigInt(p)) & 1n) << BigInt(b);
            }
          }
          return { value: val, xMask: xm, width: sliceW, signed: false };
        }
        const m = maskForWidth(sliceW);
        return {
          value: (base.value >> BigInt(relLo)) & m,
          xMask: (base.xMask >> BigInt(relLo)) & m,
          width: sliceW,
          signed: false,
        };
      }
      case "concat": {
        let totalW = 0;
        let val = 0n;
        let xm = 0n;
        for (const p of expr.parts) {
          const pv = this.evalExpr(rt, p);
          val = (val << BigInt(pv.width)) | pv.value;
          xm = (xm << BigInt(pv.width)) | pv.xMask;
          totalW += pv.width;
        }
        return { value: val, xMask: xm, width: Math.max(1, totalW), signed: false };
      }
      case "repeat": {
        const cnt = evalConstExpr(expr.count, rt.params);
        const inner = this.evalExpr(rt, expr.expr);
        if (cnt === undefined || cnt <= 0n) return makeKnownValue(0n, 1);
        const c = Number(cnt);
        let val = 0n;
        let xm = 0n;
        for (let i = 0; i < c; i += 1) {
          val = (val << BigInt(inner.width)) | inner.value;
          xm = (xm << BigInt(inner.width)) | inner.xMask;
        }
        return {
          value: val,
          xMask: xm,
          width: Math.max(1, c * inner.width),
          signed: false,
        };
      }
      case "unary": {
        const op = this.evalExpr(rt, expr.operand, targetWidth);
        const m = maskForWidth(op.width);
        switch (expr.op) {
          case "+":
            return op;
          case "-":
            return op.xMask !== 0n
              ? makeUnknownValue(op.width, op.signed)
              : { value: (-op.value) & m, xMask: 0n, width: op.width, signed: op.signed };
          case "~":
            return {
              value: ~op.value & ~op.xMask & m,
              xMask: op.xMask & m,
              width: op.width,
              signed: false,
            };
          case "!":
            if (op.xMask !== 0n && (op.value & ~op.xMask) === 0n) return makeUnknownValue(1);
            return makeKnownValue(op.value === 0n ? 1n : 0n, 1);
          case "&":
          case "~&": {
            const invert = expr.op === "~&";
            if (((~op.value & ~op.xMask) & m) !== 0n) {
              return makeKnownValue(invert ? 1n : 0n, 1);
            }
            if (op.xMask !== 0n) return makeUnknownValue(1);
            return makeKnownValue(invert ? 0n : 1n, 1);
          }
          case "|":
          case "~|": {
            const invert = expr.op === "~|";
            if ((op.value & ~op.xMask) !== 0n) {
              return makeKnownValue(invert ? 0n : 1n, 1);
            }
            if (op.xMask !== 0n) return makeUnknownValue(1);
            return makeKnownValue(invert ? 1n : 0n, 1);
          }
          case "^":
          case "~^":
          case "^~": {
            const invert = expr.op !== "^";
            if (op.xMask !== 0n) return makeUnknownValue(1);
            let parity = 0n;
            let v = op.value;
            while (v > 0n) {
              parity ^= v & 1n;
              v >>= 1n;
            }
            return makeKnownValue(invert ? parity ^ 1n : parity, 1);
          }
          default:
            return op;
        }
      }
      case "binary": {
        const isBoolOut =
          expr.op === "==" ||
          expr.op === "!=" ||
          expr.op === "===" ||
          expr.op === "!==" ||
          expr.op === "<" ||
          expr.op === "<=" ||
          expr.op === ">" ||
          expr.op === ">=" ||
          expr.op === "&&" ||
          expr.op === "||";
        const childTargetWidth = isBoolOut ? undefined : targetWidth;
        // Determine contextual width for unsized literals
        const leftPre = expr.left.kind === "number" && expr.left.isUnsized
          ? undefined
          : this.evalExpr(rt, expr.left, childTargetWidth);
        const rightPre = expr.right.kind === "number" && expr.right.isUnsized
          ? undefined
          : this.evalExpr(rt, expr.right, childTargetWidth);
        const ctxWidth = Math.max(
          childTargetWidth ?? 0,
          leftPre?.width ?? 0,
          rightPre?.width ?? 0,
        ) || 32;

        const l = leftPre ?? this.evalExpr(rt, expr.left, ctxWidth);
        const r = rightPre ?? this.evalExpr(rt, expr.right, ctxWidth);
        const opWidth = Math.max(childTargetWidth ?? 0, l.width, r.width);
        const opMask = maskForWidth(opWidth);

        switch (expr.op) {
          case "&":
            return evalBitwiseAnd(resizeLogic(l, opWidth), resizeLogic(r, opWidth));
          case "|":
            return evalBitwiseOr(resizeLogic(l, opWidth), resizeLogic(r, opWidth));
          case "^":
            return evalBitwiseXor(resizeLogic(l, opWidth), resizeLogic(r, opWidth));
          case "~^":
          case "^~": {
            const x = evalBitwiseXor(resizeLogic(l, opWidth), resizeLogic(r, opWidth));
            return {
              value: ~x.value & ~x.xMask & opMask,
              xMask: x.xMask,
              width: opWidth,
              signed: false,
            };
          }
          case "+":
          case "-":
          case "*":
          case "/":
          case "%": {
            if (l.xMask !== 0n || r.xMask !== 0n) {
              return makeUnknownValue(opWidth, l.signed && r.signed);
            }
            const useSigned = l.signed && r.signed;
            const lv = toSignedBigInt(resizeLogic({ ...l, signed: useSigned }, opWidth));
            const rv = toSignedBigInt(resizeLogic({ ...r, signed: useSigned }, opWidth));
            let res = 0n;
            if (expr.op === "+") res = lv + rv;
            else if (expr.op === "-") res = lv - rv;
            else if (expr.op === "*") res = lv * rv;
            else if (expr.op === "/") {
              if (rv === 0n) return makeUnknownValue(opWidth, useSigned);
              res = lv / rv;
            } else {
              if (rv === 0n) return makeUnknownValue(opWidth, useSigned);
              res = lv % rv;
            }
            return {
              value: res & opMask,
              xMask: 0n,
              width: opWidth,
              signed: useSigned,
            };
          }
          case "<<":
          case "<<<": {
            if (r.xMask !== 0n) return makeUnknownValue(l.width, l.signed);
            const sh = r.value;
            const lw = targetWidth && targetWidth > l.width ? targetWidth : l.width;
            const lm = maskForWidth(lw);
            return {
              value: (l.value << sh) & lm,
              xMask: (l.xMask << sh) & lm,
              width: lw,
              signed: l.signed,
            };
          }
          case ">>": {
            if (r.xMask !== 0n) return makeUnknownValue(l.width, l.signed);
            const sh = r.value;
            return {
              value: l.value >> sh,
              xMask: l.xMask >> sh,
              width: l.width,
              signed: l.signed,
            };
          }
          case ">>>": {
            if (r.xMask !== 0n) return makeUnknownValue(l.width, l.signed);
            const sh = Number(r.value);
            if (!l.signed) {
              return {
                value: l.value >> BigInt(sh),
                xMask: l.xMask >> BigInt(sh),
                width: l.width,
                signed: false,
              };
            }
            const msbPos = BigInt(l.width - 1);
            const signVal = (l.value >> msbPos) & 1n;
            const signX = (l.xMask >> msbPos) & 1n;
            const m = maskForWidth(l.width);
            const clampedSh = Math.min(sh, l.width);
            const fillBits = clampedSh > 0 ? (maskForWidth(clampedSh) << BigInt(l.width - clampedSh)) & m : 0n;
            return {
              value: ((l.value >> BigInt(sh)) | (signVal === 1n && signX === 0n ? fillBits : 0n)) & m,
              xMask: ((l.xMask >> BigInt(sh)) | (signX === 1n ? fillBits : 0n)) & m,
              width: l.width,
              signed: true,
            };
          }
          case "===":
            return makeKnownValue(
              l.value === r.value && l.xMask === r.xMask ? 1n : 0n,
              1,
            );
          case "!==":
            return makeKnownValue(
              l.value !== r.value || l.xMask !== r.xMask ? 1n : 0n,
              1,
            );
          case "==":
          case "!=": {
            const cmpW = Math.max(l.width, r.width);
            const la = resizeLogic(l, cmpW);
            const rb = resizeLogic(r, cmpW);
            if (la.xMask !== 0n || rb.xMask !== 0n) return makeUnknownValue(1);
            const eq = la.value === rb.value;
            return makeKnownValue((expr.op === "==" ? eq : !eq) ? 1n : 0n, 1);
          }
          case "<":
          case "<=":
          case ">":
          case ">=": {
            const cmpW = Math.max(l.width, r.width);
            const useSigned = l.signed && r.signed;
            const la = resizeLogic({ ...l, signed: useSigned }, cmpW);
            const rb = resizeLogic({ ...r, signed: useSigned }, cmpW);
            if (la.xMask !== 0n || rb.xMask !== 0n) return makeUnknownValue(1);
            const lv = toSignedBigInt(la);
            const rv = toSignedBigInt(rb);
            let res = false;
            if (expr.op === "<") res = lv < rv;
            else if (expr.op === "<=") res = lv <= rv;
            else if (expr.op === ">") res = lv > rv;
            else res = lv >= rv;
            return makeKnownValue(res ? 1n : 0n, 1);
          }
          case "&&": {
            const lt = isTruthy(l);
            const rtVal = isTruthy(r);
            if (!lt && l.xMask === 0n) return makeKnownValue(0n, 1);
            if (!rtVal && r.xMask === 0n) return makeKnownValue(0n, 1);
            if (lt && rtVal) return makeKnownValue(1n, 1);
            return makeUnknownValue(1);
          }
          case "||": {
            const lt = isTruthy(l);
            const rtVal = isTruthy(r);
            if (lt || rtVal) return makeKnownValue(1n, 1);
            if (l.xMask !== 0n || r.xMask !== 0n) return makeUnknownValue(1);
            return makeKnownValue(0n, 1);
          }
          default:
            return makeUnknownValue(opWidth);
        }
      }
      case "ternary": {
        const cond = this.evalExpr(rt, expr.cond);
        if (cond.xMask === 0n) {
          return isTruthy(cond)
            ? this.evalExpr(rt, expr.thenExpr, targetWidth)
            : this.evalExpr(rt, expr.elseExpr, targetWidth);
        }
        const t = this.evalExpr(rt, expr.thenExpr, targetWidth);
        const e = this.evalExpr(rt, expr.elseExpr, targetWidth);
        const w = Math.max(t.width, e.width);
        const ta = resizeLogic(t, w);
        const eb = resizeLogic(e, w);
        const diff = (ta.value ^ eb.value) & maskForWidth(w);
        const xMask = (ta.xMask | eb.xMask | diff) & maskForWidth(w);
        return { value: ta.value & ~xMask, xMask, width: w, signed: false };
      }
      case "call": {
        if (expr.name === "$signed" && expr.args.length === 1) {
          const inner = this.evalExpr(rt, expr.args[0], targetWidth);
          return { ...inner, signed: true };
        }
        if (expr.name === "$unsigned" && expr.args.length === 1) {
          const inner = this.evalExpr(rt, expr.args[0], targetWidth);
          return { ...inner, signed: false };
        }
        if (expr.name === "$clog2" && expr.args.length === 1) {
          const v = evalConstExpr(expr.args[0], rt.params);
          if (v !== undefined && v > 0n) {
            let n = v - 1n;
            let bits = 0n;
            while (n > 0n) {
              bits += 1n;
              n >>= 1n;
            }
            return makeKnownValue(bits, targetWidth ?? 32);
          }
        }
        return makeUnknownValue(targetWidth ?? 1);
      }
      default:
        return makeUnknownValue(targetWidth ?? 1);
    }
  }
}
