// Human-only local identity resolution. No model-facing approval argument and no
// ordinary tool permission can manufacture this attestation. Images stay local.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function reviewLoginIdentity({ sourceImage, restoredImage, directory, signal },
  { execute = run, platform = process.platform } = {}) {
  if (platform !== "darwin") return { state: "inconclusive" };
  signal?.throwIfAborted();
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) ||
      (process.getuid && info.uid !== process.getuid())) throw new Error("unsafe identity review directory");
  const root = fs.mkdtempSync(path.join(directory, "identity-review-"));
  fs.chmodSync(root, 0o700);
  const reviewID = path.basename(root);
  const source = path.join(root, `${reviewID}-1-original-account.png`);
  const restored = path.join(root, `${reviewID}-2-independently-restored-account.png`);
  try {
    fs.writeFileSync(source, sourceImage, { mode: 0o600, flag: "wx" });
    fs.writeFileSync(restored, restoredImage, { mode: 0o600, flag: "wx" });
    await execute("/usr/bin/open", ["-a", "Preview", source, restored], { signal, timeout: 15000 });
    const script = [
      'on run argv',
      'tell application "System Events"',
      'activate',
      'set prompt to "Review ID: " & item 1 of argv & return & "Compare BOTH private images in Preview whose filenames start with this exact review ID: original and independently restored. Confirm only if both show the same account AND the intended authenticated resource. If identity is hidden or unclear, choose Cannot verify. No account information is sent to the assistant."',
      'set answer to display dialog prompt with title "Verify restored browser account" buttons {"Different account", "Cannot verify", "Same account"} default button "Cannot verify" giving up after 300',
      'if gave up of answer then return "Cannot verify"',
      'return button returned of answer',
      'end tell',
      'end run',
    ].join("\n");
    const { stdout } = await execute("/usr/bin/osascript", ["-e", script, reviewID], { signal, timeout: 310000 });
    signal?.throwIfAborted();
    return { state: stdout.trim() === "Same account" ? "verified"
      : stdout.trim() === "Different account" ? "account-mismatch" : "inconclusive" };
  } finally {
    // Only this invocation's newly created files are removed.
    fs.rmSync(source, { force: true });
    fs.rmSync(restored, { force: true });
    fs.rmdirSync(root);
  }
}
