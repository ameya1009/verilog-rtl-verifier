import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { executeCli } from "../src/cli.ts";

const EXAMPLE_DUT = fileURLToPath(new URL("../examples/full_adder.v", import.meta.url));
const EXAMPLE_TB = fileURLToPath(new URL("../examples/full_adder_tb.v", import.meta.url));
const EXAMPLE_VECTORS = fileURLToPath(new URL("../examples/full_adder_vectors.json", import.meta.url));

describe("Example Verilog Design & Testbench Verification", () => {
  it("lints examples/full_adder.v and examples/full_adder_tb.v cleanly under --strict", () => {
    const res = executeCli(["lint", EXAMPLE_DUT, EXAMPLE_TB, "--strict", "--json"]);
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout) as {
      passed: boolean;
      errorCount: number;
      warningCount: number;
      modules: string[];
    };
    assert.equal(report.passed, true);
    assert.equal(report.errorCount, 0);
    assert.equal(report.warningCount, 0);
    assert.deepEqual(report.modules, ["full_adder_2stage", "full_adder_2stage_tb"]);
  });

  it("checks examples/full_adder.v against examples/full_adder_vectors.json cleanly", () => {
    const res = executeCli([
      "check",
      EXAMPLE_DUT,
      "--tb",
      EXAMPLE_VECTORS,
      "--strict",
      "--json",
    ]);
    assert.equal(res.exitCode, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout) as {
      passed: boolean;
      errorCount: number;
      warningCount: number;
      simulation?: { passed: boolean; passedVectors: number; totalVectors: number };
    };
    assert.equal(report.passed, true);
    assert.equal(report.errorCount, 0);
    assert.equal(report.warningCount, 0);
    assert.equal(report.simulation?.passed, true);
    assert.equal(report.simulation?.passedVectors, 3);
    assert.equal(report.simulation?.totalVectors, 3);
  });
});
