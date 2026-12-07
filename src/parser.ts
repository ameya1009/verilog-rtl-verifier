import { lexVerilog } from "./lexer.ts";
import type {
  AlwaysBlock,
  AlwaysKind,
  AssignStmt,
  CaseItem,
  Diagnostic,
  ExprAst,
  InitialBlock,
  ModuleAst,
  ModuleInstance,
  ParamDecl,
  ParamOverride,
  ParseResult,
  PortConnection,
  PortDecl,
  PortDirection,
  PropertyBlock,
  RangeAst,
  SensitivityItem,
  SignalDecl,
  SignalKind,
  SourceLocation,
  StmtAst,
  Token,
} from "./types.ts";

const DIRECTION_KEYWORDS = new Set<string>(["input", "output", "inout"]);
const SIGNAL_KIND_KEYWORDS = new Set<string>(["wire", "reg", "logic", "integer"]);

export function parseNumberLiteral(
  raw: string,
  location: SourceLocation,
): Extract<ExprAst, { kind: "number" }> {
  const cleaned = raw.replace(/_/g, "");
  const tickIdx = cleaned.indexOf("'");
  if (tickIdx === -1) {
    // Unsized decimal or real
    if (cleaned.includes(".")) {
      const num = Number.parseFloat(cleaned);
      return {
        kind: "number",
        raw,
        base: "d",
        value: Number.isFinite(num) ? BigInt(Math.trunc(num)) : 0n,
        hasX: false,
        hasZ: false,
        isUnsized: true,
        location,
      };
    }
    let value = 0n;
    try {
      value = BigInt(cleaned);
    } catch {
      value = 0n;
    }
    return {
      kind: "number",
      raw,
      base: "d",
      value,
      hasX: false,
      hasZ: false,
      isUnsized: true,
      location,
    };
  }

  const sizePart = cleaned.slice(0, tickIdx);
  const width = sizePart.length > 0 ? Number.parseInt(sizePart, 10) : undefined;
  const isUnsized = width === undefined;
  let rest = cleaned.slice(tickIdx + 1);
  if (rest.startsWith("s") || rest.startsWith("S")) {
    rest = rest.slice(1);
  }

  if (rest.length === 0) {
    return {
      kind: "number",
      raw,
      width,
      hasX: false,
      hasZ: false,
      isUnsized,
      location,
    };
  }

  const baseChar = rest[0].toLowerCase();
  if (baseChar === "0" || baseChar === "1" || baseChar === "x" || baseChar === "z") {
    return {
      kind: "number",
      raw,
      width,
      base: "b",
      value: baseChar === "1" ? 1n : 0n,
      hasX: baseChar === "x",
      hasZ: baseChar === "z",
      isUnsized: true,
      location,
    };
  }

  const base = (
    baseChar === "b" || baseChar === "o" || baseChar === "d" || baseChar === "h"
      ? baseChar
      : "d"
  ) as "b" | "o" | "d" | "h";
  const digits = rest.slice(1);
  const lowerDigits = digits.toLowerCase();
  const hasX = lowerDigits.includes("x") || lowerDigits.includes("?");
  const hasZ = lowerDigits.includes("z");

  let value: bigint | undefined;
  if (!hasX && !hasZ && digits.length > 0) {
    try {
      if (base === "b") {
        value = BigInt("0b" + digits);
      } else if (base === "o") {
        value = BigInt("0o" + digits);
      } else if (base === "h") {
        value = BigInt("0x" + digits);
      } else {
        value = BigInt(digits);
      }
    } catch {
      value = undefined;
    }
  }

  return {
    kind: "number",
    raw,
    width,
    base,
    value,
    hasX,
    hasZ,
    isUnsized,
    location,
  };
}

class Parser {
  private readonly tokens: Token[];
  private readonly diagnostics: Diagnostic[];
  private pos = 0;

  constructor(tokens: Token[], diagnostics: Diagnostic[]) {
    this.tokens = tokens;
    this.diagnostics = diagnostics;
  }

  private peek(offset = 0): Token {
    const idx = this.pos + offset;
    if (idx >= this.tokens.length) {
      return this.tokens[this.tokens.length - 1];
    }
    return this.tokens[idx];
  }

  private advance(): Token {
    const tok = this.peek();
    if (tok.type !== "eof") {
      this.pos += 1;
    }
    return tok;
  }

  private isAtEnd(): boolean {
    return this.peek().type === "eof";
  }

  private check(value: string): boolean {
    return this.peek().value === value;
  }

  private checkType(type: Token["type"]): boolean {
    return this.peek().type === type;
  }

  private match(value: string): boolean {
    if (this.check(value)) {
      this.advance();
      return true;
    }
    return false;
  }

  private error(message: string, location: SourceLocation = this.peek().location, hint?: string): void {
    this.diagnostics.push({
      ruleId: "RTL001",
      severity: "error",
      message,
      location,
      hint,
    });
  }

  private expect(value: string, contextMessage?: string): Token | undefined {
    if (this.check(value)) {
      return this.advance();
    }
    const tok = this.peek();
    const got = tok.type === "eof" ? "end of file" : `'${tok.value}'`;
    this.error(
      contextMessage
        ? `${contextMessage}: expected '${value}', found ${got}`
        : `Expected '${value}', found ${got}`,
      tok.location,
    );
    return undefined;
  }

  private expectIdentifier(contextMessage = "Expected identifier"): string | undefined {
    const tok = this.peek();
    if (tok.type === "identifier") {
      this.advance();
      return tok.value;
    }
    const got = tok.type === "eof" ? "end of file" : `'${tok.value}'`;
    this.error(`${contextMessage}, found ${got}`, tok.location);
    return undefined;
  }

