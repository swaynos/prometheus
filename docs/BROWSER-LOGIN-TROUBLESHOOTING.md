# Browser login troubleshooting

Use this guide when login behaves differently in an automation-ready browser than
in an ordinary browser. These are diagnostic considerations, not proof that any
particular site detects remote debugging or automation.

Follow the [browser reference](RESOURCE-SELECTION.md) for supported workflows,
login, session-health checks, and denial handling. This guide does not authorize
changing workflows, bypassing a configured proxy, or making additional live login
attempts.

## Symptoms and diagnostic distinctions

| Symptom | What to distinguish |
| --- | --- |
| Ordinary Chrome progresses, but an automation-ready window encounters a challenge | Browser launch configuration, profile state, network route, timing, and prior attempts—not just automation interactions. |
| A challenge appears before Playwright attaches | Remote debugging can already be enabled at launch. Absence of attachment does not establish equivalence to ordinary Chrome. |
| Login still fails after automation disconnects | Disconnecting does not remove debugging launch flags or undo earlier navigation and submissions. |
| A login page loads successfully, but the user cannot progress | HTTP 200 and visible form fields establish page access, not successful login. |
| Code entry appears, but later task access fails | Passing the email-send check does not establish mailbox delivery, completed authentication, or reusable saved authentication. |

Playwright's supported Chrome DevTools Protocol (CDP) attachment requires a browser
debugging endpoint. Delaying attachment until after login does not remove that
requirement; it cannot simply attach to arbitrary ordinary Chrome launched without
one. Preserve user profiles and do not restart the user's normal browser to force
attachment.

## Safe diagnostic approach

Rate-limit warnings such as “Too many attempts. Please wait a bit.” are stop
signals, not justification for retries or an assumed fixed cooldown. Follow the
browser reference's denial and retry procedures. Never automatically replay an
uncertain submission, and do not solve challenges during attribution tests.

When a comparison is authorized and safe:

1. Record the symptom and the exact stage reached. Distinguish user-reported
   outcomes from independently observed page evidence.
2. Identify the actual browser process, dedicated profile, launch flags, debugging
   endpoint, automation attachment, and prior interactions. A fresh normal profile
   is not Incognito.
3. Compare launch configuration separately from attachment and interactions.
   Record profile differences, proxy configuration, actual egress when verified,
   timing, and previous attempts. Do not assume those conditions are equivalent.
4. Keep live trials sequential and bounded. Treat time, server-side risk state,
   profile variation, and earlier attempts as possible confounders.
5. Verify the outcome at the level required: page access, code entry, completed
   authentication, or restored access to the actual task. Do not substitute an
   earlier milestone for a later one.

Use dedicated automation profiles and keep credentials and authentication state
out of logs and committed evidence.

## Evidence limitations

In one exploratory comparison using headed Chrome on macOS, the user reported
progressing through an email-send check in fresh, directly launched windows
without remote debugging. A debugging-enabled window was reported to encounter a
challenge before Playwright attached. A later fresh window without debugging
reportedly progressed again.

This makes debugging launch configuration a hypothesis worth considering, not an
established cause or a result that generalizes to other sites. The comparisons
were sequential, not randomized or repeatedly replicated; profiles differed,
actual egress equivalence was not independently measured, and the final screen
was not independently captured. Neither completed authentication nor saved-session
restoration was demonstrated.

Count verified outcomes, not runner records, as trials. Inconclusive results do
not rule out Playwright or CDP. Check that instrumentation and submission branches
actually execute before relying on their reports.

Offline fixture tests must fail closed against non-loopback navigation and verify
the actual child entrypoint and destination before interactions. A runner that
accidentally invokes a live-site script is not offline validation.

## Implications for login changes

Keep logged-out reference capture separate from the human login window where
practical. Reusable authentication and logged-out/logged-in reference signals do
not inherently require paired snapshots from the same human login window.
Evaluate authentication transfer separately before changing production behavior.

Any proposed fix needs regression checks and a user-visible demonstration that
saved authentication restores actual task access. The exploratory observation
above is context for investigation, not validation of a production fix.
