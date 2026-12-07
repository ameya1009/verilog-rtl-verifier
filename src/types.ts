export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

export type TokenType =
  | "keyword"
  | "identifier"
  | "number"
  | "string"
  | "operator"
  | "punct"
  | "system"
  | "macro"
  | "eof"
  | "unknown";

export interface Token {
  type: TokenType;
  value: string;
  location: SourceLocation;
}

export type Severity = "error" | "warning" | "info";

export type RuleId =
  | "RTL001"
  | "RTL002"
  | "RTL003"
  | "RTL004"
  | "RTL005"
  | "RTL006"
  | "RTL007"
  | "RTL008"
  | "RTL009"
  | "RTL010"
  | "RTL011"
  | "TB001"
  | "TB002"
  | "TB003"
  | "TB004"
  | "TB005";

export interface Diagnostic {
  ruleId: RuleId;
  severity: Severity;
  message: string;
  location: SourceLocation;
  hint?: string;
}

export interface RangeAst {
  msb: ExprAst;
  lsb: ExprAst;
}

export interface ParamDecl {
  name: string;
  defaultValue: ExprAst;
  isLocal: boolean;
  location: SourceLocation;
}

export type PortDirection = "input" | "output" | "inout";
export type SignalKind = "wire" | "reg" | "logic" | "integer" | "unspecified";

export interface PortDecl {
  name: string;
  direction: PortDirection;
  kind: SignalKind;
  signed: boolean;
  range?: RangeAst;
  location: SourceLocation;
}

export interface SignalDecl {
  name: string;
  kind: SignalKind;
  signed: boolean;
  range?: RangeAst;
  initialValue?: ExprAst;
  location: SourceLocation;
}

export type ExprAst =
  | {
      kind: "number";
      raw: string;
      width?: number;
      base?: "b" | "o" | "d" | "h";
      value?: bigint;
      hasX: boolean;
      hasZ: boolean;
      isUnsized: boolean;
      location: SourceLocation;
    }
  | {
      kind: "ident";
      name: string;
      location: SourceLocation;
    }
  | {
      kind: "string";
      value: string;
      location: SourceLocation;
    }
  | {
      kind: "unary";
      op: string;
      operand: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "binary";
      op: string;
      left: ExprAst;
      right: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "ternary";
      cond: ExprAst;
      thenExpr: ExprAst;
      elseExpr: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "index";
      target: ExprAst;
      index: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "slice";
      target: ExprAst;
      msb: ExprAst;
      lsb: ExprAst;
      indexedDirection?: "+:" | "-:";
      location: SourceLocation;
    }
  | {
      kind: "concat";
      parts: ExprAst[];
      location: SourceLocation;
    }
  | {
      kind: "repeat";
      count: ExprAst;
      expr: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "call";
      name: string;
      args: ExprAst[];
      location: SourceLocation;
    };

export interface SensitivityItem {
  edge?: "posedge" | "negedge";
  signal: string;
  location: SourceLocation;
}

export type AlwaysKind = "always" | "always_ff" | "always_comb" | "always_latch";

export interface CaseItem {
  patterns: ExprAst[];
  body: StmtAst;
  location: SourceLocation;
}

export type StmtAst =
  | {
      kind: "block";
      statements: StmtAst[];
      location: SourceLocation;
    }
  | {
      kind: "assign";
      target: ExprAst;
      value: ExprAst;
      blocking: boolean;
      delay?: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "if";
      cond: ExprAst;
      thenBranch: StmtAst;
      elseBranch?: StmtAst;
      location: SourceLocation;
    }
  | {
      kind: "case";
      variant: "case" | "casex" | "casez";
      expr: ExprAst;
      items: CaseItem[];
      defaultBranch?: StmtAst;
      location: SourceLocation;
    }
  | {
      kind: "for";
      init?: StmtAst;
      cond?: ExprAst;
      step?: StmtAst;
      body: StmtAst;
      location: SourceLocation;
    }
  | {
      kind: "repeat";
      count: ExprAst;
      body: StmtAst;
      location: SourceLocation;
    }
  | {
      kind: "delay";
      delay: ExprAst;
      stmt?: StmtAst;
      location: SourceLocation;
    }
  | {
      kind: "event";
      sensitivity: SensitivityItem[];
      isStar: boolean;
      stmt?: StmtAst;
      location: SourceLocation;
    }
  | {
      kind: "syscall";
      name: string;
      args: ExprAst[];
      location: SourceLocation;
    }
  | {
      kind: "assert";
      label?: string;
      expr?: ExprAst;
      location: SourceLocation;
    }
  | {
      kind: "empty";
      location: SourceLocation;
    };

export interface AssignStmt {
  target: ExprAst;
  value: ExprAst;
  location: SourceLocation;
}

export interface AlwaysBlock {
  kind: AlwaysKind;
  isStar: boolean;
  sensitivity: SensitivityItem[];
  delay?: ExprAst;
  body: StmtAst;
  location: SourceLocation;
}

export interface InitialBlock {
  body: StmtAst;
  location: SourceLocation;
}

export interface PortConnection {
  portName?: string;
  expr?: ExprAst;
  isExplicitOpen: boolean;
  location: SourceLocation;
}

export interface ParamOverride {
  paramName?: string;
  expr: ExprAst;
  location: SourceLocation;
}

export interface ModuleInstance {
  moduleName: string;
  instanceName: string;
  paramOverrides: ParamOverride[];
  connections: PortConnection[];
  location: SourceLocation;
}

export interface PropertyBlock {
  name: string;
  location: SourceLocation;
}

export interface ModuleAst {
  name: string;
  isAnsi: boolean;
  parameters: ParamDecl[];
  ports: PortDecl[];
  signals: SignalDecl[];
  assigns: AssignStmt[];
  alwaysBlocks: AlwaysBlock[];
  initialBlocks: InitialBlock[];
  instances: ModuleInstance[];
  properties: PropertyBlock[];
  assertions: StmtAst[];
  location: SourceLocation;
}

export interface ParseResult {
  modules: ModuleAst[];
  diagnostics: Diagnostic[];
}

export type VectorValue = number | string;

export interface TestVector {
  description?: string;
  inputs: Record<string, VectorValue>;
  cycles?: number;
  expect: Record<string, VectorValue>;
}

export interface ResetConfig {
  signal: string;
  activeLow?: boolean;
  cycles?: number;
}

export interface VectorTestSuite {
  topModule: string;
  clock?: string;
  reset?: ResetConfig;
  parameters?: Record<string, number | string>;
  vectors: TestVector[];
}

export interface VectorExpectMismatch {
  signal: string;
  expectedHex: string;
  expectedBin: string;
  actualHex: string;
  actualBin: string;
}

export interface VectorCaseResult {
  index: number;
  description: string;
  passed: boolean;
  cycle: number;
  inputs: Record<string, string>;
  mismatches: VectorExpectMismatch[];
}

export interface SimulationResult {
  topModule: string;
  passed: boolean;
  totalVectors: number;
  passedVectors: number;
  failedVectors: number;
  totalCycles: number;
  diagnostics: Diagnostic[];
  results: VectorCaseResult[];
}
