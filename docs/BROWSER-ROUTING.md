# Managed browser routing

## Delivery status

The working tree includes the native adapter, private conversation workers, and
runtime routing described here. These paths are covered by real browser and
native OpenCode fixture tests. Updating this repository does not change an
already installed runtime.

The installer registers the native adapter and selects managed routing while
preserving legacy preferences for rollback. The protected login worker opens
ordinary Chrome without automation during human control, then uses native,
human-approved post-login attachment without window closure.
User-assisted live-site demonstrations
and migration of an existing locally modified installation require separate
evidence; fixture tests do not establish those outcomes.

## Browser roles

| Role | Distribution | Mode |
| --- | --- | --- |
| Task | Bundled full Chromium | Headless |
| Authenticated task | Bundled full Chromium | Headless |
| Authenticated task fallback | Installed Google Chrome, dedicated profile | Headless |
| Login | Installed Google Chrome, dedicated profile | Headed human ceremony; then native-approved live capture |

Interactive task browsing is unsupported in the managed worker. Its catalog
omits `browser_takeover` and `browser_handback`. Legacy low-level execution is
not the managed role-routing path.

With no applicable saved authentication, navigation selects the task browser.
With saved authentication, navigation selects the authenticated task browser.
`authentication: "anonymous"` explicitly suppresses restoration.
Use `state` to distinguish multiple matching saved accounts.

## Protected login

Prefer native `browser_login` with `start`, `complete`, `status`, `preserve`, and `cancel`
actions. Start requires explicit authorization for the named site. It collects
an isolated logged-out reference before launching ordinary installed Chrome.
A denied reference stops preparation before asking the human to sign in.

Ask the human to finish sign-in, open the intended protected page, make account
identity visible if possible, leave Chrome open, and reply `done` once.
No debugger, page observation, screenshots, or recording operates during human
sign-in. After confirmation, the worker opens
`chrome://inspect/#remote-debugging` in its exact owned Chrome process. On macOS,
PID-addressed Apple Events open only the settings tab; they do not read the
authenticated tab or operate Chrome's permission controls. Native tab delivery
on other platforms is not yet qualified and must stop safely.
macOS can also require Automation permission for the settings-tab Apple Event.
A refusal stops the handoff; the agent must not operate OS permission controls.

The human enables debugging and approves Chrome's native connection dialog.
No second conversation reply is required. The worker observes only its private
endpoint file after handback and verifies the owning listener PID before one
connection request. A rejected or uncertain connection is not automatically
repeated. Playwright attaches with `noDefaults` and does not reload, navigate,
or replace the authenticated document.

Capture creates an owner-only candidate under the attempt's private recovery
directory. Normal state lookup cannot select it. The client disconnects without
closing the original browser. Fresh headless bundled Chromium checks restored
authentication against the sanitized protected destination, not an assumed
website homepage. Any authorized HTTPS website is eligible; no qualification-site
registration or site-specific account endpoint is required.

Generic DOM differences are authentication evidence, never proof of identity.
After restoration, macOS opens two private local images in
Preview: the source account and the independently restored account. A separate
system dialog asks the human to confirm the same account and intended protected
resource. Hidden or unclear identity requires **Cannot verify**; **Different
account** blocks publication. Neither ordinary tool approval nor `--auto` can
answer this dialog. Review expires after five minutes. Other platforms remain
inconclusive until their native human handoff and identity review are qualified.
Private images never enter model output. Temporary review files are deleted
after the dialog; an unresolved private candidate may retain its source image.
If structural evidence is absent (for example, unfamiliar UI vocabulary), the
human must positively establish both protected access and identity. Conflicting
signals, visible authentication forms, logged-out references and denials cannot
be overridden this way. Unknown UI labels must not become website restrictions.

Verification guards every main-document redirect hop using a separate Chromium
interception session, blocks additional top-level popup documents and disables
service workers in the fresh verification context. A redirect to an unapproved
origin reports `origin_scope_violation` without sending a request there.

Positive logged-out evidence can request candidate-scoped native OpenCode
permission for installed headless Chrome. `--auto` and explicit-denial behavior
remain unchanged; neither bypasses Chrome's separate native connection dialog.
Candidate verification never publishes state to obtain fallback permission.

Only verified candidates can replace saved authentication. Publication
revalidates previous authentication and proxy generations under the existing
transactional binding mechanism. Record locks are not held while waiting for
human approval. Success reports `verified`, the verification distribution, and
the same-account result before releasing the original browser. A subsequent
task must still verify its requested outcome.