  private syncTo(stops: Set<string>): void {
    while (!this.isAtEnd() && !stops.has(this.peek().value)) {
      this.advance();
    }
  }

  parseFile(): ModuleAst[] {
    const modules: ModuleAst[] = [];
    while (!this.isAtEnd()) {
      if (this.check("module")) {
        modules.push(this.parseModule());
      } else {
        const tok = this.peek();
        this.error(
          `Unexpected token '${tok.value}' outside of module declaration`,
          tok.location,
          "Top-level RTL constructs must be inside a 'module ... endmodule' block.",
        );
        this.advance();
      }
    }
    return modules;
  }

  private parseModule(): ModuleAst {
    const modTok = this.advance(); // 'module'
    const name = this.expectIdentifier("Expected module name") ?? "<anonymous>";

    const parameters: ParamDecl[] = [];
    const ports: PortDecl[] = [];
    const signals: SignalDecl[] = [];
    const assigns: AssignStmt[] = [];
    const alwaysBlocks: AlwaysBlock[] = [];
    const initialBlocks: InitialBlock[] = [];
    const instances: ModuleInstance[] = [];
    const properties: PropertyBlock[] = [];
    const assertions: StmtAst[] = [];
    let isAnsi = false;

    // Optional #(parameters)
    if (this.match("#")) {
      if (this.expect("(", "Expected '(' after '#' in module parameter list")) {
        this.parseHeaderParamList(parameters);
      }
    }

    // Optional (ports)
    const nonAnsiPortNames = new Set<string>();
    if (this.match("(")) {
      isAnsi = this.parseHeaderPortList(ports, nonAnsiPortNames);
    }

    this.expect(";", `Expected ';' after module header for '${name}'`);

    const bodyStops = new Set<string>([
      "endmodule",
      "parameter",
      "localparam",
      "input",
      "output",
      "inout",
      "wire",
      "reg",
      "logic",
      "integer",
      "assign",
      "always",
      "always_ff",
      "always_comb",
      "always_latch",
      "initial",
      "property",
      "assert",
    ]);

    let foundEndmodule = false;
    while (!this.isAtEnd()) {
      if (this.match("endmodule")) {
        foundEndmodule = true;
        // Optional : module_name in SystemVerilog
        if (this.match(":")) {
          if (this.checkType("identifier")) {
            this.advance();
          }
        }
        break;
      }

      const tok = this.peek();
      if (tok.value === ";") {
        this.advance();
        continue;
      }

      if (tok.value === "parameter" || tok.value === "localparam") {
        this.parseParamDeclStmt(parameters);
        continue;
      }

      if (DIRECTION_KEYWORDS.has(tok.value)) {
        this.parseBodyPortDecl(ports, signals, nonAnsiPortNames);
        continue;
      }

      if (SIGNAL_KIND_KEYWORDS.has(tok.value)) {
        this.parseBodySignalDecl(ports, signals);
        continue;
      }

      if (tok.value === "assign") {
        const stmt = this.parseAssignStmt();
        if (stmt) {
          assigns.push(stmt);
        }
        continue;
      }

      if (
        tok.value === "always" ||
        tok.value === "always_ff" ||
        tok.value === "always_comb" ||
        tok.value === "always_latch"
      ) {
        alwaysBlocks.push(this.parseAlwaysBlock());
        continue;
      }

      if (tok.value === "initial") {
        const initLoc = tok.location;
        this.advance();
        const body = this.parseStatement();
        initialBlocks.push({ body, location: initLoc });
        continue;
      }

      if (tok.value === "property") {
        properties.push(this.parsePropertyBlock());
        continue;
      }

      if (tok.value === "assert") {
        assertions.push(this.parseAssertStmt());
        continue;
      }

      if (tok.value === "generate") {
        this.advance();
        continue;
      }

      if (tok.value === "endgenerate") {
        this.advance();
        continue;
      }

      if (tok.value === "genvar") {
        this.advance();
        while (!this.isAtEnd() && !this.check(";")) {
          this.advance();
        }
        this.match(";");
        continue;
      }

      if (tok.value === "function") {
        this.skipBlockUntil("endfunction");
        continue;
      }

      // Labeled assertion e.g. `p_check: assert property (...);`
      if (tok.type === "identifier" && this.peek(1).value === ":") {
        const label = this.advance().value;
        this.advance(); // ':'
        if (this.check("assert")) {
          const stmt = this.parseAssertStmt(label);
          assertions.push(stmt);
        } else {
          this.error(`Unexpected labeled construct '${label}:'`, tok.location);
          this.syncTo(bodyStops);
        }
        continue;
      }

      // Module instantiation: <modName> [#(...)] <instName> (...);
      if (tok.type === "identifier" && (this.peek(1).value === "#" || this.peek(1).type === "identifier")) {
        const instList = this.parseModuleInstantiation();
        instances.push(...instList);
        continue;
      }

      this.error(`Unexpected token '${tok.value}' inside module '${name}'`, tok.location);
      this.advance();
      this.syncTo(bodyStops);
    }

    if (!foundEndmodule) {
      this.error(
        `Missing 'endmodule' for module '${name}'`,
        modTok.location,
        `Add 'endmodule' to close module '${name}'.`,
      );
    }

    return {
      name,
      isAnsi,
      parameters,
      ports,
      signals,
      assigns,
      alwaysBlocks,
      initialBlocks,
      instances,
      properties,
      assertions,
      location: modTok.location,
    };
  }

