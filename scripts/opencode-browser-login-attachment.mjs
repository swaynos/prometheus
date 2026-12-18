// Native post-login connection. Never enables debugging or accepts Chrome's
// permission dialog. Only the process/profile created by the login worker is
// eligible. No browser discovery, personal-profile adoption, or endpoint logging.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
async function disconnectClient(browser) {
  let timer;
  try {
    await Promise.race([browser.close(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("debugging disconnection is unresolved")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

export function loginSettingsScript(pid, { probe = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid browser PID");
  // Raw Apple Events address the exact PID. JXA Application(pid) is NOT a PID
  // API; resolving Chrome by application name can select a personal instance.
  return `ObjC.import("Foundation");
    const D = $.NSAppleEventDescriptor;
    const code = s => [...s].reduce((n, c) => n * 256 + c.charCodeAt(0), 0);
    const type = s => D.descriptorWithTypeCode(code(s));
    const target = D.descriptorWithProcessIdentifier(${pid});
    function send(id, parameters) {
      const event = D.appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID(code("core"), code(id), target, -1, 0);
      for (const [key, value] of Object.entries(parameters)) event.setParamDescriptorForKeyword(value, code(key));
      const error = Ref();
      const reply = event.sendEventWithOptionsTimeoutError(3, 5, error);
      const status = Number(reply.paramDescriptorForKeyword(code("errn")).int32Value || 0);
      if (status) throw Error("owned Chrome event failed (" + status + ")");
      return reply.paramDescriptorForKeyword(code("----"));
    }
    function object(want, form, selected, container) {
      const record = D.recordDescriptor;
      for (const [key, value] of Object.entries({want:type(want), form:type(form), seld:selected, from:container})) record.setDescriptorForKeyword(value, code(key));
      return record.coerceToDescriptorType(code("obj "));
    }
    const count = send("cnte", {"----":D.nullDescriptor, kocl:type("cwin")}).int32Value;
    ${probe ? "JSON.stringify({windows:count});" : `
    if (count !== 1) throw Error("dedicated window is ambiguous");
    const window = object("cwin", "indx", D.descriptorWithInt32(1), D.nullDescriptor);
    const properties = D.recordDescriptor;
    properties.setDescriptorForKeyword(D.descriptorWithString("chrome://inspect/#remote-debugging"), code("URL "));
    send("crel", {kocl:type("CrTb"), insh:window, prdt:properties});
    const tabs = send("cnte", {"----":window, kocl:type("CrTb")}).int32Value;
    const active = object("prop", "prop", D.descriptorWithTypeCode(code("acTI")), window);
    send("setd", {"----":active, data:D.descriptorWithInt32(tabs)});
    JSON.stringify({opened:true});`}
  `;
}

export async function assertLoginProcess({ pid, profileDir, executable }, { execute = run } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !path.isAbsolute(profileDir) || !path.isAbsolute(executable)) {
    throw new Error("invalid dedicated browser identity");
  }
  const { stdout: command } = await execute("/bin/ps", ["-p", String(pid), "-o", "args="], { timeout: 5000 });
  // Chrome's main process retains these exact launch arguments. Reject helpers
  // and PID reuse. The private directory is generated without whitespace.
  if (!command.trim().startsWith(`${executable} `) ||
      !command.split(/\s+/).includes(`--user-data-dir=${profileDir}`) || /--type=/.test(command)) {
    throw new Error("dedicated browser identity changed");
  }
}

export async function openLoginDebugSettings(identity, dependencies = {}) {
  await (dependencies.assertProcess || assertLoginProcess)(identity);
  if ((dependencies.platform ?? process.platform) !== "darwin") {
    throw new Error("native login settings handoff is not qualified on this platform");
  }
  const script = loginSettingsScript(identity.pid);
  const { stdout } = await (dependencies.execute || run)("/usr/bin/osascript",
    ["-l", "JavaScript", "-e", script], { timeout: 10000, maxBuffer: 1024 });
  if (JSON.parse(stdout).opened !== true) throw new Error("debugging settings handoff is unconfirmed");
  await (dependencies.assertProcess || assertLoginProcess)(identity);
}

export function readLoginTarget(profileDir) {
  const file = path.join(profileDir, "DevToolsActivePort");
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 1024 ||
      (process.getuid && info.uid !== process.getuid())) throw new Error("unsafe dedicated debugging endpoint");
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes("\n") || !text.trim().split("\n")[1]) return null;
  const [rawPort, endpoint] = text.trim().split("\n");
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535 ||
      !/^\/devtools\/browser(?:\/[a-zA-Z0-9-]+)?$/.test(endpoint)) {
    throw new Error("invalid dedicated debugging endpoint");
  }
  return { port, endpoint };
}

export function readLoginEndpoint(profileDir) {
  return readLoginTarget(profileDir)?.port ?? null;
}

export async function waitForLoginEndpoint(identity, { signal, assertProcess = assertLoginProcess } = {}) {
  signal?.throwIfAborted();
  await assertProcess(identity);
  // Watch only the dedicated profile's endpoint file, after human handback.
  // No page polling and no deadline on the human's Chrome permission decision.
  return new Promise((resolve, reject) => {
    let watcher;
    const finish = (error, value) => {
      watcher?.close();
      signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(new Error("debugging handoff interrupted; inspect before retrying"));
    const inspect = () => {
      try {
        const port = readLoginEndpoint(identity.profileDir);
        if (port) finish(null, port);
      } catch (error) { finish(error); }
    };
    watcher = fs.watch(identity.profileDir, (_event, file) => {
      if (!file || String(file) === "DevToolsActivePort") inspect();
    });
    watcher.on("error", () => finish(new Error("dedicated endpoint observation failed")));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else inspect(); // Register before reading: creation cannot race observation.
  });
}

export async function attachLoginBrowser(identity, {
  chromium, signal, onPhase = () => {}, assertProcess = assertLoginProcess,
  openSettings = openLoginDebugSettings, waitEndpoint = waitForLoginEndpoint, execute = run, readTarget = readLoginTarget,
} = {}) {
  signal?.throwIfAborted();
  await assertProcess(identity);
  onPhase("opening-debug-settings");
  await openSettings(identity);
  onPhase("awaiting-debug-enable");
  const port = await waitEndpoint(identity, { signal, assertProcess });
  await assertProcess(identity);
  const target = readTarget(identity.profileDir);
  if (!target || target.port !== port) throw new Error("dedicated debugging target changed");
  // The endpoint file is not sufficient: prove the owned main PID is listening.
  const { stdout } = await execute("/usr/sbin/lsof",
    ["-n", "-P", "-a", "-p", String(identity.pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"],
    { timeout: 5000, maxBuffer: 4096 });
  if (!stdout.split("\n").includes(`p${identity.pid}`)) throw new Error("debugging listener ownership is unconfirmed");
  onPhase("awaiting-debug-approval");
  // A single request; timeout:0 deliberately does not time out human approval.
  // Chrome itself decides acceptance. Never reconnect automatically on rejection.
  let browser;
  let cancelConnection;
  const aborted = new Promise((_, reject) => { cancelConnection = reject; });
  const abort = () => {
    void browser?.close().catch(() => {});
    cancelConnection(new Error("native debugging connection interrupted"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const pending = chromium.connectOverCDP(`ws://127.0.0.1:${port}${target.endpoint}`,
      { noDefaults: true, timeout: 0 });
    // A late approval after interruption must only disconnect, never read state.
    void pending.then(client => { if (signal?.aborted) return client.close(); }).catch(() => {});
    if (signal?.aborted) abort();
    browser = await Promise.race([pending, aborted]);
    signal?.throwIfAborted();
    await assertProcess(identity);
    if (browser.contexts().length !== 1) throw new Error("dedicated browser context is ambiguous");
    onPhase("attached");
    return {
      context: browser.contexts()[0],
      // For connectOverCDP, Browser.close disconnects the client. It does not
      // issue Browser.close to the externally owned Chrome process.
      async disconnect() {
        await disconnectClient(browser);
        await assertProcess(identity);
      },
    };
  } catch {
    if (browser) await disconnectClient(browser).catch(() => {});
    throw new Error("native Chrome attachment did not complete; inspect before retrying");
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
