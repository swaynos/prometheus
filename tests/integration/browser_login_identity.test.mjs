import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewLoginIdentity } from "../../scripts/opencode-browser-login-identity.mjs";

for (const [answer, state] of [["Same account", "verified"], ["Different account", "account-mismatch"],
  ["Cannot verify", "inconclusive"], ["unexpected output", "inconclusive"]]) {
  test(`local identity review accepts only the explicit human reply: ${answer}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "identity-test-"));
    fs.chmodSync(root, 0o700);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let reviewID, calls = 0;
    const result = await reviewLoginIdentity({ directory: root,
      sourceImage: Buffer.from("private-source"), restoredImage: Buffer.from("private-restored") }, {
      platform: "darwin",
      execute: async (command, args, options) => {
        calls++;
        if (command === "/usr/bin/open") {
          assert.deepEqual(args.slice(0, 2), ["-a", "Preview"]);
          const [source, restored] = args.slice(2);
          const directory = path.dirname(source);
          reviewID = path.basename(directory);
          assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
          for (const file of [source, restored]) {
            assert.equal(fs.statSync(file).mode & 0o777, 0o600);
            assert.ok(path.basename(file).startsWith(reviewID));
          }
          assert.equal(fs.readFileSync(source, "utf8"), "private-source");
          assert.equal(fs.readFileSync(restored, "utf8"), "private-restored");
          return { stdout: "" };
        }
        assert.equal(command, "/usr/bin/osascript");
        assert.equal(args[2], reviewID);
        assert.match(args[1], /default button "Cannot verify"/);
        assert.match(args[1], /giving up after 300/);
        assert.equal(options.timeout, 310000);
        return { stdout: answer };
      },
    });
    assert.deepEqual(result, { state });
    assert.equal(calls, 2);
    assert.deepEqual(fs.readdirSync(root), []);
  });
}

test("local review cancellation never returns verification and cleans private evidence", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "identity-test-"));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const controller = new AbortController();
  await assert.rejects(reviewLoginIdentity({ directory: root, sourceImage: Buffer.from("source"),
    restoredImage: Buffer.from("restored"), signal: controller.signal }, {
    platform: "darwin",
    execute: async command => {
      if (command === "/usr/bin/osascript") controller.abort();
      return { stdout: "Same account" };
    },
  }));
  assert.deepEqual(fs.readdirSync(root), []);
});