  private skipBlockUntil(endKeyword: string): void {
    this.advance();
    while (!this.isAtEnd() && !this.check(endKeyword) && !this.check("endmodule")) {
      this.advance();
    }
    this.match(endKeyword);
  }

  private parseHeaderParamList(parameters: ParamDecl[]): void {
    if (this.match(")")) {
      return;
    }
    while (!this.isAtEnd() && !this.check(")")) {
      const isLocal = this.peek().value === "localparam";
      if (this.check("parameter") || this.check("localparam")) {
        this.advance();
      }
      if (this.check("integer") || this.check("logic") || this.check("reg")) {
        this.advance();
      }
      if (this.check("signed") || this.check("unsigned")) {
        this.advance();
      }
      if (this.check("[")) {
        this.parseRange();
      }
      const pLoc = this.peek().location;
      const pName = this.expectIdentifier("Expected parameter name");
      let defaultValue: ExprAst = {
        kind: "number",
        raw: "0",
        base: "d",
        value: 0n,
        hasX: false,
        hasZ: false,
        isUnsized: true,
        location: pLoc,
      };
      if (this.match("=")) {
        defaultValue = this.parseExpr();
      } else {
        this.error(`Expected '=' in parameter '${pName ?? "<unknown>"}' declaration`, pLoc);
      }
      if (pName) {
        parameters.push({ name: pName, defaultValue, isLocal, location: pLoc });
      }
      if (!this.match(",")) {
        break;
      }
    }
    this.expect(")", "Expected ')' to close module parameter list");
  }

  private parseHeaderPortList(ports: PortDecl[], nonAnsiPortNames: Set<string>): boolean {
    if (this.match(")")) {
      return true;
    }

    let isAnsi = false;
    let currentDir: PortDirection | undefined;
    let currentKind: SignalKind = "unspecified";
    let currentSigned = false;
    let currentRange: RangeAst | undefined;

    while (!this.isAtEnd() && !this.check(")")) {
      const tok = this.peek();
      if (DIRECTION_KEYWORDS.has(tok.value)) {
        isAnsi = true;
        currentDir = this.advance().value as PortDirection;
        currentKind = "unspecified";
        currentSigned = false;
        currentRange = undefined;

        if (SIGNAL_KIND_KEYWORDS.has(this.peek().value)) {
          currentKind = this.advance().value as SignalKind;
        }
        if (this.match("signed")) {
          currentSigned = true;
        } else if (this.match("unsigned")) {
          currentSigned = false;
        }
        if (this.check("[")) {
          currentRange = this.parseRange();
        }
      } else if (SIGNAL_KIND_KEYWORDS.has(tok.value) && currentDir) {
        currentKind = this.advance().value as SignalKind;
        if (this.match("signed")) {
          currentSigned = true;
        }
        if (this.check("[")) {
          currentRange = this.parseRange();
        }
      }

      const nameLoc = this.peek().location;
      const portName = this.expectIdentifier("Expected port name");
      if (portName) {
        if (currentDir) {
          ports.push({
            name: portName,
            direction: currentDir,
            kind: currentKind,
            signed: currentSigned,
            range: currentRange,
            location: nameLoc,
          });
        } else {
          nonAnsiPortNames.add(portName);
          ports.push({
            name: portName,
            direction: "input",
            kind: "unspecified",
            signed: false,
            location: nameLoc,
          });
        }
      }

      if (this.match(",")) {
        if (this.check(")")) {
          this.error("Trailing ',' in module port list", this.peek().location);
          break;
        }
        continue;
      }
      break;
    }

    this.expect(")", "Expected ')' to close module port list");
    return isAnsi;
  }

  private parseParamDeclStmt(parameters: ParamDecl[]): void {
    const kw = this.advance().value; // parameter | localparam
    const isLocal = kw === "localparam";
    if (this.check("integer") || this.check("logic") || this.check("reg")) {
      this.advance();
    }
    if (this.check("signed") || this.check("unsigned")) {
      this.advance();
    }
    if (this.check("[")) {
      this.parseRange();
    }

    while (!this.isAtEnd()) {
      const loc = this.peek().location;
      const name = this.expectIdentifier("Expected parameter name");
      let defaultValue: ExprAst = {
        kind: "number",
        raw: "0",
        base: "d",
        value: 0n,
        hasX: false,
        hasZ: false,
        isUnsized: true,
        location: loc,
      };
      if (this.match("=")) {
        defaultValue = this.parseExpr();
      } else {
        this.error(`Expected '=' in ${kw} declaration`, loc);
      }
      if (name) {
        parameters.push({ name, defaultValue, isLocal, location: loc });
      }
      if (!this.match(",")) {
        break;
      }
    }

    this.expect(";", `Expected ';' after ${kw} declaration`);
  }

  private parseBodyPortDecl(
    ports: PortDecl[],
    signals: SignalDecl[],
    nonAnsiPortNames: Set<string>,
  ): void {
    const dirTok = this.advance();
    const direction = dirTok.value as PortDirection;
    let kind: SignalKind = "unspecified";
    let signed = false;
    let range: RangeAst | undefined;

    if (SIGNAL_KIND_KEYWORDS.has(this.peek().value)) {
      kind = this.advance().value as SignalKind;
    }
    if (this.match("signed")) {
      signed = true;
    } else if (this.match("unsigned")) {
      signed = false;
    }
    if (this.check("[")) {
      range = this.parseRange();
    }

    while (!this.isAtEnd()) {
      const nameLoc = this.peek().location;
      const name = this.expectIdentifier(`Expected port name after '${direction}'`);
      if (name) {
        const existing = ports.find((p) => p.name === name);
        if (existing && nonAnsiPortNames.has(name)) {
          existing.direction = direction;
          if (kind !== "unspecified") {
            existing.kind = kind;
          }
          existing.signed = signed || existing.signed;
          if (range) {
            existing.range = range;
          }
          existing.location = nameLoc;
        } else if (existing) {
          this.error(`Duplicate port declaration '${name}'`, nameLoc);
        } else {
          ports.push({
            name,
            direction,
            kind,
            signed,
            range,
            location: nameLoc,
          });
          // Also keep track in case non-ANSI header didn't list it
          if (signals.some((s) => s.name === name)) {
            // Merge if signal was declared earlier
          }
        }
      }
      if (!this.match(",")) {
        break;
      }
    }

    this.expect(";", `Expected ';' after '${direction}' port declaration`);
  }

