import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { executeCli } from "../src/cli.ts";
import { RtlSimulator } from "../src/evaluator.ts";
import { parseVerilog } from "../src/parser.ts";
import { runVectorSuite } from "../src/testbench.ts";
import type { VectorTestSuite } from "../src/types.ts";

const FULL_ADDER_V = `
  module full_adder_2stage (
    input  wire       clk,
    input  wire       rst_n,
    input  wire [3:0] A,
    input  wire [3:0] B,
    input  wire       Cin,
    output reg  [3:0] Sum,
    output reg        Cout
  );
    reg [3:0] A_reg, B_reg;
    reg       Cin_reg;
    wire [4:0] add_result;

    always @(posedge clk or negedge rst_n) begin
      if (!rst_n) begin
        A_reg   <= 4'b0000;
        B_reg   <= 4'b0000;
        Cin_reg <= 1'b0;
      end else begin
        A_reg   <= A;
        B_reg   <= B;
        Cin_reg <= Cin;
      end
    end

    assign add_result = A_reg + B_reg + Cin_reg;

    always @(posedge clk or negedge rst_n) begin
      if (!rst_n) begin
        Sum  <= 4'b0000;
        Cout <= 1'b0;
      end else begin
        Sum  <= add_result[3:0];
        Cout <= add_result[4];
      end
    end
  endmodule
`;

const HIER_ALU_V = `
  module op_decode (
    input  logic [2:0] op_i,
    output logic       is_add,
    output logic       is_sub,
    output logic       is_and,
    output logic       is_xor
  );
    always_comb begin
      is_add = (op_i == 3'd0);
      is_sub = (op_i == 3'd1);
      is_and = (op_i == 3'd2);
      is_xor = (op_i == 3'd3);
    end
  endmodule

  module alu_core #(
    parameter WIDTH = 8
  ) (
    input  logic [WIDTH-1:0] a_i,
    input  logic [WIDTH-1:0] b_i,
    input  logic [2:0]       op_i,
    output logic [WIDTH-1:0] res_o,
    output logic             carry_o,
    output logic             zero_o
  );
    logic is_add, is_sub, is_and, is_xor;
    logic [WIDTH:0] ext_sum;

    op_decode u_dec (
      .op_i(op_i),
      .is_add(is_add),
      .is_sub(is_sub),
      .is_and(is_and),
      .is_xor(is_xor)
    );

    always_comb begin
      ext_sum = {(WIDTH+1){1'b0}};
      res_o   = {WIDTH{1'b0}};
      carry_o = 1'b0;
      if (is_add) begin
        ext_sum = a_i + b_i;
        res_o   = ext_sum[WIDTH-1:0];
        carry_o = ext_sum[WIDTH];
      end else if (is_sub) begin
        ext_sum = a_i - b_i;
        res_o   = ext_sum[WIDTH-1:0];
        carry_o = ext_sum[WIDTH];
      end else if (is_and) begin
        res_o = a_i & b_i;
      end else if (is_xor) begin
        res_o = a_i ^ b_i;
      end
      zero_o = (res_o == {WIDTH{1'b0}});
    end
  endmodule

  module alu_pipe_top #(
    parameter WIDTH = 8
  ) (
    input  logic             clk,
    input  logic             rst_n,
    input  logic [WIDTH-1:0] a_i,
    input  logic [WIDTH-1:0] b_i,
    input  logic [2:0]       op_i,
    output logic [WIDTH-1:0] res_o,
    output logic             carry_o,
    output logic             zero_o
  );
    logic [WIDTH-1:0] comb_res;
    logic comb_carry, comb_zero;

    alu_core #(.WIDTH(WIDTH)) u_alu (
      .a_i(a_i),
      .b_i(b_i),
      .op_i(op_i),
      .res_o(comb_res),
      .carry_o(comb_carry),
      .zero_o(comb_zero)
    );

    always_ff @(posedge clk or negedge rst_n) begin
      if (!rst_n) begin
        res_o   <= {WIDTH{1'b0}};
        carry_o <= 1'b0;
        zero_o  <= 1'b1;
      end else begin
        res_o   <= comb_res;
        carry_o <= comb_carry;
        zero_o  <= comb_zero;
      end
    end
  endmodule
`;