Failure reports `recovery-required` and preserves the original active browser,
private candidate, previous authentication, and route ownership. Repeated
completion inspects the same operation. CLI completion returns durable progress;
native completion observes result events and mediates native fallback.
Transport cancellation does not authorize replay or destructive cleanup.
Native cancellation also stops unfinished verification before publication while
preserving the source browser. If recovery requires releasing that browser,
explicit `preserve` gracefully closes only the owned login browser and retains
its profile and candidate. `cancel` instead discards the attempt's private
profile and candidate. Neither action grants a new capture.

### Private recovery

Shutdown and profile deletion are separate operations. Released
capture profiles move to owner-only
`<config_dir>/prometheus-login-recovery/<attempt-id>/profile` after confirmed
shutdown; cancellation explicitly discards the active profile. Successful
publication retains its released profile for recovery. Failed live handoffs
keep the original browser active; they never move a still-owned profile.
Inactive recovery profiles do not block an installed runtime upgrade.

An owner-only per-attempt journal records capture consumption **before** dispatch.
Changing a session name's current receipt cannot reset that consumption.
An interrupted or uncertain capture is not automatically reopened. A crash can
leave the profile under its private active directory with unresolved ownership;
inspect it rather than moving or deleting it automatically.

```sh
node scripts/opencode-browser-login.mjs recovery-list --config-dir "$HOME/.config/opencode"
node scripts/opencode-browser-login.mjs recovery-status --config-dir "$HOME/.config/opencode" --name site --attempt <attempt-id>
node scripts/opencode-browser-login.mjs recover --config-dir "$HOME/.config/opencode" --name site --attempt <attempt-id> --authorize-capture
node scripts/opencode-browser-login.mjs discard --config-dir "$HOME/.config/opencode" --name site --attempt <attempt-id>
```

Recovery inspection never opens a browser or prints state values. Status compares
the current record generation and proxy association with the staged attempt
without exposing authentication values; publication is not task verification.
`recover` requires fresh, explicit authorization for one **new** capture attempt.
It transfers the exact released profile under an ownership lock, verifies
authentication and proxy generations, and never launches another human sign-in
window. The source attempt's consumed authorization is never reset.
Active, uncertain, or changed-scope attempts cannot be recovered automatically.
A retained profile is recovery material, not a guarantee that a website still
accepts its authentication.

Discard requires the exact matching, retained, fully released attempt and refuses a
profile with a remaining browser ownership lock. It is an explicit permanent
deletion, not a retry or a reset of capture authorization.

Account checks allow bounded application initialization and require positive
authenticated account evidence. Human sign-in and Chrome permission decisions
have no automated deadline. Capture and verification have bounded automated
budgets. Missing or conflicting evidence remains inconclusive.

Proxy-backed state is staged privately under its authentication-record lock.
The proxy registry binds the exact staged generation before the atomic state
rename. Readers reject a mismatched generation; a known publication failure
restores the prior binding while leaving the prior authentication record intact.
An unknown crash between writes requires reconciliation, not automatic replay.

The agent infers a login requirement from the requested outcome and observed site
experience. The runtime chooses the browser. An optional login button alone is
not a requirement.

## Restoration and fallback

Compare approved, sanitized logged-in and logged-out reference signals with the
current page. Missing or conflicting signals are inconclusive. A positive
logged-out reference match makes the authenticated task eligible for fallback.
HTTP errors and off-origin observations do not independently establish failed
restoration. Structural matching does not prove account identity or task success.

The native adapter asks OpenCode for permission before activating fallback.
`opencode run --auto` uses OpenCode's native approval behavior. Explicit native
denials remain effective. Broad saved approvals do not silently authorize every
new fallback scope.

Fallback authorization belongs to the originating conversation, authentication
record and generation, application origin, and applicable proxy binding.
Another conversation starts with bundled Chromium. Replacing authentication
retires older grants. Unrelated public work uses the task browser.

The adapter owns one private MCP worker per conversation. Private control
capabilities do not enter model output. The model cannot grant fallback through
a tool argument or forge a conversation identity. Successful turn completion
can release browser processes without discarding valid scoped fallback.
Conversation deletion, interruption, failure, or adapter unload ends live
ownership. A later execution must establish ownership again.