  private parseBodySignalDecl(ports: PortDecl[], signals: SignalDecl[]): void {
    const kindTok = this.advance();
    const kind = kindTok.value as SignalKind;
    let signed = false;
    let range: RangeAst | undefined;

    if (this.match("signed")) {
      signed = true;
    } else if (this.match("unsigned")) {
      signed = false;
    }
    if (this.check("[")) {
      range = this.parseRange();
    }

    while (!this.isAtEnd()) {
      const nameLoc = this.peek().location;
      const name = this.expectIdentifier(`Expected signal name after '${kind}'`);
      // Optional unpacked array dimension like reg [7:0] mem [0:15];
      while (this.check("[")) {
        this.parseRange();
      }
      let initialValue: ExprAst | undefined;
      if (this.match("=")) {
        initialValue = this.parseExpr();
      }

      if (name) {
        const matchingPort = ports.find((p) => p.name === name);
        if (matchingPort && matchingPort.kind === "unspecified") {
          matchingPort.kind = kind;
          if (signed) {
            matchingPort.signed = true;
          }
          if (range && !matchingPort.range) {
            matchingPort.range = range;
          }
        } else {
          signals.push({
            name,
            kind,
            signed,
            range,
            initialValue,
            location: nameLoc,
          });
        }
      }
      if (!this.match(",")) {
        break;
      }
    }

    this.expect(";", `Expected ';' after '${kind}' declaration`);
  }

  private parseRange(): RangeAst {
    const startLoc = this.peek().location;
    this.expect("[", "Expected '[' for vector range");
    const msb = this.parseExpr();
    let lsb: ExprAst = msb;
    if (this.match(":")) {
      lsb = this.parseExpr();
    } else {
      this.error("Expected ':' in vector range '[msb:lsb]'", startLoc);
    }
    this.expect("]", "Expected ']' to close vector range");
    return { msb, lsb };
  }

  private parseAssignStmt(): AssignStmt | undefined {
    const assignTok = this.advance(); // 'assign'
    // Optional delay e.g. assign #1 y = a;
    if (this.match("#")) {
      this.parseDelayExpr();
    }
    const target = this.parseLValue();
    if (!this.expect("=", "Expected '=' in continuous assign")) {
      this.syncTo(new Set([";", "endmodule"]));
      this.match(";");
      return undefined;
    }
    const value = this.parseExpr();
    this.expect(";", "Expected ';' after continuous assign");
    return {
      target,
      value,
      location: assignTok.location,
    };
  }

  private parseAlwaysBlock(): AlwaysBlock {
    const tok = this.advance();
    const kind = tok.value as AlwaysKind;
    let isStar = kind === "always_comb" || kind === "always_latch";
    let sensitivity: SensitivityItem[] = [];
    let delay: ExprAst | undefined;

    if (this.match("@")) {
      const parsed = this.parseEventControl();
      isStar = isStar || parsed.isStar;
      sensitivity = parsed.sensitivity;
    } else if (this.match("#")) {
      delay = this.parseDelayExpr();
    }

    const body = this.parseStatement();
    return {
      kind,
      isStar,
      sensitivity,
      delay,
      body,
      location: tok.location,
    };
  }

  private parseEventControl(): { isStar: boolean; sensitivity: SensitivityItem[] } {
    if (this.match("*")) {
      return { isStar: true, sensitivity: [] };
    }
    if (!this.expect("(", "Expected '(' after '@'")) {
      return { isStar: false, sensitivity: [] };
    }
    if (this.match("*")) {
      this.expect(")", "Expected ')' after '@(*'");
      return { isStar: true, sensitivity: [] };
    }

    const sensitivity: SensitivityItem[] = [];
    while (!this.isAtEnd() && !this.check(")")) {
      const itemLoc = this.peek().location;
      let edge: "posedge" | "negedge" | undefined;
      if (this.check("posedge") || this.check("negedge")) {
        edge = this.advance().value as "posedge" | "negedge";
      }
      const sigName = this.expectIdentifier("Expected signal name in sensitivity list");
      if (sigName) {
        sensitivity.push({ edge, signal: sigName, location: itemLoc });
      }
      if (this.match("or") || this.match(",")) {
        continue;
      }
      if (!this.check(")")) {
        break;
      }
    }
    this.expect(")", "Expected ')' to close sensitivity list");
    return { isStar: false, sensitivity };
  }

  private parsePropertyBlock(): PropertyBlock {
    const startTok = this.advance(); // 'property'
    const name = this.expectIdentifier("Expected property name") ?? "<anonymous_property>";
    // Consume tokens until endproperty
    let depth = 0;
    while (!this.isAtEnd()) {
      if (this.check("endproperty")) {
        this.advance();
        if (this.match(":")) {
          if (this.checkType("identifier")) {
            this.advance();
          }
        }
        return { name, location: startTok.location };
      }
      if (this.check("endmodule")) {
        this.error(`Missing 'endproperty' for property '${name}'`, startTok.location);
        return { name, location: startTok.location };
      }
      if (this.check("(")) depth += 1;
      if (this.check(")") && depth > 0) depth -= 1;
      this.advance();
    }
    this.error(`Missing 'endproperty' for property '${name}'`, startTok.location);
    return { name, location: startTok.location };
  }