describe("Cycle-Accurate RTL Simulator & Vector Testbench Runner", () => {
  it("simulates clocked 4-bit full adder with exact 2-cycle latency and detects mismatches", () => {
    const parsed = parseVerilog(FULL_ADDER_V, "full_adder_2stage.v");
    assert.equal(parsed.diagnostics.length, 0);

    const passingSuite: VectorTestSuite = {
      topModule: "full_adder_2stage",
      clock: "clk",
      reset: { signal: "rst_n", activeLow: true, cycles: 1 },
      vectors: [
        { description: "2 + 3 + 0 = 5", inputs: { A: 2, B: 3, Cin: 0 }, cycles: 2, expect: { Sum: 5, Cout: 0 } },
        { description: "15 + 15 + 1 = 31", inputs: { A: 15, B: 15, Cin: 1 }, cycles: 2, expect: { Sum: 15, Cout: 1 } },
        { description: "7 + 1 + 0 = 8", inputs: { A: 7, B: 1, Cin: 0 }, cycles: 2, expect: { Sum: 8, Cout: 0 } },
      ],
    };

    const passRes = runVectorSuite(parsed.modules, passingSuite);
    assert.equal(passRes.passed, true);
    assert.equal(passRes.passedVectors, 3);
    assert.equal(passRes.failedVectors, 0);

    const failingSuite: VectorTestSuite = {
      topModule: "full_adder_2stage",
      clock: "clk",
      reset: { signal: "rst_n", activeLow: true, cycles: 1 },
      vectors: [
        { description: "Intentional wrong expectation", inputs: { A: 2, B: 3, Cin: 0 }, cycles: 2, expect: { Sum: 9, Cout: 1 } },
      ],
    };

    const failRes = runVectorSuite(parsed.modules, failingSuite);
    assert.equal(failRes.passed, false);
    assert.equal(failRes.failedVectors, 1);
    assert.equal(failRes.results[0].mismatches.length, 2);
    assert.equal(failRes.results[0].mismatches[0].expectedHex, "4'h9");
    assert.equal(failRes.results[0].mismatches[0].actualHex, "4'h5");
  });

  it("simulates hierarchical parameterized ALU with WIDTH=8 and WIDTH=4 override", () => {
    const parsed = parseVerilog(HIER_ALU_V, "hier_alu.v");
    assert.equal(parsed.diagnostics.length, 0);

    const suite8: VectorTestSuite = {
      topModule: "alu_pipe_top",
      clock: "clk",
      reset: { signal: "rst_n", activeLow: true, cycles: 1 },
      vectors: [
        { description: "ADD 200+100 overflow", inputs: { a_i: 200, b_i: 100, op_i: 0 }, cycles: 1, expect: { res_o: 44, carry_o: 1, zero_o: 0 } },
        { description: "AND FF&AA", inputs: { a_i: "8'hFF", b_i: "8'hAA", op_i: 2 }, cycles: 1, expect: { res_o: "8'hAA", carry_o: 0, zero_o: 0 } },
        { description: "XOR equal -> zero", inputs: { a_i: "8'h55", b_i: "8'h55", op_i: 3 }, cycles: 1, expect: { res_o: 0, zero_o: 1 } },
      ],
    };
    const res8 = runVectorSuite(parsed.modules, suite8);
    assert.equal(res8.passed, true);
    assert.equal(res8.passedVectors, 3);

    const suite4: VectorTestSuite = {
      topModule: "alu_pipe_top",
      clock: "clk",
      reset: { signal: "rst_n", activeLow: true, cycles: 1 },
      parameters: { WIDTH: 4 },
      vectors: [
        { description: "4-bit ADD 12+5=1 carry 1", inputs: { a_i: 12, b_i: 5, op_i: 0 }, cycles: 1, expect: { res_o: 1, carry_o: 1 } },
      ],
    };
    const res4 = runVectorSuite(parsed.modules, suite4);
    assert.equal(res4.passed, true);
  });

  it("tracks 4-state X on uninitialized registers before reset and clears X on reset", () => {
    const parsed = parseVerilog(FULL_ADDER_V, "fa.v");
    const sim = new RtlSimulator(parsed.modules, "full_adder_2stage");
    const beforeReset = sim.getSignal("Sum");
    assert.ok(beforeReset);
    assert.equal(beforeReset.xMask, 0xfn);

    sim.setInput("rst_n", 0n);
    sim.triggerEdges(new Map([["rst_n", "negedge"]]));
    const afterReset = sim.getSignal("Sum");
    assert.ok(afterReset);
    assert.equal(afterReset.xMask, 0n);
    assert.equal(afterReset.value, 0n);
  });

  it("terminates combinational oscillation at delta-cycle cap and emits RTL011", () => {
    const osc = `
      module osc (output wire a);
        assign a = ~a;
      endmodule
    `;
    const parsed = parseVerilog(osc, "osc.v");
    const sim = new RtlSimulator(parsed.modules, "osc");
    assert.equal(sim.isHalted(), true);
    assert.ok(sim.getDiagnostics().some((d) => d.ruleId === "RTL011"));
  });

  it("returns deterministic CLI exit codes for lint, sim, check, --strict, and --json", () => {
    const dir = mkdtempSync(join(tmpdir(), "rtl-verify-test-"));
    try {
      const faPath = join(dir, "fa.v");
      const warnPath = join(dir, "warn.v");
      const vecPath = join(dir, "vectors.json");

      writeFileSync(faPath, FULL_ADDER_V, "utf8");
      writeFileSync(
        warnPath,
        `module w (input wire clk, input wire d, output reg q); always @(posedge clk) q = d; endmodule`,
        "utf8",
      );
      writeFileSync(
        vecPath,
        JSON.stringify({
          topModule: "full_adder_2stage",
          clock: "clk",
          reset: { signal: "rst_n", activeLow: true, cycles: 1 },
          vectors: [{ inputs: { A: 2, B: 3, Cin: 0 }, cycles: 2, expect: { Sum: 5, Cout: 0 } }],
        }),
        "utf8",
      );

      // Clean check -> exit 0
      const okCheck = executeCli(["check", faPath, "--tb", vecPath, "--json"]);
      assert.equal(okCheck.exitCode, 0);
      const parsedJson = JSON.parse(okCheck.stdout) as { passed: boolean; errorCount: number };
      assert.equal(parsedJson.passed, true);
      assert.equal(parsedJson.errorCount, 0);

      // Warning without --strict -> exit 0; with --strict -> exit 1
      const warnNormal = executeCli(["lint", warnPath]);
      assert.equal(warnNormal.exitCode, 0);
      const warnStrict = executeCli(["lint", warnPath, "--strict"]);
      assert.equal(warnStrict.exitCode, 1);

      // Real subprocess invocation of src/cli.ts
      const cliEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const proc = spawnSync(process.execPath, [cliEntry, "sim", faPath, "--tb", vecPath], {
        encoding: "utf8",
      });
      assert.equal(proc.status, 0);
      assert.ok(proc.stdout.includes("1/1 vectors passed"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
