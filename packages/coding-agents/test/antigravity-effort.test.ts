import assert from "node:assert/strict";
import test from "node:test";
import { antigravityEffortFor } from "../src/index.ts";

// `agy models` lists one model per level, and `agy` refuses `--effort` for such a model:
// `invalid model selection (--model "Neon" --effort "high"): --effort is not supported for model "Neon"`.
test("an antigravity model whose id carries its level takes no --effort", () => {
  for (const model of ["gemini-4-neon-high", "gemini-4-neon-XHigh", "gemini-4-carbon-low", "claude-opus-5-5-medium", "custom-max"]) {
    assert.equal(antigravityEffortFor(model, "high"), undefined, model);
  }
});

test("any other antigravity model keeps the effort asked for", () => {
  assert.equal(antigravityEffortFor(undefined, "high"), "high");
  assert.equal(antigravityEffortFor("my-custom-model", "xhigh"), "xhigh");
  assert.equal(antigravityEffortFor("gemini-pro-orchestrator-neon", "low"), "low");
  assert.equal(antigravityEffortFor("gemini-4-neon-high", undefined), undefined);
  assert.equal(antigravityEffortFor("my-custom-model", undefined), undefined);
});