  private parseAssertStmt(label?: string): Extract<StmtAst, { kind: "assert" }> {
    const assertTok = this.advance(); // 'assert'
    let expr: ExprAst | undefined;
    if (this.match("property")) {
      if (this.match("(")) {
        // Parse balanced expression or skip complex SVA sequence operators cleanly
        let parenDepth = 1;
        while (!this.isAtEnd() && parenDepth > 0) {
          if (this.check("(")) parenDepth += 1;
          else if (this.check(")")) parenDepth -= 1;
          if (parenDepth > 0) {
            this.advance();
          } else {
            this.advance(); // closing ')'
          }
        }
      }
    } else if (this.match("(")) {
      expr = this.parseExpr();
      this.expect(")", "Expected ')' in assert statement");
    }

    if (this.match("else")) {
      this.parseStatement();
    } else {
      this.match(";");
    }

    return {
      kind: "assert",
      label,
      expr,
      location: assertTok.location,
    };
  }

  private parseModuleInstantiation(): ModuleInstance[] {
    const modTok = this.advance();
    const moduleName = modTok.value;
    const paramOverrides: ParamOverride[] = [];

    if (this.match("#")) {
      if (this.expect("(", "Expected '(' after '#' in parameter override")) {
        this.parseParamOverrides(paramOverrides);
      }
    }

    const instances: ModuleInstance[] = [];
    while (!this.isAtEnd()) {
      const instLoc = this.peek().location;
      const instanceName = this.expectIdentifier(`Expected instance name for module '${moduleName}'`) ?? "<inst>";
      const connections: PortConnection[] = [];
      if (this.expect("(", `Expected '(' for port connections of '${instanceName}'`)) {
        this.parsePortConnections(connections);
      }
      instances.push({
        moduleName,
        instanceName,
        paramOverrides,
        connections,
        location: instLoc,
      });
      if (!this.match(",")) {
        break;
      }
    }

    this.expect(";", `Expected ';' after instantiation of '${moduleName}'`);
    return instances;
  }

  private parseParamOverrides(overrides: ParamOverride[]): void {
    if (this.match(")")) {
      return;
    }
    while (!this.isAtEnd() && !this.check(")")) {
      const loc = this.peek().location;
      if (this.match(".")) {
        const paramName = this.expectIdentifier("Expected parameter name after '.'");
        this.expect("(", "Expected '(' in named parameter override");
        const expr = this.parseExpr();
        this.expect(")", "Expected ')' after parameter override expression");
        overrides.push({ paramName, expr, location: loc });
      } else {
        const expr = this.parseExpr();
        overrides.push({ expr, location: loc });
      }
      if (!this.match(",")) {
        break;
      }
    }
    this.expect(")", "Expected ')' to close parameter overrides");
  }

  private parsePortConnections(connections: PortConnection[]): void {
    if (this.match(")")) {
      return;
    }
    while (!this.isAtEnd() && !this.check(")")) {
      const loc = this.peek().location;
      if (this.match(".")) {
        const portName = this.expectIdentifier("Expected port name after '.'");
        this.expect("(", "Expected '(' after port name");
        if (this.check(")")) {
          this.advance();
          connections.push({
            portName,
            isExplicitOpen: true,
            location: loc,
          });
        } else {
          const expr = this.parseExpr();
          this.expect(")", "Expected ')' after port connection expression");
          connections.push({
            portName,
            expr,
            isExplicitOpen: false,
            location: loc,
          });
        }
      } else {
        const expr = this.parseExpr();
        connections.push({
          expr,
          isExplicitOpen: false,
          location: loc,
        });
      }
      if (!this.match(",")) {
        break;
      }
    }
    this.expect(")", "Expected ')' to close port connection list");
  }

  private parseStatement(): StmtAst {
    const tok = this.peek();

    if (this.match(";")) {
      return { kind: "empty", location: tok.location };
    }

    if (this.check("begin")) {
      return this.parseBlockStmt();
    }

    if (this.check("if")) {
      return this.parseIfStmt();
    }

    if (this.check("case") || this.check("casex") || this.check("casez")) {
      return this.parseCaseStmt();
    }

    if (this.check("for")) {
      return this.parseForStmt();
    }

    if (this.check("repeat")) {
      return this.parseRepeatStmt();
    }

    if (this.check("while")) {
      const wTok = this.advance();
      this.expect("(", "Expected '(' after 'while'");
      this.parseExpr();
      this.expect(")", "Expected ')' after 'while' condition");
      return this.parseStatement() ?? { kind: "empty", location: wTok.location };
    }

    if (this.match("#")) {
      const delay = this.parseDelayExpr();
      if (this.match(";")) {
        return { kind: "delay", delay, location: tok.location };
      }
      const stmt = this.parseStatement();
      return { kind: "delay", delay, stmt, location: tok.location };
    }

    if (this.match("@")) {
      const ev = this.parseEventControl();
      if (this.match(";")) {
        return {
          kind: "event",
          sensitivity: ev.sensitivity,
          isStar: ev.isStar,
          location: tok.location,
        };
      }
      const stmt = this.parseStatement();
      return {
        kind: "event",
        sensitivity: ev.sensitivity,
        isStar: ev.isStar,
        stmt,
        location: tok.location,
      };
    }

    if (this.check("assert")) {
      return this.parseAssertStmt();
    }

    if (tok.type === "system") {
      return this.parseSyscallStmt();
    }

    // Procedural assignment
    if (tok.type === "identifier" || tok.value === "{") {
      return this.parseProceduralAssignStmt();
    }

    this.error(`Unexpected token '${tok.value}' in statement`, tok.location);
    this.advance();
    this.syncTo(new Set([";", "end", "endcase", "endmodule"]));
    this.match(";");
    return { kind: "empty", location: tok.location };
  }

