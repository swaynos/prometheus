# Resource Selection

Prefer local context, direct pages/APIs, text-only search, then browser automation unless directed otherwise.

## Browser workflow

Select backend, mode, authentication, and recording in this order:
1. Explicit user direction for the current task.
2. Project-local browser instructions.
3. Managed `prometheus-browser` defaults.

Safeguards always apply. Announce backend, mode, and session changes. Tools select neither workflow nor recording.

Managed tasks use headless bundled full Chromium and applicable saved authentication unless anonymous access is requested. Infer login from task and site. Positive logged-out evidence permits native-consented Chrome fallback; `--auto` never overrides denials. Interactive tasks are unsupported. Human login uses dedicated ordinary Chrome without debugging. After confirmation, keep Chrome open. Native approval permits post-login attachment. Capture, disconnect, verify independent same-account access, then publish and release Chrome. Never require quitting for handoff.

Human-only verification.

Before `prometheus-browser` actions, read `../docs/RESOURCE-SELECTION.md` relative to this rule. Its tool procedures apply in all workflows; its managed mode and login procedures apply only to the default managed workflow.

## Shared safeguards

- Use a dedicated automation profile. Keep saved authentication outside repositories, owner-only (mode 0600), and scoped to approved origins. Never expose credentials or authentication state in model context, logs, screenshots, or recordings.
- The default proxy list is `<config_dir>/proxies.txt`, mode 0600, one `HOST:PORT:USER:PASS` per line. Read proxy setup; never display credentials. Proxying requires explicit configuration/session creation, not just a file's existence. When a proxy is configured or user-requested, never bypass it to direct routing; use `browser_rotate_proxy` to rotate.
- Pause agent actions during human control; inspect the page on handback. Do not poll for login completion or infer it from a redirect alone; verify task access.
- Recording requires explicit intent, capture scope, local destination, and a stop procedure. Exclude authentication and verify the saved artifact before success.
- Use visible, enabled controls; verify entered values and attachment acceptance.
- Verify submissions from page evidence. Validate downloads/generated files locally for nonzero size, type, and required content/hash without overwriting unrelated files. A preview is not delivery; an existing image is not a new generation result.
- Record intent before non-idempotent actions. After interruption, mark the outcome unknown and inspect before retrying; never automatically replay unknown actions.
- Use bounded waits. On HTTP 401/403 or a challenge, check `retryable` and `lastDenial.suggestions` in `browser_status`: retry after changing settings if `retryable: true`; stop and report if `retryable: false`. Never guess credentials or bypass a configured/user-requested proxy to direct routing.
