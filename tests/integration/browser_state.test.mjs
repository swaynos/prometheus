// Deterministic, browser-free unit tests for the secure browser state store.
// Runs under `node --test`; needs no Chromium download.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertValidName,
  normaliseOrigins,
  saveState,
  loadStateForOrigin,
  statMetadata,
  readHealthContext,
  listStates,
  removeState,
  readRecord,
  sessionsDir,
  BrowserStateError,
} from "../../scripts/opencode-browser-state.mjs";

function tmpConfig() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cw-state-"));
}

const sampleState = {
  cookies: [{ name: "sid", value: "SECRET-COOKIE-VALUE", domain: "example.com", path: "/" }],
  origins: [
    {
      origin: "https://example.com",
      localStorage: [{ name: "token", value: "SECRET-LS-VALUE" }],
    },
  ],
};

test("assertValidName rejects path traversal and separators", () => {
  for (const bad of ["..", ".", "a/b", "../x", "/abs", "a\\b", "", "a b"]) {
    assert.throws(() => assertValidName(bad), BrowserStateError, `should reject ${JSON.stringify(bad)}`);
  }
  for (const ok of ["web-session", "site.example", "a_b-1", "A1"]) {
    assert.equal(assertValidName(ok), ok);
  }
});

test("normaliseOrigins requires https and dedupes to bare origin", () => {
  assert.deepEqual(normaliseOrigins(["https://example.com/path", "https://example.com"]), [
    "https://example.com",
  ]);
  assert.throws(() => normaliseOrigins([]), BrowserStateError);
  assert.throws(() => normaliseOrigins(["http://example.com"]), BrowserStateError);
  assert.throws(() => normaliseOrigins(["not a url"]), BrowserStateError);
});

test("saveState writes a mode-0600 record and readRecord round-trips", () => {
  const configDir = tmpConfig();
  const file = saveState({
    configDir,
    name: "web-session",
    origins: ["https://example.com"],
    storageState: sampleState,
    verification: { selector: "#account-menu" },
  });
  assert.ok(fs.existsSync(file));
  if (process.platform !== "win32") {
    const mode = fs.statSync(file).st_mode ?? fs.statSync(file).mode;
    assert.equal(mode & 0o777, 0o600, "record must be owner read/write only");
  }
  const rec = readRecord(configDir, "web-session");
  assert.equal(rec.schemaVersion, 1);
  assert.deepEqual(rec.origins, ["https://example.com"]);
  assert.equal(rec.storageState.cookies[0].value, "SECRET-COOKIE-VALUE");
  assert.deepEqual(rec.verification, { selector: "#account-menu" });
});

test("authentication replacement changes generation and stale writers cannot publish", () => {
  const configDir = tmpConfig();
  const input = { configDir, name: "generation", origins: ["https://example.com"], storageState: sampleState };
  saveState({ ...input, expectedGeneration: null });
  const first = readRecord(configDir, input.name).generation;
  assert.match(first, /^[a-f0-9-]{36}$/);
  assert.equal(loadStateForOrigin({ configDir, name: input.name, origin: input.origins[0] }).generation, first);
  assert.equal(statMetadata(configDir, input.name).generation, first);
  saveState({ ...input, expectedGeneration: first });
  const second = readRecord(configDir, input.name).generation;
  assert.notEqual(second, first);
  assert.throws(() => saveState({ ...input, expectedGeneration: first }), /generation changed/);
  assert.equal(readRecord(configDir, input.name).generation, second);
  assert.equal(fs.existsSync(path.join(sessionsDir(configDir), `${input.name}.json.lock`)), false);
});

test("legacy generation is stable without rewriting authentication and rejects concurrent writers", () => {
  const configDir = tmpConfig();
  const input = { configDir, name: "legacy", origins: ["https://example.com"], storageState: sampleState };
  const file = saveState(input);
  const old = JSON.parse(fs.readFileSync(file, "utf8"));
  delete old.generation;
  fs.writeFileSync(file, JSON.stringify(old));
  const bytes = fs.readFileSync(file);
  const first = readRecord(configDir, input.name).generation;
  assert.match(first, /^legacy-[a-f0-9]{64}$/);
  assert.equal(readRecord(configDir, input.name).generation, first);
  assert.deepEqual(fs.readFileSync(file), bytes);
  fs.writeFileSync(`${file}.lock`, "", { mode: 0o600 });
  assert.throws(() => saveState(input), /being updated/);
  assert.deepEqual(fs.readFileSync(file), bytes);
  fs.unlinkSync(`${file}.lock`);
});

test("loadStateForOrigin releases state only for an approved origin", () => {
  const configDir = tmpConfig();
  saveState({
    configDir,
    name: "acct",
    origins: ["https://example.com"],
    storageState: sampleState,
    verification: { selector: "#account-menu" },
  });

  const ok = loadStateForOrigin({ configDir, name: "acct", origin: "https://example.com/somewhere" });
  assert.ok(ok, "approved origin should release state");
  assert.equal(ok.storageState.cookies[0].value, "SECRET-COOKIE-VALUE");
  assert.deepEqual(ok.verification, { selector: "#account-menu" });

  const wrong = loadStateForOrigin({ configDir, name: "acct", origin: "https://evil.example" });
  assert.equal(wrong, null, "unapproved origin must not release state");

  const missing = loadStateForOrigin({ configDir, name: "nope", origin: "https://example.com" });
  assert.equal(missing, null);
});

