// Offline detached-worker regression: simulate only the ordinary human process.
// Reference and capture phases still run real Chromium/installed Chrome.
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports, createRequire } from "node:module";
import { installProtectedFixture } from "./protected_login_fixture.mjs";
import "./browser_protected_login_preload.mjs";
const { chromium } = createRequire(process.env.PROMETHEUS_TEST_BROWSER_SERVER || import.meta.url)("playwright");

const spawn = childProcess.spawn;
childProcess.spawn = (executable, args, options) => {
  if (!args.some(arg => arg.startsWith("--user-data-dir=")) ||
      args.some(arg => arg.startsWith("--remote-debugging"))) return spawn(executable, args, options);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], options);
  const directory = args.find(arg => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
  child.once("spawn", () => fs.writeFileSync(process.env.PROMETHEUS_TEST_HUMAN_PROCESS,
    JSON.stringify({ pid: child.pid, directory, args }), { mode: 0o600 }));
  return child;
};
syncBuiltinESMExports();
const persistent = chromium.launchPersistentContext.bind(chromium);
chromium.launchPersistentContext = async (directory, options) => {
  if (process.env.PROMETHEUS_TEST_CAPTURE_CRASH === "1") process.kill(process.pid, "SIGKILL");
  const context = await persistent(directory, options);
  await installProtectedFixture(context);
  return context;
};
