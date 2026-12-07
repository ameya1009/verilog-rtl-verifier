import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseVerilog } from "../src/parser.ts";
import { lintModules } from "../src/rules.ts";
import { checkTestbenches } from "../src/tbChecker.ts";

function lintSrc(src: string, strict = false) {
  const parsed = parseVerilog(src, "test.v");
  assert.equal(parsed.diagnostics.filter((d) => d.ruleId === "RTL001").length, 0);
  return lintModules(parsed.modules, { strict });
}

function checkTbSrc(src: string, strict = false) {
  const parsed = parseVerilog(src, "tb_test.v");
  assert.equal(parsed.diagnostics.filter((d) => d.ruleId === "RTL001").length, 0);
  return checkTestbenches(parsed.modules, { strict });
}

describe("Static RTL Rules (RTL002-RTL011)", () => {
  it("RTL002: detects undeclared identifiers and passes when all are declared", () => {
    const bad = `
      module m (input wire a, output wire y);
        assign y = a & missing_sig;
      endmodule
    `;
    const diagsBad = lintSrc(bad);
    assert.ok(diagsBad.some((d) => d.ruleId === "RTL002" && d.message.includes("missing_sig")));

    const good = `
      module m (input wire a, input wire b, output wire y);
        assign y = a & b;
      endmodule
    `;
    assert.equal(lintSrc(good).length, 0);
  });

  it("RTL003: detects multiple drivers and allows non-overlapping slices and single-driver logic", () => {
    const bad = `
      module m (input wire a, input wire b, output wire y);
        assign y = a;
        assign y = b;
      endmodule
    `;
    assert.ok(lintSrc(bad).some((d) => d.ruleId === "RTL003"));

    const goodSlices = `
      module m (input wire [3:0] lo, input wire [3:0] hi, output wire [7:0] bus);
        assign bus[3:0] = lo;
        assign bus[7:4] = hi;
      endmodule
    `;
    assert.equal(lintSrc(goodSlices).filter((d) => d.ruleId === "RTL003").length, 0);
  });

  it("RTL004: rejects procedural assign to wire and continuous assign to reg, allows logic", () => {
    const badWire = `
      module m (input wire a, output wire y);
        always @(*) y = a;
      endmodule
    `;
    assert.ok(lintSrc(badWire).some((d) => d.ruleId === "RTL004"));

    const badReg = `
      module m (input wire a, output reg y);
        assign y = a;
      endmodule
    `;
    assert.ok(lintSrc(badReg).some((d) => d.ruleId === "RTL004"));

    const goodLogic = `
      module m (input logic a, output logic y);
        assign y = a;
      endmodule
    `;
    assert.equal(lintSrc(goodLogic).length, 0);
  });

  it("RTL005: flags blocking in sequential always and non-blocking in combinational always, escalated under strict", () => {
    const badSeq = `
      module m (input wire clk, input wire d, output reg q);
        always @(posedge clk) q = d;
      endmodule
    `;
    const warnDiags = lintSrc(badSeq, false);
    const rtl005Warn = warnDiags.find((d) => d.ruleId === "RTL005");
    assert.ok(rtl005Warn);
    assert.equal(rtl005Warn.severity, "warning");

    const strictDiags = lintSrc(badSeq, true);
    const rtl005Strict = strictDiags.find((d) => d.ruleId === "RTL005");
    assert.ok(rtl005Strict);
    assert.equal(rtl005Strict.severity, "error");

    const badComb = `
      module m (input wire a, output reg y);
        always @(*) y <= a;
      endmodule
    `;
    assert.ok(lintSrc(badComb).some((d) => d.ruleId === "RTL005"));
  });

  it("RTL006: detects inferred latches and passes when unconditional default assignment exists", () => {
    const latchy = `
      module m (input wire sel, input wire a, output reg y);
        always_comb begin
          if (sel) y = a;
        end
      endmodule
    `;
    assert.ok(lintSrc(latchy).some((d) => d.ruleId === "RTL006"));

    const clean = `
      module m (input wire sel, input wire a, output reg y);
        always_comb begin
          y = 1'b0;
          if (sel) y = a;
        end
      endmodule
    `;
    assert.equal(lintSrc(clean).filter((d) => d.ruleId === "RTL006").length, 0);
  });

  it("RTL007: detects incomplete sensitivity list in always @(a) vs clean always @(*)", () => {
    const bad = `
      module m (input wire a, input wire b, output reg y);
        always @(a) y = a & b;
      endmodule
    `;
    assert.ok(lintSrc(bad).some((d) => d.ruleId === "RTL007" && d.message.includes("'b'")));

    const good = `
      module m (input wire a, input wire b, output reg y);
        always @(*) y = a & b;
      endmodule
    `;
    assert.equal(lintSrc(good).filter((d) => d.ruleId === "RTL007").length, 0);
  });

  it("RTL008: flags width mismatches while handling unsized literals and carry-extended arithmetic cleanly", () => {
    const bad = `
      module m (input wire [7:0] a, output wire [3:0] y);
        assign y = a;
      endmodule
    `;
    assert.ok(lintSrc(bad).some((d) => d.ruleId === "RTL008"));

    const goodCarryAndUnsized = `
      module fa (
        input wire clk,
        input wire rst_n,
        input wire [3:0] a,
        input wire [3:0] b,
        input wire cin,
        output reg [3:0] sum,
        output reg cout
      );
        wire [4:0] add_result;
        assign add_result = a + b + cin;
        always @(posedge clk or negedge rst_n) begin
          if (!rst_n) begin
            sum <= 0;
            cout <= 0;
          end else begin
            sum <= add_result[3:0];
            cout <= add_result[4];
          end
        end
      endmodule
    `;
    assert.equal(lintSrc(goodCarryAndUnsized).length, 0);
  });

  it("RTL009: catches unconnected ports while allowing explicit .port() on outputs and inout ports", () => {
    const bad = `
      module sub (input wire a, output wire y, output wire z);
        assign y = a;
        assign z = ~a;
      endmodule
      module top (input wire in_a, output wire out_y);
        sub u1 (.a(in_a), .y(out_y));
      endmodule
    `;
    assert.ok(lintSrc(bad).some((d) => d.ruleId === "RTL009" && d.message.includes("z")));

    const goodOpenAndInout = `
      module sub (input wire a, inout wire io_pin, output wire y, output wire opt_z);
        assign y = a;
        assign opt_z = ~a;
        assign io_pin = a;
      endmodule
      module top (input wire in_a, inout wire top_io, output wire out_y);
        sub u1 (.a(in_a), .io_pin(top_io), .y(out_y), .opt_z());
      endmodule
    `;
    assert.equal(lintSrc(goodOpenAndInout).filter((d) => d.ruleId === "RTL009").length, 0);
  });

  it("RTL010: flags async reset polarity mismatch and passes matching polarity", () => {
    const bad = `
      module m (input wire clk, input wire rst_n, input wire d, output reg q);
        always @(posedge clk or negedge rst_n) begin
          if (rst_n) q <= 1'b0;
          else q <= d;
        end
      endmodule
    `;
    assert.ok(lintSrc(bad).some((d) => d.ruleId === "RTL010"));

    const good = `
      module m (input wire clk, input wire rst_n, input wire d, output reg q);
        always @(posedge clk or negedge rst_n) begin
          if (!rst_n) q <= 1'b0;
          else q <= d;
        end
      endmodule
    `;
    assert.equal(lintSrc(good).filter((d) => d.ruleId === "RTL010").length, 0);
  });

  it("RTL011: detects static combinational feedback loops", () => {
    const bad = `
      module loop_mod (input wire en, output wire a, output wire b);
        assign a = en ? ~b : 1'b0;
        assign b = a;
      endmodule
    `;
    assert.ok(lintSrc(bad).some((d) => d.ruleId === "RTL011"));
  });
});

