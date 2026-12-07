import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lexVerilog } from "../src/lexer.ts";
import { parseVerilog } from "../src/parser.ts";

describe("Verilog Lexer and Parser", () => {
  it("strips comments, preserves 1-based locations, and expands simple `define macros", () => {
    const src = [
      "`timescale 1ns/1ps",
      "`define DATA_W 8",
      "// Line comment ignored",
      "/* Block",
      "   comment ignored */",
      "module sample (input wire [`DATA_W-1:0] din, output reg [3:0] Sum);",
      "  localparam ZERO = 4'b0000;",
      "endmodule",
    ].join("\n");

    const lex = lexVerilog(src, "sample.v");
    assert.equal(lex.diagnostics.length, 0);

    const modTok = lex.tokens.find((t) => t.value === "module");
    assert.ok(modTok, "Expected module token");
    assert.equal(modTok.location.line, 6);
    assert.equal(modTok.location.column, 1);

    const parsed = parseVerilog(src, "sample.v");
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(parsed.modules.length, 1);
    const mod = parsed.modules[0];
    assert.equal(mod.name, "sample");
    assert.equal(mod.ports.length, 2);
    assert.equal(mod.ports[0].name, "din");
    assert.equal(mod.ports[0].direction, "input");
    assert.equal(mod.ports[0].kind, "wire");
    assert.equal(mod.ports[1].name, "Sum");
    assert.equal(mod.ports[1].direction, "output");
    assert.equal(mod.ports[1].kind, "reg");
    assert.equal(mod.parameters.length, 1);
    assert.equal(mod.parameters[0].isLocal, true);
  });

  it("parses portless testbench, comma declarations, replications, delays, system tasks, and SV assertions", () => {
    const src = `
      \`timescale 1ns/1ps
      module tb_core;
        localparam WIDTH = 8;
        integer i;
        reg clk, rst_n;
        logic [WIDTH-1:0] a, b;
        wire [WIDTH:0] sum_w;
        wire open_out;

        adder #(.WIDTH(WIDTH)) dut (
          .clk(clk),
          .rst_n(rst_n),
          .a(a),
          .b(b),
          .sum(sum_w),
          .unused_o()
        );

        property p_stable;
          @(posedge clk) disable iff (!rst_n) a == a;
        endproperty
        assert property (p_stable);

        always #5 clk = ~clk;

        initial begin
          $dumpfile("wave.vcd");
          $dumpvars(0, tb_core);
          $fsdbDumpfile("wave.fsdb");
          $fsdbDumpvars(0, tb_core);
          clk = 1'b0;
          rst_n = 1'b0;
          a = {WIDTH{1'b0}};
          b = {(WIDTH+1){1'b0}}[WIDTH-1:0];
          #15 rst_n = 1'b1;
          repeat (2) @(posedge clk);
          if (sum_w !== 9'd0) begin
            $display("Mismatch");
            $error("Failed");
          end
          $finish;
        end
      endmodule
    `;

    const parsed = parseVerilog(src, "tb_core.v");
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(parsed.modules.length, 1);
    const tb = parsed.modules[0];
    assert.equal(tb.name, "tb_core");
    assert.equal(tb.ports.length, 0);
    assert.equal(tb.parameters.length, 1);
    assert.equal(tb.signals.length, 7);
    assert.equal(tb.instances.length, 1);
    assert.equal(tb.instances[0].connections[5].portName, "unused_o");
    assert.equal(tb.instances[0].connections[5].isExplicitOpen, true);
    assert.equal(tb.properties.length, 1);
    assert.equal(tb.properties[0].name, "p_stable");
    assert.equal(tb.assertions.length, 1);
    assert.equal(tb.alwaysBlocks.length, 1);
    assert.equal(tb.initialBlocks.length, 1);
  });

  it("emits RTL001 syntax errors on missing endmodule, unbalanced begin/end, and missing semicolon", () => {
    const broken = `
      module bad_mod (input wire a, output reg y);
        always @(*) begin
          y = a
        // missing end and missing endmodule
    `;
    const parsed = parseVerilog(broken, "bad.v");
    const rtl001 = parsed.diagnostics.filter((d) => d.ruleId === "RTL001");
    assert.ok(rtl001.length >= 2, `Expected multiple RTL001 diagnostics, got ${rtl001.length}`);
    assert.ok(
      rtl001.some((d) => d.message.includes("Missing 'endmodule'")),
      "Expected missing endmodule error",
    );
    assert.ok(
      rtl001.some((d) => d.message.includes("missing 'end'")),
      "Expected unbalanced begin/end error",
    );
  });

  it("emits RTL001 on unterminated block comments and unbalanced case/endcase", () => {
    const broken = `
      /* unterminated
      module x; endmodule
    `;
    const res1 = parseVerilog(broken, "unterm.v");
    assert.ok(res1.diagnostics.some((d) => d.ruleId === "RTL001" && d.message.includes("Unterminated")));

    const brokenCase = `
      module c (input wire [1:0] s, output reg y);
        always @(*) begin
          case (s)
            2'b00: y = 1'b1;
        end
      endmodule
    `;
    const res2 = parseVerilog(brokenCase, "case_bad.v");
    assert.ok(res2.diagnostics.some((d) => d.ruleId === "RTL001" && d.message.includes("endcase")));
  });
});
