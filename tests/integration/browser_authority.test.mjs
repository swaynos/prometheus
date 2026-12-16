import test from "node:test";
import assert from "node:assert/strict";
import { FallbackAuthority, FALLBACK_PERMISSION } from "../../scripts/opencode-browser-authority.mjs";

const scope = { sessionID: "session-a", record: "chat", generation: "a", origin: "https://chat.example", proxySession: null, proxyGeneration: null };
const context = { sessionID: "session-a", agent: "build", messageID: "message-a", id: "call-a" };

test("native authority requires real context, uses scoped resources and does not save broad approvals", async () => {
  let calls = 0;
  const authority = new FallbackAuthority({ assert: async input => {
    calls++;
    assert.equal(input.action, FALLBACK_PERMISSION);
    assert.equal(input.sessionID, scope.sessionID);
    assert.deepEqual(input.save, []);
    assert.deepEqual(JSON.parse(input.resources[0]), ["session-a", "chat", "a", "https://chat.example", null, null]);
  } });
  await assert.rejects(authority.authorize(scope, { ...context, sessionID: "forged" }), /native session/);
  assert.equal(calls, 0);
  const [a, b] = await Promise.all([authority.authorize(scope, context), authority.authorize(scope, context)]);
  assert.deepEqual(a, scope);
  assert.deepEqual(b, scope);
  assert.equal(calls, 1);
  assert.deepEqual(authority.current(scope, context), scope);
  assert.equal(authority.current({ ...scope, generation: "b" }, context), null);
  authority.releaseSession(context.sessionID);
  assert.equal(authority.current(scope, context), null);
});

test("permission errors propagate and identical rejected scopes do not prompt repeatedly", async () => {
  let calls = 0;
  const nativeError = new Error("native rejection");
  const authority = new FallbackAuthority({ assert: async () => { calls++; throw nativeError; } });
  await assert.rejects(authority.authorize(scope, context), error => error === nativeError);
  await assert.rejects(authority.authorize(scope, context), /was denied/);
  assert.equal(calls, 1);
  assert.equal(authority.current(scope, context), null);
});

test("ending ownership while permission is pending cannot admit a stale grant", async () => {
  let resolve;
  const authority = new FallbackAuthority({ assert: () => new Promise(done => { resolve = done; }) });
  const pending = authority.authorize(scope, context);
  await Promise.resolve();
  authority.releaseSession(context.sessionID);
  resolve();
  await assert.rejects(pending, /ownership ended/);
  assert.equal(authority.current(scope, context), null);
});

test("observing a new authentication generation retires old grants without revoking sibling-origin scopes", async () => {
  let calls = 0;
  const authority = new FallbackAuthority({ assert: async () => { calls++; } });
  await authority.authorize(scope, context);
  authority.observeScope({ ...scope, origin: "https://sibling.example" }, context);
  assert.deepEqual(authority.current(scope, context), scope);
  authority.observeScope({ ...scope, generation: "replacement" }, context);
  assert.equal(authority.current(scope, context), null);
  await authority.authorize(scope, context);
  assert.equal(calls, 2, "restoring an older record does not revive its former authorization");
});