  private parseBlockStmt(): Extract<StmtAst, { kind: "block" }> {
    const beginTok = this.advance(); // 'begin'
    // Optional `: block_name`
    if (this.match(":")) {
      if (this.checkType("identifier")) {
        this.advance();
      }
    }
    const statements: StmtAst[] = [];
    let closed = false;
    while (!this.isAtEnd()) {
      if (this.match("end")) {
        closed = true;
        if (this.match(":")) {
          if (this.checkType("identifier")) {
            this.advance();
          }
        }
        break;
      }
      if (this.check("endmodule")) {
        break;
      }
      statements.push(this.parseStatement());
    }
    if (!closed) {
      this.error("Unbalanced 'begin' block: missing 'end'", beginTok.location);
    }
    return { kind: "block", statements, location: beginTok.location };
  }

  private parseIfStmt(): Extract<StmtAst, { kind: "if" }> {
    const ifTok = this.advance();
    this.expect("(", "Expected '(' after 'if'");
    const cond = this.parseExpr();
    this.expect(")", "Expected ')' after 'if' condition");
    const thenBranch = this.parseStatement();
    let elseBranch: StmtAst | undefined;
    if (this.match("else")) {
      elseBranch = this.parseStatement();
    }
    return {
      kind: "if",
      cond,
      thenBranch,
      elseBranch,
      location: ifTok.location,
    };
  }

  private parseCaseStmt(): Extract<StmtAst, { kind: "case" }> {
    const caseTok = this.advance();
    const variant = caseTok.value as "case" | "casex" | "casez";
    this.expect("(", `Expected '(' after '${variant}'`);
    const expr = this.parseExpr();
    this.expect(")", `Expected ')' after '${variant}' expression`);

    const items: CaseItem[] = [];
    let defaultBranch: StmtAst | undefined;
    let closed = false;

    while (!this.isAtEnd()) {
      if (this.match("endcase")) {
        closed = true;
        break;
      }
      if (this.check("endmodule")) {
        break;
      }
      const itemLoc = this.peek().location;
      if (this.match("default")) {
        this.match(":");
        defaultBranch = this.parseStatement();
        continue;
      }

      const patterns: ExprAst[] = [];
      patterns.push(this.parseExpr());
      while (this.match(",")) {
        patterns.push(this.parseExpr());
      }
      if (!this.expect(":", "Expected ':' after case item pattern")) {
        this.syncTo(new Set([";", "endcase", "default", "endmodule"]));
        this.match(";");
        continue;
      }
      const body = this.parseStatement();
      items.push({ patterns, body, location: itemLoc });
    }

    if (!closed) {
      this.error(`Unbalanced '${variant}' block: missing 'endcase'`, caseTok.location);
    }

    return {
      kind: "case",
      variant,
      expr,
      items,
      defaultBranch,
      location: caseTok.location,
    };
  }

  private parseForStmt(): Extract<StmtAst, { kind: "for" }> {
    const forTok = this.advance();
    this.expect("(", "Expected '(' after 'for'");
    // Optional inline integer/genvar in SV for-loop
    if (this.check("integer") || this.check("int")) {
      this.advance();
    }
    let init: StmtAst | undefined;
    if (!this.check(";")) {
      init = this.parseProceduralAssignNoSemi();
    }
    this.expect(";", "Expected ';' after 'for' initializer");

    let cond: ExprAst | undefined;
    if (!this.check(";")) {
      cond = this.parseExpr();
    }
    this.expect(";", "Expected ';' after 'for' condition");

    let step: StmtAst | undefined;
    if (!this.check(")")) {
      step = this.parseProceduralAssignNoSemi();
    }
    this.expect(")", "Expected ')' after 'for' header");
    const body = this.parseStatement();
    return {
      kind: "for",
      init,
      cond,
      step,
      body,
      location: forTok.location,
    };
  }

  private parseRepeatStmt(): Extract<StmtAst, { kind: "repeat" }> {
    const repTok = this.advance();
    this.expect("(", "Expected '(' after 'repeat'");
    const count = this.parseExpr();
    this.expect(")", "Expected ')' after 'repeat' count");
    const body = this.parseStatement();
    return {
      kind: "repeat",
      count,
      body,
      location: repTok.location,
    };
  }

  private parseSyscallStmt(): Extract<StmtAst, { kind: "syscall" }> {
    const sysTok = this.advance();
    const args: ExprAst[] = [];
    if (this.match("(")) {
      if (!this.check(")")) {
        args.push(this.parseExpr());
        while (this.match(",")) {
          args.push(this.parseExpr());
        }
      }
      this.expect(")", `Expected ')' after '${sysTok.value}' arguments`);
    }
    this.expect(";", `Expected ';' after system task '${sysTok.value}'`);
    return {
      kind: "syscall",
      name: sysTok.value,
      args,
      location: sysTok.location,
    };
  }

