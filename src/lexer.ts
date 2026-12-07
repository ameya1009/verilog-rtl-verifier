import type { Diagnostic, SourceLocation, Token } from "./types.ts";

const VERILOG_KEYWORDS = new Set<string>([
  "module",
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
  "signed",
  "unsigned",
  "assign",
  "always",
  "always_ff",
  "always_comb",
  "always_latch",
  "initial",
  "begin",
  "end",
  "if",
  "else",
  "case",
  "casex",
  "casez",
  "default",
  "endcase",
  "for",
  "repeat",
  "while",
  "posedge",
  "negedge",
  "or",
  "property",
  "endproperty",
  "assert",
  "disable",
  "iff",
  "generate",
  "endgenerate",
  "genvar",
  "function",
  "endfunction",
]);

const MULTI_CHAR_OPS = [
  "<<<",
  ">>>",
  "===",
  "!==",
  "==?",
  "!=?",
  "|->",
  "|=>",
  "<=",
  ">=",
  "==",
  "!=",
  "<<",
  ">>",
  "&&",
  "||",
  "~&",
  "~|",
  "~^",
  "^~",
  "+:",
  "-:",
  "->",
  "++",
  "--",
  "+=",
  "-=",
  "::",
];

const SINGLE_CHAR_OPS = new Set<string>([
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "~",
  "!",
  "<",
  ">",
  "=",
  "?",
  ":",
]);

const PUNCT_CHARS = new Set<string>([
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  ",",
  ";",
  ".",
  "#",
  "@",
]);

export interface LexResult {
  tokens: Token[];
  diagnostics: Diagnostic[];
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentCont(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9") || ch === "$";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isBasedDigit(ch: string): boolean {
  return (
    (ch >= "0" && ch <= "9") ||
    (ch >= "a" && ch <= "f") ||
    (ch >= "A" && ch <= "F") ||
    ch === "x" ||
    ch === "X" ||
    ch === "z" ||
    ch === "Z" ||
    ch === "?" ||
    ch === "_"
  );
}

function stripLineComment(text: string): string {
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' && (i === 0 || text[i - 1] !== "\\")) {
      inString = !inString;
    } else if (!inString && ch === "/" && text[i + 1] === "/") {
      return text.slice(0, i).trim();
    }
  }
  return text.trim();
}