test("state records retain only cookies and storage for approved origins", () => {
  const configDir = tmpConfig();
  saveState({
    configDir,
    name: "acct",
    origins: ["https://example.com"],
    storageState: {
      cookies: [
        { name: "approved", value: "A", domain: ".example.com", path: "/" },
        { name: "identity-provider", value: "B", domain: "login.example.net", path: "/" },
      ],
      origins: [
        { origin: "https://example.com", localStorage: [{ name: "token", value: "A" }] },
        { origin: "https://login.example.net", localStorage: [{ name: "token", value: "B" }] },
      ],
    },
    sessionStorage: {
      "https://example.com": { token: "A" },
      "https://login.example.net": { token: "B" },
    },
  });

  const loaded = loadStateForOrigin({ configDir, name: "acct", origin: "https://example.com" });
  assert.deepEqual(loaded.storageState.cookies.map((cookie) => cookie.name), ["approved"]);
  assert.deepEqual(loaded.storageState.origins.map((entry) => entry.origin), ["https://example.com"]);
  assert.deepEqual(Object.keys(loaded.sessionStorage), ["https://example.com"]);
});

test("metadata surfaces never contain secret values", () => {
  const configDir = tmpConfig();
  saveState({ configDir, name: "acct", origins: ["https://example.com"], storageState: sampleState });

  const meta = statMetadata(configDir, "acct");
  const metaText = JSON.stringify(meta);
  assert.doesNotMatch(metaText, /SECRET-/, "status metadata must not leak state values");
  assert.deepEqual(meta.origins, ["https://example.com"]);
  assert.ok(meta.capturedAt);

  const listText = JSON.stringify(listStates(configDir));
  assert.doesNotMatch(listText, /SECRET-/, "listing must not leak state values");
});

test("removeState affects only the named record", () => {
  const configDir = tmpConfig();
  saveState({ configDir, name: "a", origins: ["https://a.example"], storageState: sampleState });
  saveState({ configDir, name: "b", origins: ["https://b.example"], storageState: sampleState });

  assert.equal(removeState(configDir, "a"), true);
  assert.equal(removeState(configDir, "a"), false, "second remove is a no-op");
  assert.equal(statMetadata(configDir, "a"), null);
  assert.ok(statMetadata(configDir, "b"), "unrelated record survives");
});

test("a symlinked sessions directory is rejected", () => {
  if (process.platform === "win32") return; // symlink perms differ on Windows CI
  const configDir = tmpConfig();
  const realTarget = fs.mkdtempSync(path.join(os.tmpdir(), "cw-real-"));
  fs.symlinkSync(realTarget, sessionsDir(configDir));
  assert.throws(
    () => saveState({ configDir, name: "x", origins: ["https://x.example"], storageState: sampleState }),
    BrowserStateError,
  );
  assert.throws(() => listStates(configDir), BrowserStateError);
});

test("saveState, loadStateForOrigin, and readHealthContext round-trip health context without leaking secrets", () => {
  const configDir = tmpConfig();
  saveState({
    configDir,
    name: "acct-health",
    origins: ["https://example.com"],
    storageState: sampleState,
    verification: { method: "user-confirmed" },
    health: {
      checkUrl: "https://example.com/dashboard?token=SHOULD-STRIP",
      loginUrl: "https://example.com/login#frag",
      sameUrlComparison: false,
      signals: {
        healthySelectors: ["#account-menu"],
        unhealthySelectors: ['input[type="password"]'],
        unhealthyUrlPaths: ["/login"],
        externalAuthOrigins: [],
      },
      before: { approvedOrigin: true, url: "https://example.com/login", hasAuthForm: true },
      after: { approvedOrigin: true, url: "https://example.com/dashboard", hasAuthForm: false },
    },
  });

  const meta = statMetadata(configDir, "acct-health");
  assert.equal(meta.hasHealthContext, true);
  assert.equal(meta.checkUrl, "https://example.com/dashboard");
  assert.doesNotMatch(JSON.stringify(meta), /SECRET-|SHOULD-STRIP/);

  const loaded = loadStateForOrigin({ configDir, name: "acct-health", origin: "https://example.com" });
  assert.equal(loaded.health.checkUrl, "https://example.com/dashboard");
  assert.equal(loaded.health.loginUrl, "https://example.com/login");
  assert.deepEqual(loaded.health.signals.healthySelectors, ["#account-menu"]);

  const healthInfo = readHealthContext(configDir, "acct-health");
  assert.equal(healthInfo.health.checkUrl, "https://example.com/dashboard");
  assert.doesNotMatch(JSON.stringify(healthInfo), /SECRET-COOKIE-VALUE|SECRET-LS-VALUE|SHOULD-STRIP/);

  // Legacy records without health still load with health: null
  saveState({ configDir, name: "legacy", origins: ["https://example.com"], storageState: sampleState });
  assert.equal(statMetadata(configDir, "legacy").hasHealthContext, false);
  assert.equal(statMetadata(configDir, "legacy").checkUrl, null);
  assert.equal(loadStateForOrigin({ configDir, name: "legacy", origin: "https://example.com" }).health, null);
});