  private parseProceduralAssignNoSemi(): Extract<StmtAst, { kind: "assign" }> {
    const loc = this.peek().location;
    const target = this.parseLValue();
    // Handle i++ / i-- in for-loop step
    if (this.match("++")) {
      return {
        kind: "assign",
        target,
        value: {
          kind: "binary",
          op: "+",
          left: target,
          right: {
            kind: "number",
            raw: "1",
            base: "d",
            value: 1n,
            hasX: false,
            hasZ: false,
            isUnsized: true,
            location: loc,
          },
          location: loc,
        },
        blocking: true,
        location: loc,
      };
    }
    if (this.match("--")) {
      return {
        kind: "assign",
        target,
        value: {
          kind: "binary",
          op: "-",
          left: target,
          right: {
            kind: "number",
            raw: "1",
            base: "d",
            value: 1n,
            hasX: false,
            hasZ: false,
            isUnsized: true,
            location: loc,
          },
          location: loc,
        },
        blocking: true,
        location: loc,
      };
    }

    let blocking = true;
    if (this.match("<=")) {
      blocking = false;
    } else if (this.match("=")) {
      blocking = true;
    } else if (this.match("+=")) {
      const rhs = this.parseExpr();
      return {
        kind: "assign",
        target,
        value: { kind: "binary", op: "+", left: target, right: rhs, location: loc },
        blocking: true,
        location: loc,
      };
    } else if (this.match("-=")) {
      const rhs = this.parseExpr();
      return {
        kind: "assign",
        target,
        value: { kind: "binary", op: "-", left: target, right: rhs, location: loc },
        blocking: true,
        location: loc,
      };
    } else {
      this.error(`Expected '=' or '<=' in assignment`, this.peek().location);
      return {
        kind: "assign",
        target,
        value: {
          kind: "number",
          raw: "0",
          base: "d",
          value: 0n,
          hasX: false,
          hasZ: false,
          isUnsized: true,
          location: loc,
        },
        blocking: true,
        location: loc,
      };
    }

    let delay: ExprAst | undefined;
    if (this.match("#")) {
      delay = this.parseDelayExpr();
    }
    const value = this.parseExpr();
    return {
      kind: "assign",
      target,
      value,
      blocking,
      delay,
      location: loc,
    };
  }

  private parseProceduralAssignStmt(): Extract<StmtAst, { kind: "assign" }> {
    const stmt = this.parseProceduralAssignNoSemi();
    this.expect(";", "Expected ';' after assignment statement");
    return stmt;
  }

  private parseDelayExpr(): ExprAst {
    if (this.match("(")) {
      const expr = this.parseExpr();
      this.expect(")", "Expected ')' after delay expression");
      return expr;
    }
    return this.parsePrimary();
  }

  private parseLValue(): ExprAst {
    if (this.check("{")) {
      return this.parseConcatOrRepeat();
    }
    const tok = this.peek();
    const name = this.expectIdentifier("Expected target signal in assignment") ?? "<invalid>";
    let expr: ExprAst = { kind: "ident", name, location: tok.location };
    expr = this.parsePostfix(expr);
    return expr;
  }

  private parseExpr(): ExprAst {
    return this.parseTernary();
  }

  private parseTernary(): ExprAst {
    const cond = this.parseLogicalOr();
    if (this.match("?")) {
      const thenExpr = this.parseExpr();
      this.expect(":", "Expected ':' in ternary '?:' expression");
      const elseExpr = this.parseTernary();
      return {
        kind: "ternary",
        cond,
        thenExpr,
        elseExpr,
        location: cond.location,
      };
    }
    return cond;
  }

  private parseLogicalOr(): ExprAst {
    let left = this.parseLogicalAnd();
    while (this.match("||")) {
      const right = this.parseLogicalAnd();
      left = { kind: "binary", op: "||", left, right, location: left.location };
    }
    return left;
  }

  private parseLogicalAnd(): ExprAst {
    let left = this.parseBitwiseOr();
    while (this.match("&&")) {
      const right = this.parseBitwiseOr();
      left = { kind: "binary", op: "&&", left, right, location: left.location };
    }
    return left;
  }

  private parseBitwiseOr(): ExprAst {
    let left = this.parseBitwiseXor();
    while (this.match("|")) {
      const right = this.parseBitwiseXor();
      left = { kind: "binary", op: "|", left, right, location: left.location };
    }
    return left;
  }

  private parseBitwiseXor(): ExprAst {
    let left = this.parseBitwiseAnd();
    while (this.check("^") || this.check("~^") || this.check("^~")) {
      const op = this.advance().value;
      const right = this.parseBitwiseAnd();
      left = { kind: "binary", op, left, right, location: left.location };
    }
    return left;
  }

  private parseBitwiseAnd(): ExprAst {
    let left = this.parseEquality();
    while (this.match("&")) {
      const right = this.parseEquality();
      left = { kind: "binary", op: "&", left, right, location: left.location };
    }
    return left;
  }

  private parseEquality(): ExprAst {
    let left = this.parseRelational();
    while (
      this.check("==") ||
      this.check("!=") ||
      this.check("===") ||
      this.check("!==") ||
      this.check("==?") ||
      this.check("!=?")
    ) {
      const op = this.advance().value;
      const right = this.parseRelational();
      left = { kind: "binary", op, left, right, location: left.location };
    }
    return left;
  }

  private parseRelational(): ExprAst {
    let left = this.parseShift();
    while (this.check("<") || this.check("<=") || this.check(">") || this.check(">=")) {
      const op = this.advance().value;
      const right = this.parseShift();
      left = { kind: "binary", op, left, right, location: left.location };
    }
    return left;
  }

