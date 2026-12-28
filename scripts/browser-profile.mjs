#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse, modify, applyEdits } from 'jsonc-parser';
import { browserConfigFromEnv, validateBrowserConfig } from './opencode-browser-runtime.mjs';
import { hasActiveSessionOwners } from './opencode-browser-sessions.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['state', 'health', 'components', 'routing', 'scope', 'authority', 'native', 'worker', 'runtime', 'service', 'login', 'login-profile', 'login-recovery', 'login-attachment', 'login-live', 'login-candidate', 'login-verification', 'login-identity', 'login-diagnostics', 'humanize', 'sessions', 'proxy-list', '2captcha', 'captcha-types', 'captcha-page', 'challenge', 'budget'].map(x => `opencode-browser-${x}.mjs`).concat('opencode-playwright-mcp.mjs', 'browser-profiles.mjs', 'browser-sessions.mjs', 'browser-budget.mjs');
const inventory = [...files, 'rules/resource-selection.md', 'docs/RESOURCE-SELECTION.md', 'docs/BROWSER-ROUTING.md', 'docs/BROWSER-OPERATIONS.md', 'docs/BROWSER-2CAPTCHA.md', 'docs/BROWSER-SHOPPING-WORKFLOW.md', '.env.example', 'proxies.txt.example', 'package.json', 'package-lock.json'];
const historical = new Set([...inventory, 'docs/BROWSER-MIGRATION.md']);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const legacy = 'cuddly-winner-browser';
const managed = 'prometheus-browser';
function stat(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
function regular(file) {
  const info = stat(file);
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1) throw new Error(`Not a single-link regular file: ${file}`);
  return true;
}
function safeRoot(root) {
  for (let here = root; ; here = path.dirname(here)) {
    const info = stat(here);
    if (info && !info.isDirectory()) throw new Error(`Not a real directory: ${here}`);
    if (path.dirname(here) === here) break;
  }
}
function privateDirectory(directory) {
  safeRoot(directory);
  if (stat(directory) && (stat(directory).mode & 0o077)) throw new Error(`Private directory must have mode 0700: ${directory}`);
}
const object = value => value && typeof value === 'object' && !Array.isArray(value);
function configValue(text) {
  const errors = [];
  const value = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !object(value)) throw new Error('Invalid OpenCode configuration');
  if (value.mcp !== undefined && (!object(value.mcp) || !object(value.mcp.servers))) throw new Error('Expected V2 mcp.servers configuration');
  if (value.commands !== undefined && !object(value.commands)) throw new Error('Expected commands object');
  if (value.instructions !== undefined && (!Array.isArray(value.instructions) || value.instructions.some(x => typeof x !== 'string'))) throw new Error('Expected instructions array');
  if (value.plugins !== undefined && !Array.isArray(value.plugins)) throw new Error('Expected plugins array');
  return value;
}
function configAt(root) {
  const candidates = ['opencode.json', 'opencode.jsonc'].map(x => path.join(root, x)).filter(regular);
  if (candidates.length > 1) throw new Error('Both opencode.json and opencode.jsonc exist; resolve ambiguity first.');
  const file = candidates[0] || path.join(root, 'opencode.json');
  const text = regular(file) ? fs.readFileSync(file, 'utf8') : '{ "$schema": "https://opencode.ai/config.json" }\n';
  return { file, text, value: configValue(text) };
}
function set(text, keys, value) {
  return applyEdits(text, modify(text, keys, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
}
function snapshot(file) {
  return regular(file) ? { data: fs.readFileSync(file).toString('base64'), mode: fs.statSync(file).mode & 0o777 } : null;
}
function atomic(file, data, mode = 0o600) {
  safeRoot(path.dirname(file));
  regular(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temp, data, { mode, flag: 'wx' }); fs.renameSync(temp, file); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

const get = (value, keys) => keys.reduce((v, key) => v?.[key], value);
const encoded = value => value === undefined ? { absent: true } : { value };
const decoded = entry => entry.absent ? undefined : entry.value;
const matches = (file, digest) => regular(file) && hash(fs.readFileSync(file)) === digest;

function readReceipt(file, root) {
  if (!regular(file)) return undefined;
  let receipt;
  try { receipt = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Invalid private migration receipt; inspect manually'); }
  return validateReceipt(receipt, root);
}
function validateReceipt(receipt, root, depth = 0) {
  if (!receipt || depth > 1) throw new Error('Invalid nested migration receipt');
  if (receipt.version !== 2 || receipt.root !== root) throw new Error('Unsupported receipt or configuration root; reconcile manually');
  if (path.dirname(receipt.backup) !== path.join(root, 'prometheus-browser-backups') || !/^[a-f0-9-]{36}$/.test(path.basename(receipt.backup))) throw new Error('Unsafe backup path');
  safeRoot(receipt.backup);
  if (!Array.isArray(receipt.files) || receipt.files.length < 10 || receipt.files.length > inventory.length || new Set(receipt.files.map(x => x.name)).size !== receipt.files.length || receipt.files.some(x => !historical.has(x.name) || !/^[a-f0-9]{64}$/.test(x.after))) throw new Error('Invalid runtime inventory');
  if (!['opencode.json', 'opencode.jsonc'].some(name => receipt.config.file === path.join(root, name))) throw new Error('Unsafe configuration path');
  if (!Array.isArray(receipt.config.changes) || receipt.config.changes.some(x => {
    const keys = x.keys;
    return !Array.isArray(keys) || !x.before || !x.after || !(
      isDeepStrictEqual(keys, ['mcp', 'servers', managed]) || isDeepStrictEqual(keys, ['mcp', 'servers', legacy]) ||
      isDeepStrictEqual(keys, ['commands', 'browser']) ||
      keys.length === 2 && keys[0] === 'plugins' && Number.isSafeInteger(keys[1]) && keys[1] >= 0 ||
      /^(permissions|policies)\/\d+\/(action|resource)$/.test(keys.join('/')) ||
      /^agents\/[^/]+\/(permissions|policies)\/\d+\/(action|resource)$/.test(keys.join('/')));
  })) throw new Error('Unsafe configuration change in receipt');
  if (receipt.config.retiredRule && receipt.config.retiredRule !== path.join(root, 'rules/resource-selection.md')) throw new Error('Unsafe retired instruction path');
  if (receipt.settings && (receipt.settings.file !== path.join(root, 'prometheus-browser.json') ||
      !(receipt.settings.after === null || /^[a-f0-9]{64}$/.test(receipt.settings.after)) || !receipt.settings.originalRouting ||
      !(receipt.settings.before === null || typeof receipt.settings.before?.data === 'string'))) throw new Error('Unsafe routing settings receipt');
  if (receipt.previous) validateReceipt(receipt.previous, root, depth + 1);
  return receipt;
}

function drift(receipt, config, runtime) {
  const changed = receipt.files.filter(x => {
    safeRoot(path.dirname(path.join(runtime, x.name)));
    return !matches(path.join(runtime, x.name), x.after);
  }).map(x => path.join(runtime, x.name));
  if (receipt.config.file !== config.file || receipt.config.changes.some(x => !isDeepStrictEqual(get(config.value, x.keys), decoded(x.after))) ||
      !config.value.instructions?.includes(path.join(runtime, 'rules/resource-selection.md')) ||
      receipt.config.retiredRule && config.value.instructions.includes(receipt.config.retiredRule)) changed.push(config.file);
  if (receipt.settings) {
    try {
      if (!regular(receipt.settings.file) || JSON.parse(fs.readFileSync(receipt.settings.file, 'utf8')).routing !== 'managed') changed.push(receipt.settings.file);
    } catch { changed.push(receipt.settings.file); }
  }
  return changed;
}

function browserCommand(runtime) {
  return { description: 'Use the managed browser in this separate native conversation.', agent: 'build', subagent: false,
    template: `This is a human-invoked browser request, separate from Prometheus goal execution. Use a separate native conversation, not an enrolled goal session. Read ${JSON.stringify(path.join(runtime, 'rules/resource-selection.md'))} and its managed browser reference before browser actions. Follow their workflow precedence, private login handoff, and evidence requirements. Do not start or resume a goal.\n\nRequest: $ARGUMENTS` };
}

function configuration(config, root, runtime, sourceRoot, previous) {
  let text = config.text;
  const changes = [];
  function edit(keys, value) {
    const before = get(config.value, keys);
    const original = previous?.config.changes.find(x => isDeepStrictEqual(x.keys, keys));
    if (!isDeepStrictEqual(before, value)) text = set(text, keys, value);
    if (original || !isDeepStrictEqual(before, value)) changes.push({ keys, before: original?.before ?? encoded(before), after: encoded(value) });
  }
  const old = config.value.mcp?.servers?.[legacy];
  const entry = structuredClone(previous ? config.value.mcp.servers[managed] : { ...(old || {}), type: 'local',
    command: [old?.command?.[0] || process.execPath, path.join(runtime, 'opencode-playwright-mcp.mjs')],
    environment: Object.fromEntries(Object.entries(old?.environment || {}).map(([key, value]) => [key.replace(/^CUDDLY_WINNER_/, 'PROMETHEUS_'), value])), codemode: old ? old.codemode ?? true : false });
  if (!previous) {
    for (const [key, value] of Object.entries(old?.environment || {})) {
      const renamed = key.replace(/^CUDDLY_WINNER_/, 'PROMETHEUS_');
      if (key !== renamed && old.environment[renamed] !== undefined && old.environment[renamed] !== value) throw new Error('Conflicting legacy and Prometheus environment settings; reconcile manually');
    }
    entry.environment.PROMETHEUS_CONFIG_DIR = root;
    delete entry.enabled;
    if (old?.enabled === false) entry.disabled = true;
  }
  entry.environment ??= {};
  entry.environment.PROMETHEUS_BROWSER_MANAGED = '1';
  edit(['mcp', 'servers', managed], entry);
  if (old || previous?.config.changes.some(x => isDeepStrictEqual(x.keys, ['mcp', 'servers', legacy]))) edit(['mcp', 'servers', legacy], undefined);
  edit(['commands', 'browser'], browserCommand(runtime));
  const pluginEntry = { package: runtime, options: {
    configDir: root, nodeExecutable: process.execPath, environment: structuredClone(entry.environment),
  } };
  const priorPlugin = previous?.config.changes.find(item => item.keys[0] === 'plugins');
  const pluginIndex = priorPlugin?.keys[1] ?? (config.value.plugins || []).length;
  if (!priorPlugin && (config.value.plugins || []).some(item => item === runtime || item?.package === runtime)) {
    throw new Error('Unowned native browser plugin registration exists; reconcile it before installing');
  }
  edit(['plugins', pluginIndex], pluginEntry);
  // Only migrate permission/policy patterns, not arbitrary objects with an action field.
  function patterns(value, keys) {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      const next = [...keys, Array.isArray(value) ? Number(key) : key];
      if (['action', 'resource'].includes(key) && typeof child === 'string' && child.includes(legacy)) {
        if (!(child === legacy || child.startsWith(`${legacy}_`) || child.startsWith(`${legacy}:`))) throw new Error('Custom legacy permission pattern requires manual reconciliation');
        edit(next, child.replace(legacy, managed));
      } else patterns(child, next);
    }
  }
  for (const name of ['permissions', 'policies']) {
    patterns(config.value[name], [name]);
    for (const [agent, value] of Object.entries(config.value.agents || {})) patterns(value[name], ['agents', agent, name]);
  }
  // Keep original permission changes across updates, even though they no longer contain the old name.
  for (const item of previous?.config.changes || []) if (!changes.some(x => isDeepStrictEqual(x.keys, item.keys))) changes.push(item);
  const oldRule = path.join(root, 'rules/resource-selection.md');
  const instructions = config.value.instructions || [];
  const retiredRule = previous?.config.retiredRule || (instructions.includes(oldRule) ? oldRule : undefined);
  if (!previous && retiredRule) {
    safeRoot(path.dirname(oldRule));
    const expected = fs.readFileSync(path.join(sourceRoot, 'rules/resource-selection.md'), 'utf8').replaceAll('prometheus', 'cuddly-winner');
    if (!regular(oldRule) || fs.readFileSync(oldRule, 'utf8') !== expected) throw new Error('Custom legacy resource rule requires manual reconciliation');
  }
  const rule = path.join(runtime, 'rules/resource-selection.md');
  text = set(text, ['instructions'], [...new Set([...instructions.filter(x => x !== retiredRule), rule])]);
  return { text, entry, record: { file: config.file, before: previous ? previous.config.before : snapshot(config.file),
    after: previous && hash(config.text) !== previous.config.after ? null : hash(text), changes,
    ...(retiredRule ? { retiredRule } : {}) } };
}

function restoreConfig(receipt, config, runtime) {
  if (drift(receipt, config, runtime).includes(config.file)) throw new Error(`Modified configuration preserved: ${config.file}`);
  if (hash(config.text) === receipt.config.after) {
    const before = receipt.config.before;
    return before ? { data: Buffer.from(before.data, 'base64'), mode: before.mode } : null;
  }
  let text = config.text;
  for (const item of [...receipt.config.changes].reverse()) text = set(text, item.keys, decoded(item.before));
  const rule = path.join(runtime, 'rules/resource-selection.md');
  const instructions = config.value.instructions.filter(x => x !== rule);
  if (receipt.config.retiredRule && !instructions.includes(receipt.config.retiredRule)) instructions.push(receipt.config.retiredRule);
  text = set(text, ['instructions'], instructions);
  return { data: Buffer.from(text), mode: fs.statSync(config.file).mode & 0o777 };
}

function restoreRoutingSettings(receipt) {
  const settings = receipt.settings;
  if (!settings) return undefined;
  if (matches(settings.file, settings.after)) {
    return settings.before ? { data: Buffer.from(settings.before.data, 'base64'), mode: settings.before.mode } : null;
  }
  // Preserve unrelated settings edits. Only undo the field this installer owns.
  const text = fs.readFileSync(settings.file, 'utf8');
  return { data: Buffer.from(set(text, ['routing'], decoded(settings.originalRouting))), mode: 0o600 };
}

function verifyRuntime(stage, config, environment) {
  // A real blank-page launch checks the selected browser and display dependencies without loading accounts.
  for (const [name, version] of Object.entries(JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8')).dependencies)) {
    const manifest = path.join(stage, 'node_modules', name, 'package.json');
    safeRoot(path.dirname(manifest));
    if (!regular(manifest) || JSON.parse(fs.readFileSync(manifest, 'utf8')).version !== version) throw new Error('Installed browser dependencies are missing or changed; inspect and remove/reinstall the owned profile');
  }
  const probe = path.join(stage, '.verify.mjs');
  const { proxy: _omittedProxy, ...probeConfig } = config || {};
  fs.writeFileSync(probe, `import { chromium } from 'playwright';\nimport { enterTaskDisplay } from './opencode-browser-service.mjs';\nimport { createTaskContext } from './opencode-browser-runtime.mjs';\nimport { taskRoleConfig } from './opencode-browser-routing.mjs';\nconst selected = ${JSON.stringify(probeConfig)};\nconst config = selected.routing === 'managed' ? taskRoleConfig(selected, 'task') : selected;\nawait enterTaskDisplay(config);\nconst { browser, context } = await createTaskContext(chromium, config);\ntry { await (await context.newPage()).goto('about:blank'); } finally { await browser.close(); }\n`, { mode: 0o600, flag: 'wx' });
  try { execFileSync(process.execPath, [probe], { env: { ...process.env, ...environment, PROMETHEUS_VIRTUAL_DISPLAY: '' }, stdio: 'pipe', timeout: 30000 }); }
  catch { throw new Error('Browser readiness check failed; install the selected Playwright browser (and xvfb/xauth for Linux virtual-display), then retry. No cutover was published.'); }
  finally { fs.unlinkSync(probe); }
}

function lockAt(file) {
  if (regular(file)) {
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid migration lock; inspect manually');
    try { process.kill(owner.pid, 0); throw new Error('Browser profile is locked by another operation'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
    fs.unlinkSync(file);
  }
  const fd = fs.openSync(file, 'wx', 0o600);
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
  return () => { fs.closeSync(fd); fs.unlinkSync(file); };
}

function recover(pendingFile, receiptFile, root, runtime) {
  const pending = readReceipt(pendingFile, root);
  if (pending.stage !== path.join(root, `.prometheus-browser-stage-${path.basename(pending.backup)}`) || !Array.isArray(pending.writes)) throw new Error('Invalid pending migration');
  safeRoot(pending.stage);
  for (const item of pending.writes) {
    const relative = path.relative(root, item.file);
    if (item.file !== pending.config.file && relative !== 'prometheus-browser.json' && !/^prometheus-sessions\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(relative)) throw new Error('Unsafe pending write path');
    safeRoot(path.dirname(item.file));
    const current = snapshot(item.file);
    const isAfter = item.after === null ? current === null : current && hash(Buffer.from(current.data, 'base64')) === item.after;
    if (!isDeepStrictEqual(current, item.before) && !isAfter) throw new Error(`Interrupted migration conflict preserved: ${item.file}`);
  }
  const savedRuntime = path.join(pending.backup, 'runtime');
  safeRoot(savedRuntime);
  const published = pending.operation !== 'remove' && !stat(pending.stage) && stat(runtime) && (!pending.previous || stat(savedRuntime));
  function unchanged(directory, entries) {
    return entries.every(x => { safeRoot(path.dirname(path.join(directory, x.name))); return matches(path.join(directory, x.name), x.after); });
  }
  if (published && !unchanged(runtime, pending.files)) throw new Error('Interrupted runtime has changed; reconcile manually');
  if (stat(savedRuntime) && (stat(runtime) && !published || !unchanged(savedRuntime, pending.previous.files))) throw new Error('Saved runtime or its destination has changed; reconcile manually');
  // Restore configuration first. Never leave a registration pointing at a removed runtime.
  for (const item of [...pending.writes].reverse()) {
    if (item.after === null ? regular(item.file) : !matches(item.file, item.after)) continue;
    if (item.before) atomic(item.file, Buffer.from(item.before.data, 'base64'), item.before.mode);
    else fs.unlinkSync(item.file);
  }
  if (published) fs.renameSync(runtime, path.join(pending.backup, 'interrupted-runtime'));
  if (stat(savedRuntime)) fs.renameSync(savedRuntime, runtime);
  if (stat(pending.stage)) fs.rmSync(pending.stage, { recursive: true }); // Only this transaction's newly created staging tree.
  const current = readReceipt(receiptFile, root);
  if (current?.backup === pending.backup || pending.operation === 'remove' && !current) {
    if (pending.previous) atomic(receiptFile, JSON.stringify(pending.previous));
    else fs.unlinkSync(receiptFile);
  }
  fs.renameSync(pendingFile, path.join(pending.backup, 'interrupted.json'));
  return { operation: 'rollback', recovered: true, restartRequired: true };
}

export function profile(operation, { root, migrate = false, quiescent = false, discardRuntimeDrift = false, cleanLauncherPreferences = false, prepare, verify = verifyRuntime, sourceRoot = source } = {}) {
  if (!['install', 'status', 'remove', 'rollback', 'restore-previous'].includes(operation)) throw new Error('Expected install, status, remove, rollback, or restore-previous');
  root = path.resolve(root || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode'));
  safeRoot(root);
  const runtime = path.join(root, managed);
  safeRoot(runtime);
  const receiptFile = path.join(root, 'prometheus-browser-migration.json');
  const pendingFile = path.join(root, 'prometheus-browser-pending.json');
  if (operation === 'status') {
    const config = configAt(root);
    const receipt = readReceipt(receiptFile, root);
    return { configured: !!config.value.mcp?.servers?.[managed], legacyConfigured: !!config.value.mcp?.servers?.[legacy],
      drift: receipt ? drift(receipt, config, runtime) : [], receipt: !!receipt, pending: regular(pendingFile),
      updateAvailable: receipt ? inventory.some(name => !matches(path.join(runtime, name), hash(payload(sourceRoot, name)))) ||
        !isDeepStrictEqual(config.value.commands?.browser, browserCommand(runtime)) : false };
  }
  if (!quiescent) throw new Error('Stop browser tasks, login helpers, and affected OpenCode servers first; then pass --quiescent. This is an explicit operator assertion, not automatic process detection.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const unlock = lockAt(path.join(root, '.prometheus-browser-migration.lock'));
  try {
    // Both namespaces must be idle. Coordination records are never migrated or replayed.
    for (const name of ['cuddly-winner-logins', 'prometheus-logins']) {
      const directory = path.join(root, name);
      safeRoot(directory);
      if (stat(directory) && fs.readdirSync(directory).some(entry => {
        if (entry !== 'profiles') return true;
        const profiles = path.join(directory, entry);
        safeRoot(profiles);
        return fs.readdirSync(profiles).length > 0;
      })) throw new Error('Login coordination records exist; inspect and finish/cancel handoffs first');
    }
    if (hasActiveSessionOwners(root)) {
      throw new Error('Active proxy session owners or login helpers exist; close them before migrating or removing');
    }
    if (regular(pendingFile)) {
      if (operation === 'rollback') return recover(pendingFile, receiptFile, root, runtime);
      throw new Error('Interrupted migration exists; inspect status and use rollback --quiescent before retrying');
    }
    const receipt = readReceipt(receiptFile, root);
    const config = configAt(root);
    const changed = receipt ? drift(receipt, config, runtime) : [];
    const ownedRuntimePaths = new Set(receipt?.files.map(item => path.join(runtime, item.name)) || []);
    if (changed.length && !(operation === 'install' && discardRuntimeDrift &&
        changed.every(file => ownedRuntimePaths.has(file)))) {
      throw new Error('Existing installation has managed-file or configuration drift; preserve it and reconcile manually');
    }
    // Explicit replacement accepts only the observed runtime bytes. It never
    // bypasses configuration ownership or changes made during preparation.
    const checkedReceipt = receipt && structuredClone(receipt);
    if (discardRuntimeDrift && changed.length) {
      for (const item of checkedReceipt.files) {
        const file = path.join(runtime, item.name);
        if (changed.includes(file)) {
          if (!regular(file)) throw new Error('Missing owned runtime file; inspect before replacing drift');
          item.after = hash(fs.readFileSync(file));
        }
      }
    }
    privateDirectory(path.join(root, 'prometheus-browser-backups'));
    if (operation === 'restore-previous') {
      if (!receipt) throw new Error('No installed runtime receipt exists');
      const checkpoint = readReceipt(path.join(receipt.backup, 'receipt.json'), root);
      if (!checkpoint?.previous || checkpoint.backup !== receipt.backup ||
          !isDeepStrictEqual(checkpoint.files, receipt.files) || !Array.isArray(checkpoint.writes)) {
        throw new Error('No matching previous managed runtime checkpoint exists');
      }
      if (!checkpoint.previous.settings ||
          !['opencode-browser-routing.mjs', 'opencode-browser-native.mjs'].every(name =>
            checkpoint.previous.files.some(item => item.name === name))) {
        throw new Error('Previous checkpoint predates managed role isolation; automatic downgrade refused');
      }
      const savedRuntime = path.join(receipt.backup, 'runtime');
      safeRoot(savedRuntime);
      for (const item of checkpoint.previous.files) {
        if (!matches(path.join(savedRuntime, item.name), item.after)) throw new Error('Previous runtime checkpoint has changed');
      }
      const recoveryRoot = path.join(root, 'prometheus-login-recovery');
      if (stat(recoveryRoot)) privateDirectory(recoveryRoot);
      let requiredHandoffVersion = 2;
      const handoffVersions = stat(recoveryRoot) ? fs.readdirSync(recoveryRoot).map(attempt => {
        privateDirectory(path.join(recoveryRoot, attempt));
        const journal = path.join(recoveryRoot, attempt, 'attempt.json');
        if (!regular(journal)) return 0;
        const record = JSON.parse(fs.readFileSync(journal, 'utf8'));
        return record.handoffVersion >= 2 ? record.handoffVersion : Object.hasOwn(record, 'candidateHash') ? 2 : 0;
      }) : [];
      const currentHandoffs = handoffVersions.some(version => version >= 2);
      requiredHandoffVersion = Math.max(requiredHandoffVersion, ...handoffVersions);
      const sessionsRoot = path.join(root, 'prometheus-sessions');
      const verifiedSessions = stat(sessionsRoot) && fs.readdirSync(sessionsRoot).filter(name => name.endsWith('.json')).some(name => {
        const file = path.join(sessionsRoot, name);
        return regular(file) && JSON.parse(fs.readFileSync(file, 'utf8')).verification?.method === 'independent-restoration';
      });
      const recoveryReader = path.join(savedRuntime, 'opencode-browser-login-recovery.mjs');
      const readerVersion = regular(recoveryReader) && Number(fs.readFileSync(recoveryReader, 'utf8')
        .match(/export const LOGIN_HANDOFF_VERSION = (\d+);/)?.[1]);
      const liveCompatible = readerVersion >= requiredHandoffVersion;
      if ((currentHandoffs || verifiedSessions) && !liveCompatible) {
        throw new Error('Previous runtime cannot read verified native-login sessions or candidates; state preserved');
      }
      const registryFile = path.join(root, 'prometheus-proxy-sessions', 'registry.json');
      if (regular(registryFile)) {
        const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
        const bound = Object.values(registry.sessions || {}).some(record => Object.hasOwn(record, 'authGenerations'));
        const compatible = fs.readFileSync(path.join(savedRuntime, 'opencode-browser-sessions.mjs'), 'utf8')
          .includes('export const AUTH_GENERATION_BINDINGS_VERSION = 1;');
        if (bound && !compatible) throw new Error('Previous runtime cannot read current authentication-generation bindings; state preserved');
      }
      const previous = structuredClone(checkpoint.previous);
      const configSnapshot = snapshot(config.file);
      let text = config.text;
      for (const item of [...receipt.config.changes].reverse()) {
        if (!previous.config.changes.some(other => isDeepStrictEqual(item.keys, other.keys))) text = set(text, item.keys, decoded(item.before));
      }
      for (const item of previous.config.changes) text = set(text, item.keys, decoded(item.after));
      const writes = [{ file: config.file, before: { data: Buffer.from(text).toString('base64'), mode: configSnapshot.mode }, after: hash(config.text) }];
      if (previous.config.after !== hash(text)) previous.config.after = null;
      const settingsFile = path.join(root, 'prometheus-browser.json');
      const settingsSnapshot = snapshot(settingsFile);
      const settingsText = regular(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : '{}\n';
      const previousSettings = set(settingsText, ['routing'], previous.settings ? 'managed' : decoded(receipt.settings?.originalRouting || { absent: true }));
      if (previousSettings !== settingsText) writes.push({
        file: settingsFile, before: { data: Buffer.from(previousSettings).toString('base64'), mode: settingsSnapshot?.mode ?? 0o600 }, after: hash(settingsText),
      });
      if (previous.settings && previous.settings.after !== hash(previousSettings)) previous.settings.after = null;
      const selected = validateBrowserConfig(JSON.parse(previousSettings));
      const entry = configValue(text).mcp?.servers?.[managed];
      const environment = Object.fromEntries(Object.entries(entry?.environment || {}).map(([key, value]) =>
        [key, value.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || '')]));
      verify(savedRuntime, selected, environment);
      if (drift(receipt, configAt(root), runtime).length ||
          !isDeepStrictEqual(snapshot(config.file), configSnapshot) ||
          !isDeepStrictEqual(snapshot(settingsFile), settingsSnapshot)) {
        throw new Error('Concurrent installation change preserved');
      }
      atomic(pendingFile, JSON.stringify({ ...checkpoint, previous, writes }));
      return { ...recover(pendingFile, receiptFile, root, runtime), operation, restoredPrevious: true };
    }
    if (operation === 'rollback' || operation === 'remove') {
      if (!receipt) throw new Error('No migration receipt exists');
      const restored = restoreConfig(receipt, config, runtime);
      if (restored) {
        const original = configValue(restored.data.toString());
        const launcher = original.mcp?.servers?.[legacy]?.command?.[1];
        if (launcher && !regular(launcher)) {
          if (operation === 'rollback') throw new Error('Original legacy launcher was removed; use restore-previous for managed update recovery');
          restored.data = Buffer.from(set(restored.data.toString(), ['mcp', 'servers', legacy], undefined));
        }
      }
      const restoredSettings = restoreRoutingSettings(receipt);
      const backup = path.join(root, 'prometheus-browser-backups', crypto.randomUUID());
      safeRoot(backup);
      fs.mkdirSync(backup, { mode: 0o700 });
      const pending = { ...receipt, backup, operation: 'remove', stage: path.join(root, `.prometheus-browser-stage-${path.basename(backup)}`), previous: receipt,
        writes: [{ file: config.file, before: snapshot(config.file), after: restored ? hash(restored.data) : null },
          ...(restoredSettings === undefined ? [] : [{
            file: receipt.settings.file, before: snapshot(receipt.settings.file),
            after: restoredSettings ? hash(restoredSettings.data) : null,
          }])] };
      atomic(pendingFile, JSON.stringify(pending));
      try {
        if (restored) atomic(config.file, restored.data, restored.mode);
        else fs.unlinkSync(config.file);
        if (restoredSettings) atomic(receipt.settings.file, restoredSettings.data, restoredSettings.mode);
        else if (restoredSettings === null) fs.unlinkSync(receipt.settings.file);
        fs.renameSync(runtime, path.join(backup, 'runtime'));
        fs.renameSync(receiptFile, path.join(backup, 'retired.json'));
        fs.renameSync(pendingFile, path.join(backup, 'receipt.json'));
      } catch (error) {
        try { recover(pendingFile, receiptFile, root, runtime); }
        catch { throw new Error('Removal interrupted; inspect status and use rollback --quiescent. Private backups retained.'); }
        throw error;
      }
      return { operation, restored: true, restartRequired: true, note: 'Settings, authentication, and private runtime backups retained.' };
    }
    const servers = config.value.mcp?.servers || {};
    if (!receipt && servers[managed]) throw new Error('Unowned prometheus-browser registration already exists');
    const old = servers[legacy];
    if (old && !migrate) throw new Error('Legacy server exists; use --migrate for explicit cutover');
    if (old && (old.type !== 'local' || old.command?.length !== 2 || path.resolve(old.command[1]) !== path.join(root, 'opencode-playwright-mcp.mjs') || old.environment?.CUDDLY_WINNER_CONFIG_DIR !== root)) {
      throw new Error('Unrecognized legacy registration; preserve it and reconcile manually');
    }
    if (!receipt && (config.value.commands?.browser || ['commands/browser.md', 'command/browser.md'].some(name => stat(path.join(root, name))))) throw new Error('Existing /browser command requires manual reconciliation');
    if (!receipt && stat(runtime)) throw new Error('Unowned runtime directory exists');
    privateDirectory(path.join(root, 'prometheus-sessions'));
    for (const optionalPrivateDir of ['prometheus-proxy-sessions', 'prometheus-proxy-secrets']) {
      if (stat(path.join(root, optionalPrivateDir))) privateDirectory(path.join(root, optionalPrivateDir));
    }
    const plans = [];
    const add = (file, data, userData = false) => {
      safeRoot(path.dirname(file));
      const before = snapshot(file);
      if (before && userData && !Buffer.from(before.data, 'base64').equals(Buffer.from(data))) throw new Error(`Destination conflict: ${file}`);
      if (before && Buffer.from(before.data, 'base64').equals(Buffer.from(data))) {
        if (userData && before.mode !== 0o600) throw new Error(`Private file must have mode 0600: ${file}`);
        return;
      }
      plans.push({ file, data: Buffer.from(data), before, userData });
    };
    if (migrate && !receipt) {
      const settings = path.join(root, 'cuddly-winner-browser.json');
      if (regular(settings)) add(path.join(root, 'prometheus-browser.json'), fs.readFileSync(settings), true);
      const sessions = path.join(root, 'cuddly-winner-sessions');
      safeRoot(sessions);
      if (fs.existsSync(sessions)) for (const name of fs.readdirSync(sessions)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name)) throw new Error('Unexpected session storage entry');
        const file = path.join(sessions, name);
        regular(file);
        add(path.join(root, 'prometheus-sessions', name), fs.readFileSync(file), true);
      }
    }
    const configured = configuration(config, root, runtime, sourceRoot, receipt);
    const launchEnvironment = Object.fromEntries(Object.entries(configured.entry.environment).map(([key, value]) => [key, value.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || '')]));
    const environment = { ...process.env, ...launchEnvironment };
    const settingsFile = path.join(root, 'prometheus-browser.json');
    const settings = plans.find(x => x.file === settingsFile);
    const sourceSettings = settings ? settings.data.toString() : regular(settingsFile) ? fs.readFileSync(settingsFile, 'utf8') : null;
    const selectedSource = sourceSettings ? validateBrowserConfig(JSON.parse(sourceSettings)) : browserConfigFromEnv(environment);
    const cleanLauncher = text => set(set(set(text, ['channel'], 'chromium'), ['executionMode'], 'headless'), ['cdpOptions'], undefined);
    const settingsSourceText = sourceSettings || `${JSON.stringify(selectedSource, null, 2)}\n`;
    const settingsText = set(cleanLauncherPreferences ? cleanLauncher(settingsSourceText) : settingsSourceText, ['routing'], 'managed');
    const selected = validateBrowserConfig(JSON.parse(settingsText));
    let settingsBefore = receipt?.settings ? receipt.settings.before : snapshot(settingsFile);
    if (cleanLauncherPreferences && settingsBefore) {
      settingsBefore = { ...settingsBefore, data: Buffer.from(cleanLauncher(Buffer.from(settingsBefore.data, 'base64').toString())).toString('base64') };
    }
    const settingsReceipt = {
      file: settingsFile,
      before: settingsBefore,
      originalRouting: receipt?.settings?.originalRouting ?? encoded(sourceSettings ? JSON.parse(sourceSettings).routing : undefined),
      after: receipt?.settings && hash(settingsSourceText) !== receipt.settings.after ? null : hash(settingsText),
    };
    if (settings) { settings.data = Buffer.from(settingsText); settings.userData = false; }
    else if (!regular(settingsFile) || fs.readFileSync(settingsFile, 'utf8') !== settingsText) add(settingsFile, settingsText);
    const desired = inventory.map(name => ({ name, data: payload(sourceRoot, name) }));
    if (receipt && !plans.length && desired.every(x => matches(path.join(runtime, x.name), hash(x.data))) && configured.text === config.text) {
      verify(runtime, selected, launchEnvironment);
      return { operation, unchanged: true };
    }
    add(config.file, configured.text);
    const backup = path.join(root, 'prometheus-browser-backups', crypto.randomUUID());
    safeRoot(backup);
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    const stage = path.join(root, `.prometheus-browser-stage-${path.basename(backup)}`);
    const next = { version: 2, root, backup, files: desired.map(x => ({ name: x.name, after: hash(x.data) })), config: configured.record, settings: settingsReceipt };
    const pending = { ...next, stage, previous: receipt, writes: plans.map(({ data, ...item }) => ({ ...item, after: hash(data) })) };
    atomic(pendingFile, JSON.stringify(pending));
    let publishing = false;
    try {
      fs.mkdirSync(stage, { mode: 0o700 });
      for (const item of desired) atomic(path.join(stage, item.name), item.data);
      try { (prepare || (directory => execFileSync('npm', ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], { cwd: directory, stdio: 'pipe', timeout: 120000 })))(stage); }
      catch { throw new Error('Browser dependency preparation failed; no cutover was published'); }
      verify(stage, selected, launchEnvironment);
      for (const item of plans) if (!isDeepStrictEqual(snapshot(item.file), item.before)) throw new Error(`Concurrent change preserved: ${item.file}`);
      if (checkedReceipt && drift(checkedReceipt, configAt(root), runtime).length) throw new Error('Concurrent managed installation change preserved');
      if (!receipt && stat(runtime)) throw new Error('Concurrent unowned runtime directory preserved');
      publishing = true;
      if (stat(runtime)) fs.renameSync(runtime, path.join(backup, 'runtime'));
      fs.renameSync(stage, runtime);
      for (const item of plans) atomic(item.file, item.data);
      atomic(receiptFile, JSON.stringify(next));
      fs.renameSync(pendingFile, path.join(backup, 'receipt.json'));
    } catch (error) {
      try {
        if (publishing) recover(pendingFile, receiptFile, root, runtime);
        else {
          if (stat(stage)) fs.rmSync(stage, { recursive: true });
          fs.renameSync(pendingFile, path.join(backup, 'interrupted.json'));
        }
      }
      catch { throw new Error(`${error.message}. Recovery needs inspection; use status and rollback --quiescent. Private backups retained.`); }
      throw error;
    }
    return { operation, backup, restartRequired: true };
  } finally { unlock(); }
}

function payload(sourceRoot, name) {
  if (name === 'package.json') {
    const manifest = JSON.parse(fs.readFileSync(path.join(sourceRoot, name), 'utf8'));
    manifest.exports = './opencode-browser-native.mjs';
    return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  }
  return fs.readFileSync(path.join(sourceRoot, files.includes(name) ? 'scripts' : '', name));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, ...args] = process.argv.slice(2);
  try {
    const options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--config-dir') {
        if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('--config-dir requires a directory');
        options.root = args[++i];
      }
      else if (args[i] === '--migrate') options.migrate = true;
      else if (args[i] === '--quiescent') options.quiescent = true;
      else if (args[i] === '--discard-runtime-drift') options.discardRuntimeDrift = true;
      else if (args[i] === '--clean-launcher-preferences') options.cleanLauncherPreferences = true;
      else throw new Error(`Unknown argument: ${args[i]}`);
    }
    console.log(JSON.stringify(profile(operation, options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