describe("Static Testbench Checker (TB001-TB005)", () => {
  const dutSrc = `
    module dut (
      input wire clk,
      input wire rst_n,
      input wire [3:0] d,
      output reg [3:0] q
    );
      always @(posedge clk or negedge rst_n) begin
        if (!rst_n) q <= 4'b0000;
        else q <= d;
      end
    endmodule
  `;

  it("TB001: flags testbench with no DUT instantiated", () => {
    const tb = `
      module empty_tb;
        reg clk;
        initial begin
          clk = 0;
          if (clk !== 0) $error("fail");
          $finish;
        end
      endmodule
    `;
    assert.ok(checkTbSrc(tb).some((d) => d.ruleId === "TB001"));
  });

  it("TB002: flags DUT port width mismatch and output connected to reg", () => {
    const tb = `
      ${dutSrc}
      module bad_tb;
        reg clk, rst_n;
        reg [1:0] d;
        reg [3:0] q;
        always #5 clk = ~clk;
        dut u0 (.clk(clk), .rst_n(rst_n), .d(d), .q(q));
        initial begin
          clk = 0;
          rst_n = 0;
          #10 rst_n = 1;
          d = 2'b01;
          @(posedge clk);
          if (q !== 4'b0001) $error("mismatch");
          $finish;
        end
      endmodule
    `;
    const diags = checkTbSrc(tb);
    const tb002 = diags.filter((d) => d.ruleId === "TB002");
    assert.ok(tb002.some((d) => d.message.includes("width mismatch")));
    assert.ok(tb002.some((d) => d.message.includes("cannot drive testbench reg")));
  });

  it("TB003, TB004, TB005: flags missing $finish, missing clock/reset stimulus, and non-self-checking TB", () => {
    const tb = `
      ${dutSrc}
      module weak_tb;
        reg clk, rst_n;
        reg [3:0] d;
        wire [3:0] q;
        dut u0 (.clk(clk), .rst_n(rst_n), .d(d), .q(q));
        initial begin
          clk = 0;
          rst_n = 0;
          d = 4'b0011;
          $display("q=%h", q);
        end
      endmodule
    `;
    const diags = checkTbSrc(tb);
    assert.ok(diags.some((d) => d.ruleId === "TB003"));
    assert.ok(diags.some((d) => d.ruleId === "TB004" && d.message.includes("clock")));
    assert.ok(diags.some((d) => d.ruleId === "TB004" && d.message.includes("reset")));
    assert.ok(diags.some((d) => d.ruleId === "TB005"));
  });

  it("passes clean self-checking testbench with zero TB diagnostics", () => {
    const cleanTb = `
      ${dutSrc}
      module good_tb;
        reg clk, rst_n;
        reg [3:0] d;
        wire [3:0] q;
        always #5 clk = ~clk;
        dut u0 (.clk(clk), .rst_n(rst_n), .d(d), .q(q));
        initial begin
          clk = 0;
          rst_n = 0;
          d = 4'b0000;
          #12 rst_n = 1;
          d = 4'b1010;
          @(posedge clk);
          #1;
          if (q !== 4'b1010) $error("Expected 1010");
          $finish;
        end
      endmodule
    `;
    const diags = checkTbSrc(cleanTb);
    assert.equal(diags.length, 0);
  });
});