  private parseShift(): ExprAst {
    let left = this.parseAdditive();
    while (this.check("<<") || this.check(">>") || this.check("<<<") || this.check(">>>")) {
      const op = this.advance().value;
      const right = this.parseAdditive();
      left = { kind: "binary", op, left, right, location: left.location };
    }
    return left;
  }

  private parseAdditive(): ExprAst {
    let left = this.parseMultiplicative();
    while (this.check("+") || this.check("-")) {
      const op = this.advance().value;
      const right = this.parseMultiplicative();
      left = { kind: "binary", op, left, right, location: left.location };
    }
    return left;
  }

  private parseMultiplicative(): ExprAst {
    let left = this.parseUnary();
    while (this.check("*") || this.check("/") || this.check("%")) {
      const op = this.advance().value;
      const right = this.parseUnary();
      left = { kind: "binary", op, left, right, location: left.location };
    }
    return left;
  }

  private parseUnary(): ExprAst {
    if (
      this.check("+") ||
      this.check("-") ||
      this.check("!") ||
      this.check("~") ||
      this.check("&") ||
      this.check("~&") ||
      this.check("|") ||
      this.check("~|") ||
      this.check("^") ||
      this.check("~^") ||
      this.check("^~")
    ) {
      const opTok = this.advance();
      const operand = this.parseUnary();
      return {
        kind: "unary",
        op: opTok.value,
        operand,
        location: opTok.location,
      };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprAst {
    const tok = this.peek();

    if (tok.type === "number") {
      this.advance();
      return parseNumberLiteral(tok.value, tok.location);
    }

    if (tok.type === "string") {
      this.advance();
      return {
        kind: "string",
        value: tok.value.slice(1, tok.value.endsWith('"') ? -1 : undefined),
        location: tok.location,
      };
    }

    if (tok.type === "system") {
      this.advance();
      const args: ExprAst[] = [];
      if (this.match("(")) {
        if (!this.check(")")) {
          args.push(this.parseExpr());
          while (this.match(",")) {
            args.push(this.parseExpr());
          }
        }
        this.expect(")", `Expected ')' after '${tok.value}' arguments`);
      }
      return this.parsePostfix({
        kind: "call",
        name: tok.value,
        args,
        location: tok.location,
      });
    }

    if (tok.type === "identifier") {
      this.advance();
      let expr: ExprAst = { kind: "ident", name: tok.value, location: tok.location };
      if (this.match("(")) {
        const args: ExprAst[] = [];
        if (!this.check(")")) {
          args.push(this.parseExpr());
          while (this.match(",")) {
            args.push(this.parseExpr());
          }
        }
        this.expect(")", `Expected ')' after function call '${tok.value}'`);
        expr = { kind: "call", name: tok.value, args, location: tok.location };
      }
      return this.parsePostfix(expr);
    }

    if (this.match("(")) {
      const inner = this.parseExpr();
      this.expect(")", "Expected ')' to close parenthesized expression");
      return this.parsePostfix(inner);
    }

    if (this.check("{")) {
      return this.parsePostfix(this.parseConcatOrRepeat());
    }

    this.error(`Unexpected token '${tok.value}' in expression`, tok.location);
    if (!this.isAtEnd()) {
      this.advance();
    }
    return {
      kind: "number",
      raw: "0",
      base: "d",
      value: 0n,
      hasX: false,
      hasZ: false,
      isUnsized: true,
      location: tok.location,
    };
  }

  private parseConcatOrRepeat(): ExprAst {
    const startTok = this.advance(); // '{'
    const first = this.parseExpr();

    // Replication: {count{expr, ...}}
    if (this.match("{")) {
      const innerParts: ExprAst[] = [this.parseExpr()];
      while (this.match(",")) {
        innerParts.push(this.parseExpr());
      }
      this.expect("}", "Expected '}' to close replication inner expression");
      this.expect("}", "Expected '}' to close replication expression");
      const innerExpr: ExprAst =
        innerParts.length === 1
          ? innerParts[0]
          : { kind: "concat", parts: innerParts, location: innerParts[0].location };
      return {
        kind: "repeat",
        count: first,
        expr: innerExpr,
        location: startTok.location,
      };
    }

    const parts: ExprAst[] = [first];
    while (this.match(",")) {
      parts.push(this.parseExpr());
    }
    this.expect("}", "Expected '}' to close concatenation");
    return {
      kind: "concat",
      parts,
      location: startTok.location,
    };
  }

  private parsePostfix(base: ExprAst): ExprAst {
    let expr = base;
    while (this.match("[")) {
      const first = this.parseExpr();
      if (this.match(":")) {
        const lsb = this.parseExpr();
        this.expect("]", "Expected ']' after bit-slice");
        expr = { kind: "slice", target: expr, msb: first, lsb, location: expr.location };
      } else if (this.check("+:") || this.check("-:")) {
        const dir = this.advance().value as "+:" | "-:";
        const width = this.parseExpr();
        this.expect("]", "Expected ']' after indexed part-select");
        expr = {
          kind: "slice",
          target: expr,
          msb: first,
          lsb: width,
          indexedDirection: dir,
          location: expr.location,
        };
      } else {
        this.expect("]", "Expected ']' after bit-index");
        expr = { kind: "index", target: expr, index: first, location: expr.location };
      }
    }
    return expr;
  }
}

export function parseVerilog(source: string, file = "<input>"): ParseResult {
  const lexResult = lexVerilog(source, file);
  const diagnostics: Diagnostic[] = [...lexResult.diagnostics];
  const parser = new Parser(lexResult.tokens, diagnostics);
  const modules = parser.parseFile();
  return { modules, diagnostics };
}