Unknown consequential actions block browser-scope changes. Closing a browser
does not authorize replay. Applicable access-denial and proxy rules still apply.
Authenticated top-level navigation outside approved origins is blocked; request
an explicit new navigation to select the correct scope.
After failed fallback and one fresh authentication generation, another failed
fallback stops the automatic renewal cycle rather than requesting login again.

## Implementation

- `scripts/opencode-browser-native.mjs` adapts native MCP tool execution.
- `scripts/opencode-browser-worker.mjs` owns the private stdio transports.
- `scripts/opencode-browser-authority.mjs` mediates native fallback permission.
- `scripts/opencode-browser-scope.mjs` compares authorization scopes.
- `scripts/opencode-browser-routing.mjs` selects roles and restoration outcomes.
- `scripts/opencode-playwright-mcp.mjs` executes managed browser operations.

The adapter requires an absolute configuration directory and the installed Node
executable. OpenCode's own `process.execPath` is not necessarily Node.
Standalone managed MCP execution without native authority cannot activate
fallback.

## Verification

Run from the repository root:

```sh
node --test tests/integration/browser_managed_mcp.test.mjs
PROMETHEUS_TEST_BROWSER_CHANNEL=chrome node --test tests/integration/browser_managed_mcp.test.mjs
PROMETHEUS_TEST_BROWSER_CHANNEL=chrome npm run test:browser:native
PROMETHEUS_BROWSER_MANAGED=1 node --test --test-name-pattern='end-to-end Playwright' tests/integration/browser_proxy.test.mjs
PROMETHEUS_TEST_BROWSER_CHANNEL=chrome node --test tests/integration/browser_protected_worker.test.mjs
PROMETHEUS_TEST_BROWSER_CHANNEL=chrome node --test --test-concurrency=1 tests/integration/browser_login_attachment.test.mjs tests/integration/browser_login_live.test.mjs
npm test
```

Native tests require the controller package's installed test dependencies and an
available OpenCode executable. Chrome-specific checks require installed Google
Chrome. Missing dependencies or skipped checks are not passing evidence.

The compatibility fixture deliberately withholds its authenticated component in
bundled Chromium and exposes it in installed Chrome. Both browsers and native
permissions are real. A test-only header creates the controlled compatibility
condition; the tests do not prove a real website requires Chrome.
The fixture rejects non-loopback page traffic.

The macOS worker tests inspect the owned process tree and headless launch flags.
They check that the bundled executable handles ordinary tasks, installed Chrome
handles authorized fallback, and owned task processes exit on cleanup. They
never inspect or close unrelated personal Chrome processes.

### Manual native-consent qualification

Automated live-worker fixtures simulate the human launch and Chrome permission
approval. Separate real Chrome tests qualify exact-PID settings delivery and
CDP disconnection with a synthetic startup debugging endpoint. Neither proves
that the human-approved native connection ceremony passed.

The generic restoration regressions use randomized unfamiliar HTTPS origins and
the production verifier. Only human launch, native consent and the local human
identity response are simulated. The manual harness below uses the production
verifier and real local identity review; do not inject a qualification-specific
account verifier as release evidence.

Before a live-site trial, use an isolated installed runtime for the controlled
native-consent demonstration. Do not start it until the human is ready:

```sh
node tests/qualification/native_login_handoff.mjs \
  --runtime "$QUALIFICATION_RUNTIME" --authorize-native-demo
```

`QUALIFICATION_RUNTIME` must be the absolute directory of the isolated installed
package. The harness starts a loopback HTTPS fixture and an ordinary dedicated
Chrome. It pins only that fixture certificate. No real credentials or external
website requests are required.

The human clicks **Sign in (local demo)** and says `done` once. Use the exact
configuration directory printed by the harness for `QUALIFICATION_CONFIG`:

```sh
node "$QUALIFICATION_RUNTIME/opencode-browser-login.mjs" complete \
  --config-dir "$QUALIFICATION_CONFIG" --name site
```

Chrome then opens its native debugging settings. The human enables debugging
and approves the connection; the harness continues automatically. It records
only sanitized evidence in `qualification-result.json` under that configuration
directory. A pass requires original-document preservation, restored private
access with session storage, same-account verification, publication, and source
browser release. Failure preserves the original browser for inspection rather
than retrying capture. A local pass is not ChatGPT or Roblox acceptance.

Personal runtime updates remain blocked while earlier login ownership is
active or uncertain. Do not declare `--quiescent` to bypass that blocker.
Previous runtimes that cannot read native-login candidates or independently
verified authentication are refused during rollback.