export function lexVerilog(
  source: string,
  file = "<input>",
  sharedDefines?: Map<string, string>,
  macroDepth = 0,
): LexResult {
  const tokens: Token[] = [];
  const diagnostics: Diagnostic[] = [];
  const defines = sharedDefines ?? new Map<string, string>();
  const condStack: { active: boolean; parentActive: boolean }[] = [];

  let i = 0;
  let line = 1;
  let column = 1;

  const isCurrentlyActive = (): boolean =>
    condStack.length === 0 ? true : condStack[condStack.length - 1].active;

  const makeLoc = (l = line, c = column): SourceLocation => ({
    file,
    line: l,
    column: c,
  });

  const advance = (count = 1): void => {
    for (let k = 0; k < count && i < source.length; k += 1) {
      if (source[i] === "\n") {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
      i += 1;
    }
  };

  const readUntilNewline = (): string => {
    const start = i;
    while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
      advance(1);
    }
    return source.slice(start, i);
  };

  while (i < source.length) {
    const ch = source[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance(1);
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") {
        advance(1);
      }
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      const startLoc = makeLoc();
      advance(2);
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          advance(2);
          closed = true;
          break;
        }
        advance(1);
      }
      if (!closed) {
        diagnostics.push({
          ruleId: "RTL001",
          severity: "error",
          message: "Unterminated block comment '/*'",
          location: startLoc,
          hint: "Close the block comment with '*/'.",
        });
      }
      continue;
    }

    // Compiler directives / macro usage
    if (ch === "`") {
      const dirLoc = makeLoc();
      advance(1);
      const nameStart = i;
      while (i < source.length && isIdentCont(source[i])) {
        advance(1);
      }
      const dirName = source.slice(nameStart, i);

      if (dirName === "timescale" || dirName === "default_nettype" || dirName === "include" || dirName === "undef" || dirName === "resetall" || dirName === "celldefine" || dirName === "endcelldefine") {
        if (dirName === "undef") {
          const rest = readUntilNewline().trim();
          if (isCurrentlyActive() && rest) {
            defines.delete(rest.split(/\s+/)[0]);
          }
        } else {
          readUntilNewline();
        }
        continue;
      }

      if (dirName === "define") {
        const rest = readUntilNewline();
        if (isCurrentlyActive()) {
          const cleaned = stripLineComment(rest);
          const match = /^([A-Za-z_][A-Za-z0-9_$]*)(?:\s+(.*))?$/.exec(cleaned);
          if (match) {
            defines.set(match[1], (match[2] ?? "1").trim());
          }
        }
        continue;
      }

      if (dirName === "ifdef" || dirName === "ifndef") {
        const rest = stripLineComment(readUntilNewline()).trim();
        const macroName = rest.split(/\s+/)[0] ?? "";
        const defined = defines.has(macroName);
        const parentActive = isCurrentlyActive();
        const condTrue = dirName === "ifdef" ? defined : !defined;
        condStack.push({ active: parentActive && condTrue, parentActive });
        continue;
      }

      if (dirName === "else") {
        readUntilNewline();
        if (condStack.length > 0) {
          const top = condStack[condStack.length - 1];
          top.active = top.parentActive && !top.active;
        }
        continue;
      }

      if (dirName === "endif") {
        readUntilNewline();
        if (condStack.length > 0) {
          condStack.pop();
        }
        continue;
      }

      if (!isCurrentlyActive()) {
        continue;
      }

      if (dirName.length > 0 && defines.has(dirName)) {
        if (macroDepth >= 16) {
          diagnostics.push({
            ruleId: "RTL001",
            severity: "error",
            message: `Macro expansion depth exceeded for '\`${dirName}'`,
            location: dirLoc,
          });
        } else {
          const expansion = defines.get(dirName) ?? "";
          const expanded = lexVerilog(expansion, file, defines, macroDepth + 1);
          for (const tok of expanded.tokens) {
            if (tok.type !== "eof") {
              tokens.push({
                type: tok.type,
                value: tok.value,
                location: dirLoc,
              });
            }
          }
          diagnostics.push(...expanded.diagnostics);
        }
      } else {
        tokens.push({
          type: "macro",
          value: "`" + dirName,
          location: dirLoc,
        });
      }
      continue;
    }

    // Skip inactive preprocessor block contents
    if (!isCurrentlyActive()) {
      advance(1);
      continue;
    }

    // String literal
    if (ch === '"') {
      const strLoc = makeLoc();
      const start = i;
      advance(1);
      let closed = false;
      while (i < source.length) {
        if (source[i] === "\\" && i + 1 < source.length) {
          advance(2);
          continue;
        }
        if (source[i] === '"') {
          advance(1);
          closed = true;
          break;
        }
        if (source[i] === "\n") {
          break;
        }
        advance(1);
      }
      if (!closed) {
        diagnostics.push({
          ruleId: "RTL001",
          severity: "error",
          message: "Unterminated string literal",
          location: strLoc,
        });
      }
      tokens.push({
        type: "string",
        value: source.slice(start, i),
        location: strLoc,
      });
      continue;
    }

    // System identifier ($display, $finish, $signed, ...)
    if (ch === "$") {
      const sysLoc = makeLoc();
      const start = i;
      advance(1);
      while (i < source.length && isIdentCont(source[i])) {
        advance(1);
      }
      tokens.push({
        type: "system",
        value: source.slice(start, i),
        location: sysLoc,
      });
      continue;
    }

    // Unsized tick literal ('0, '1, 'x, 'z, 'b..., 'h...)
    if (ch === "'") {
      const numLoc = makeLoc();
      const start = i;
      advance(1);
      if (i < source.length && (source[i] === "s" || source[i] === "S")) {
        advance(1);
      }
      if (
        i < source.length &&
        (source[i] === "b" ||
          source[i] === "B" ||
          source[i] === "o" ||
          source[i] === "O" ||
          source[i] === "d" ||
          source[i] === "D" ||
          source[i] === "h" ||
          source[i] === "H")
      ) {
        advance(1);
        while (i < source.length && isBasedDigit(source[i])) {
          advance(1);
        }
      } else if (
        i < source.length &&
        (source[i] === "0" ||
          source[i] === "1" ||
          source[i] === "x" ||
          source[i] === "X" ||
          source[i] === "z" ||
          source[i] === "Z")
      ) {
        advance(1);
      }
      tokens.push({
        type: "number",
        value: source.slice(start, i),
        location: numLoc,
      });
      continue;
    }

    // Numeric literal (sized or unsized decimal, or real)
    if (isDigit(ch)) {
      const numLoc = makeLoc();
      const start = i;
      while (i < source.length && (isDigit(source[i]) || source[i] === "_")) {
        advance(1);
      }
      // Check for sized literal with 'base
      if (i < source.length && source[i] === "'") {
        advance(1);
        if (i < source.length && (source[i] === "s" || source[i] === "S")) {
          advance(1);
        }
        if (
          i < source.length &&
          (source[i] === "b" ||
            source[i] === "B" ||
            source[i] === "o" ||
            source[i] === "O" ||
            source[i] === "d" ||
            source[i] === "D" ||
            source[i] === "h" ||
            source[i] === "H")
        ) {
          advance(1);
          while (i < source.length && isBasedDigit(source[i])) {
            advance(1);
          }
        }
      } else if (i < source.length && source[i] === "." && isDigit(source[i + 1] ?? "")) {
        advance(1);
        while (i < source.length && (isDigit(source[i]) || source[i] === "_")) {
          advance(1);
        }
      }
      tokens.push({
        type: "number",
        value: source.slice(start, i),
        location: numLoc,
      });
      continue;
    }

    // Identifier or keyword
    if (isIdentStart(ch)) {
      const idLoc = makeLoc();
      const start = i;
      while (i < source.length && isIdentCont(source[i])) {
        advance(1);
      }
      const value = source.slice(start, i);
      tokens.push({
        type: VERILOG_KEYWORDS.has(value) ? "keyword" : "identifier",
        value,
        location: idLoc,
      });
      continue;
    }

    // Multi-char operators
    let matchedMulti = false;
    for (const op of MULTI_CHAR_OPS) {
      if (source.startsWith(op, i)) {
        const opLoc = makeLoc();
        advance(op.length);
        tokens.push({
          type: "operator",
          value: op,
          location: opLoc,
        });
        matchedMulti = true;
        break;
      }
    }
    if (matchedMulti) {
      continue;
    }

    // Single-char operator
    if (SINGLE_CHAR_OPS.has(ch)) {
      const opLoc = makeLoc();
      advance(1);
      tokens.push({
        type: "operator",
        value: ch,
        location: opLoc,
      });
      continue;
    }

    // Punctuation
    if (PUNCT_CHARS.has(ch)) {
      const pLoc = makeLoc();
      advance(1);
      tokens.push({
        type: "punct",
        value: ch,
        location: pLoc,
      });
      continue;
    }

    // Unknown character
    const unkLoc = makeLoc();
    advance(1);
    diagnostics.push({
      ruleId: "RTL001",
      severity: "error",
      message: `Unexpected character '${ch}'`,
      location: unkLoc,
    });
    tokens.push({
      type: "unknown",
      value: ch,
      location: unkLoc,
    });
  }

  tokens.push({
    type: "eof",
    value: "",
    location: makeLoc(),
  });

  return { tokens, diagnostics };
}
