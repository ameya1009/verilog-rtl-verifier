# verilog-rtl-verifier

A zero-dependency Node.js/TypeScript static Verilog/RTL error identifier, `.v` testbench checker, and cycle-accurate behavioral simulator (`rtl-verify`). Built purely with Node.js v26+ native TypeScript type-stripping (`node:test`, `node:assert/strict`) without invoking `iverilog`, `verilator`, `yosys`, or `python`.

## Features

- **Verilog-2001 / SystemVerilog-Subset Lexer & Parser (`src/lexer.ts`, `src/parser.ts`):**
  - Preserves exact file, line, and 1-based column locations.
  - Strips `//` and `/* ... */` comments, handles `` `timescale ``, `` `define `` constant macros, `` `ifdef ``/`` `ifndef ``/`` `else ``/`` `endif ``, and detects unterminated comments (`RTL001`).
  - Parses ANSI and non-ANSI port lists, portless testbench modules (`module tb_name;`), `parameter` / `localparam`, `wire` / `reg` / `logic` / `integer`, comma-separated declarations, replications (`{WIDTH{1'b0}}`, `{(WIDTH+1){1'b0}}`), `always` / `always_ff` / `always_comb` / `always_latch`, `initial`, `#delay`, `@(...)`, `repeat(N)`, `for`, `case`/`casex`/`casez`, `===`/`!==`, system tasks (`$display`, `$error`, `$finish`, `$stop`, `$dumpfile`, `$dumpvars`, `$fsdbDumpfile`, `$fsdbDumpvars`), SV `property ... endproperty` / `assert property(...)`, and module instantiations including explicit open `.port()` ports.
- **Static RTL Error & Lint Rules (`src/rules.ts`):**
  - `RTL001` (`error`): Syntax / structural errors and unbalanced blocks.
  - `RTL002` (`error`): Undeclared identifiers.
  - `RTL003` (`error`): Multiple drivers on the same signal (respecting non-overlapping slices).
  - `RTL004` (`error`): Procedural assignment to `wire` or continuous `assign` to `reg` (allows `logic` in single-driver contexts).
  - `RTL005` (`warning` / `error` under `--strict`): Blocking `=` in sequential blocks or non-blocking `<=` in combinational blocks.
  - `RTL006` (`warning`): Potential inferred latch in combinational `always` blocks without default assignment or full branch coverage.
  - `RTL007` (`warning`): Incomplete sensitivity list in explicit `always @(a or b)`.
  - `RTL008` (`warning`): Bit-width mismatch across assignments and port connections (adapts unsized literals and carry-extended arithmetic cleanly).
  - `RTL009` (`warning`): Unconnected/missing module ports or unused/undriven signals (allows explicit `.port()` on outputs and `inout` ports).
  - `RTL010` (`warning`): Asynchronous reset polarity mismatch (`negedge rst_n` paired with `if (rst_n)`).
  - `RTL011` (`error`): Combinational oscillation / zero-delay feedback loop.
- **Static `.v` Testbench Verifier (`src/tbChecker.ts`):**
  - `TB001` (`error`): Testbench instantiates no DUT module.
  - `TB002` (`error`): DUT port-map, direction, or bit-width mismatch.
  - `TB003` (`warning`): Missing `$finish` or `$stop`.
  - `TB004` (`warning`): Missing clock toggle or reset stimulus for clocked/reset DUT.
  - `TB005` (`warning`): Non-self-checking testbench lacking `if`, `===`, `$error`, or `assert` checks.
- **4-State Cycle-Accurate Simulator & Vector Runner (`src/evaluator.ts`, `src/testbench.ts`):**
  - `bigint` bit-accurate evaluation with 4-state `X` tracking for uninitialized registers.
  - Two-phase NBA (`<=`) deferred update semantics, hierarchical module instantiation, parameter overrides, and a 256-iteration delta-cycle cap emitting `RTL011` on combinational loops.
  - Declarative JSON vector testbench runner (`--tb <vectors.json>`).

## Repository Structure

```text
verilog-rtl-verifier/
├── .gitattributes
├── .gitignore
├── package.json
├── tsconfig.json
├── README.md
├── examples/
│   ├── full_adder.v
│   ├── full_adder_tb.v
│   └── full_adder_vectors.json
├── src/
│   ├── types.ts        # Shared AST, diagnostic, and simulation interfaces
│   ├── lexer.ts        # Verilog/SV tokenizer with macro & location tracking
│   ├── parser.ts       # Recursive-descent AST parser with RTL001 recovery
│   ├── rules.ts        # Static RTL rules RTL001-RTL011
│   ├── tbChecker.ts    # Static .v testbench checker TB001-TB005
│   ├── evaluator.ts    # 4-state bigint cycle-accurate simulator
│   ├── testbench.ts    # Declarative JSON vector runner
│   └── cli.ts          # CLI entrypoint (lint, sim, check)
└── tests/
    ├── examples.test.ts
    ├── lexerParser.test.ts
    ├── rules.test.ts
    └── simulator.test.ts
```

## Usage

Requires Node.js `>= 24.0.0` (verified on Node.js `v26.14.0`).

```powershell
# Run bundled example strict lint and vector simulation gate
npm run lint
npm run verify:examples

# Lint RTL and .v testbenches
node src/cli.ts lint path/to/design.v path/to/design_tb.v
node src/cli.ts lint path/to/design.v --strict --json

# Run declarative JSON vector simulation
node src/cli.ts sim path/to/design.v --tb path/to/vectors.json --top my_top

# Combined static lint + vector simulation gate
node src/cli.ts check path/to/design.v --tb path/to/vectors.json --strict

# Run automated test suite
npm test
```

## Exit Codes

- `0`: Clean or warnings-only (without `--strict`).
- `1`: Any `error` diagnostic, any warning when `--strict` is set, invalid CLI usage/missing files, or simulation/vector failure.

## License

MIT
