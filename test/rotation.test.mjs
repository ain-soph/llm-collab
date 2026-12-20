import assert from "node:assert/strict";
import test from "node:test";
import { collaborationLoad, DEFAULT_ROTATION_CONTINUES, DEFAULT_ROTATION_TOKENS, rotationAdvice, rotationThresholds, withRotationAdvice } from "../src/rotation.mjs";

test("thresholds default to 3M tokens and 3 continues; env overrides; 0 disables; junk keeps the default", () => {
  assert.deepEqual(rotationThresholds({}), { tokens: DEFAULT_ROTATION_TOKENS, continues: DEFAULT_ROTATION_CONTINUES });
  assert.deepEqual(rotationThresholds({}), { tokens: 3000000, continues: 3 });
  assert.deepEqual(rotationThresholds({ BRIDGE_ROTATION_TOKENS: "500000", BRIDGE_ROTATION_CONTINUES: "0" }), { tokens: 500000, continues: 0 });
  assert.deepEqual(rotationThresholds({ BRIDGE_ROTATION_TOKENS: "-1", BRIDGE_ROTATION_CONTINUES: "two" }), { tokens: 3000000, continues: 3 });
});

test("load sums recorded tokens across providers and counts continues from runSequence", () => {
  assert.deepEqual(collaborationLoad({ usage: { codex: { tokens: 10 }, claude: { tokens: 5 }, antigravity: {} }, runSequence: 4 }), { tokens: 15, continues: 3 });
  assert.deepEqual(collaborationLoad({ usage: {}, runSequence: 1 }), { tokens: null, continues: 0 });
  assert.deepEqual(collaborationLoad({ ok: true }), { tokens: null, continues: null });
  assert.deepEqual(collaborationLoad(null), { tokens: null, continues: null });
});

test("advice appears at either threshold, names both reasons, and is off at 0", () => {
  const thresholds = { tokens: 3000000, continues: 3 };
  assert.equal(rotationAdvice({ usage: { codex: { tokens: 2999999 } }, runSequence: 3 }, thresholds), null);
  const tokens = rotationAdvice({ usage: { codex: { tokens: 12630565 } }, runSequence: 2 }, thresholds);
  assert.equal(tokens.message, "rotate: start a new collaboration from the latest checkpoint instead of continuing (cumulative 12,630,565 tokens >= 3,000,000).");
  const both = rotationAdvice({ usage: { codex: { tokens: 17411936 } }, runSequence: 4 }, thresholds);
  assert.match(both.message, /\(cumulative 17,411,936 tokens >= 3,000,000; 3 continues >= 3\)\.$/);
  assert.equal(rotationAdvice({ usage: { codex: { tokens: 17411936 } }, runSequence: 9 }, { tokens: 0, continues: 0 }), null);
  assert.equal(rotationAdvice({ runSequence: 4 }, { tokens: 3000000, continues: 0 }), null);
});

test("advice is added as a field and a leading warning line; errors pass unchanged", () => {
  const advice = rotationAdvice({ runSequence: 5 }, { tokens: 3000000, continues: 3 });
  const result = withRotationAdvice({ structuredContent: { id: "x" }, content: [{ type: "text", text: "Status" }] }, advice);
  assert.equal(result.structuredContent.rotationAdvice, advice);
  assert.deepEqual(result.content.map(item => item.text), [`WARNING ${advice.message}`, "Status"]);
  const error = { isError: true, content: [{ type: "text", text: "not found" }] };
  assert.equal(withRotationAdvice(error, advice), error);
  const quiet = { structuredContent: { id: "x" }, content: [] };
  assert.equal(withRotationAdvice(quiet, null), quiet);
});
