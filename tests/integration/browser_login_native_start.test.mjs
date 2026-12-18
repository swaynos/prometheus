import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeNativeLogin } from "../../scripts/opencode-browser-native.mjs";
import { taskRoleConfig } from "../../scripts/opencode-browser-routing.mjs";

test("native login cannot select legacy pre-login automation from shared preferences", async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "native-start-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "prometheus-browser.json");
  fs.writeFileSync(file, JSON.stringify({ routing: "legacy", channel: "chromium",
    executionMode: "external-cdp", cdpOptions: { port: 9222 } }), { mode: 0o600 });
  const before = fs.readFileSync(file);
  let started = 0;
  const result = await executeNativeLogin({ action: "start", name: "site", url: "https://chatgpt.com/",
    origins: ["https://chatgpt.com"], nativeSessionID: "forged", nativeCapability: "forged" },
  { sessionID: "trusted-native-session", signal: new AbortController().signal }, {
    configDir: root,
    start: async options => {
      started++;
      assert.equal(options.browser.routing, "managed");
      assert.equal(options.nativeSessionID, "trusted-native-session");
      assert.notEqual(options.nativeCapability, "forged");
      const reference = taskRoleConfig(options.browser, "task");
      assert.equal(reference.channel, "chromium");
      assert.equal(reference.cdpOptions, undefined);
      return { status: "awaiting-user", name: "site" };
    },
  });
  assert.equal(started, 1);
  assert.equal(result.status, "awaiting-user");
  assert.equal(fs.readFileSync(file).equals(before), true, "native role selection must not rewrite preferences");
  assert.doesNotMatch(JSON.stringify(result), /nativeCapability|nativeSessionID|9222/);
});
