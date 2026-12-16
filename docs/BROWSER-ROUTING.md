# Managed browser routing

## Delivery status

The working tree includes the native adapter, private conversation workers, and
runtime routing described here. These paths are covered by real browser and
native OpenCode fixture tests. Updating this repository does not change an
already installed runtime.

The installer registers the native adapter and selects managed routing while
preserving legacy preferences for rollback. The protected login worker opens
ordinary Chrome without automation during human control, then captures once
after window closure and confirmation. User-assisted live-site demonstrations
and migration of an existing locally modified installation require separate
evidence; fixture tests do not establish those outcomes.

## Browser roles

| Role | Distribution | Mode |
| --- | --- | --- |
| Task | Bundled full Chromium | Headless |
| Authenticated task | Bundled full Chromium | Headless |
| Authenticated task fallback | Installed Google Chrome, dedicated profile | Headless |
| Login | Installed Google Chrome, dedicated profile | Headed human ceremony; then authorized headless capture |

Interactive task browsing is unsupported in the managed worker. Its catalog
omits `browser_takeover` and `browser_handback`. Legacy low-level execution is
not the managed role-routing path.

With no applicable saved authentication, navigation selects the task browser.
With saved authentication, navigation selects the authenticated task browser.
`authentication: "anonymous"` explicitly suppresses restoration.
Use `state` to distinguish multiple matching saved accounts.

## Protected login

Use the login helper with the installed managed settings. Ask the human to finish
sign-in, close the dedicated window, and confirm once. The worker does not attach
a debugger or enable a debugging endpoint during that human phase.
It collects the logged-out reference in another profile after the window closes.
It then reopens the dedicated login profile headlessly for one capture.
Capture keeps installed Chrome's native OS credential-store identity; it does
not use Playwright's mock keychain or basic-password-store defaults against the
ordinary profile. A controlled real-headed-Chrome cookie fixture reproduced
cookie loss with those defaults and restored successfully without them. This
does not establish the cause of any earlier live-site failure.

On macOS, closing the last document window may leave Chrome's process and tiny
off-screen utility windows alive. Only after completion confirmation, the helper
checks WindowServer metadata without Apple Events to Chrome, debugging, page
inspection, or screenshots. It gracefully stops only its owned process if no
document-sized windows remain. Minimized and off-screen document windows still
block capture; unavailable metadata never authorizes termination.

`saved` means approved state was captured and task restoration remains pending.
`not-captured` means authentication did not survive or could not be established.
`capture-failed` reports an interrupted or failed capture. Preserve and inspect
that result rather than repeating login or capture automatically.
New failure receipts include a bounded phase, error category, and HTTP status
when observed, never page content, URLs, cookies, or exception text.
Completion receipts survive a lost response. Repeating completion reads the
receipt without another browser launch. Unsuccessful or stale publication keeps
the previous saved record; if state was published before a later association
failure, the receipt reports `statePublished` and does not claim task success.

### Private recovery

Shutdown and profile deletion are separate operations. Completed and failed
capture profiles move to owner-only
`<config_dir>/prometheus-login-recovery/<attempt-id>/profile` after confirmed
shutdown; cancellation explicitly discards the active profile. Successful capture
also retains its profile while task restoration remains unverified.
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

Capture observes delayed authenticated application structure for up to five
seconds within the existing thirty-second automated capture budget. It uses
bounded DOM-change observation, not human-phase polling. Missing or conflicting
evidence remains inconclusive and preserves the profile.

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
