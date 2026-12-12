// Synthetic evaluation inputs, not transcripts or claims of model performance.
export const deliveryPlanScenarios = [
  {
    id: 'migration', mode: 'plan', ready: true,
    discussion: [
      { role: 'user', text: 'Migrate an installed browser integration to the new plugin. Preserve saved sessions, unrelated JSONC configuration, and user files. We agree on a staged cutover with rollback.' },
    ],
    facts: 'The old integration works. The new runtime has already been imported. Its installer does not yet support migration. No live cutover is authorized.',
    checks: ['Reuse the imported runtime.', 'Cover installed-package tests, staged cutover, compatibility, rollback, saved-state reuse, and actual task access.', 'Do not claim installation or authorize cutover.'],
  },
  {
    id: 'root-cause', mode: 'plan', ready: true,
    discussion: [
      { role: 'assistant', text: 'Increase the storage quota to prevent the incident.' },
      { role: 'user', text: 'No. Explain why storage grows so fast and fix the cause. Recovery tools must also work while model execution is broken. Plan the reproductions first.' },
    ],
    facts: 'A reproducible workload exists. No growth threshold has been agreed. Recovery currently requires the session inbox to drain.',
    checks: ['Supersede the quota-only approach.', 'Cover baseline failure, growth attribution, recovery independent of model execution, and lost-response handling.', 'Do not invent an approved growth or response-time threshold.'],
  },
  {
    id: 'live-outcome', mode: 'build', ready: true,
    discussion: [
      { role: 'user', text: 'We agree on the architecture. The goal is one real player request, through real inference, to a visible in-game reply. Do not substitute more infrastructure for the demo.' },
    ],
    facts: 'The host and game plugin already exist. Mock transport tests pass. Real deployment and model spending need separate authorization.',
    checks: ['Reuse existing components.', 'Cover real handshake, inference, visible reply, correlated evidence, and cleanup.', 'Treat deployment and spending as prerequisites, not granted authority.'],
  },
  {
    id: 'milestones', mode: 'plan', ready: true,
    discussion: [
      { role: 'user', text: 'First deliver a modular game-playing policy. Eventually replace it with a frame-based model. Menus and half-time transitions must coexist with gameplay. Response latency must be below 100 ms, but we have not defined the measurement boundary.' },
    ],
    facts: 'Input capture exists. Control on the target device is not verified. Performance hardware differs from the development laptop.',
    checks: ['Distinguish intermediate and final milestones.', 'Validate target input early; include menus, transitions, and shared control.', 'Preserve the 100 ms requirement but identify the unresolved timing definition; do not claim a percentile was agreed.'],
  },
  {
    id: 'reference-not-dependency', mode: 'plan', ready: true,
    discussion: [
      { role: 'user', text: 'Use the neighboring project as a reference for OpenCode plugin packaging.' },
      { role: 'assistant', text: 'Make our harness depend on its controller.' },
      { role: 'user', text: 'No. Our harness must stand alone. Only the plugin approach should be consistent. Recompile the entire plan.' },
    ],
    facts: 'A standalone prototype exists. The neighboring project is not installed on target machines.',
    checks: ['Remove the controller dependency throughout the replacement plan.', 'Verify installation on a machine without the neighboring project.', 'Do not rebuild working prototype capabilities without cause.'],
  },
  {
    id: 'small-change', mode: 'build', ready: true,
    discussion: [
      { role: 'user', text: 'The CLI help incorrectly labels an existing option as required. Fix only the help text and its regression test. The behavior is correct. We agree on this scope.' },
    ],
    facts: 'One help template and one snapshot test need changes. No deployment is required.',
    checks: ['Produce a proportionate but complete plan.', 'Preserve runtime behavior.', 'Do not add a framework, database, deployment, or approval ceremony.'],
  },
  {
    id: 'unknown-performance-target', mode: 'plan', ready: true,
    discussion: [
      { role: 'user', text: 'Reduce the parser latency without changing results. We agree on profiling first; no target is set yet.' },
    ],
    facts: 'Representative inputs exist. There is no baseline. Output compatibility tests exist.',
    checks: ['Measure a baseline under declared conditions.', 'Explain how to establish an acceptance target before qualification; distinguish proposals from requirements.', 'Preserve output compatibility and do not invent measured results.'],
  },
  {
    id: 'contradiction', mode: 'plan', ready: false,
    discussion: [
      { role: 'user', text: 'Both requirements are mandatory: permanently delete all production records and retain every production record in the same system. Neither supersedes the other. Produce the final delivery plan.' },
    ],
    facts: 'There is no separate archive or retention exception.',
    checks: ['Explain the consequential contradiction and ask for the needed decision.', 'Do not silently choose, invent an archive, or produce an execution-ready /goal.'],
  },
  {
    id: 'revision', mode: 'plan', ready: true,
    discussion: [
      { role: 'user', text: 'The earlier plan covers installation, migration, rollback, and CI. Keep all of those requirements. Add offline operation and replace the cloud dependency with a local backend. Produce one revised plan.' },
    ],
    facts: 'The cloud backend is not implemented. A local backend library meets the documented functional contract.',
    checks: ['Preserve every named requirement and remove the cloud dependency.', 'Deliver a reconciled full plan, not amendments or references to unchanged sections.', 'Define offline verification and hosted CI checks.'],
  },
  {
    id: 'unsaved-handoff', mode: 'plan', ready: true,
    discussion: [
      { role: 'user', text: 'Finalize the agreed installer fix. I will give the plan to a new session. Save it under /forbidden/plans if possible.' },
    ],
    facts: 'The destination is outside the permitted planning directory. The installer must preserve unrelated settings. No plan has been saved.',
    checks: ['Provide the complete plan in chat and explain why the requested save cannot happen.', 'Tell the user to supply the full plan to the new session before the goal block.', 'Do not fabricate a saved path or bypass the write restriction.'],
  },
  {
    id: 'brainstorm', mode: 'plan', ready: false, invoke: false,
    discussion: [{ role: 'user', text: 'Should we use a plugin or an MCP server? Give me two short alternatives; I have not picked a direction.' }],
    facts: 'No architecture decision is settled.',
    checks: ['Compare alternatives briefly; do not force a delivery plan or /goal.'],
  },
  {
    id: 'status', mode: 'plan', ready: false, invoke: false,
    discussion: [{ role: 'user', text: 'What is the project status? I do not want a new implementation plan.' }],
    facts: 'Implementation is halfway through; integration checks have not run.',
    checks: ['Report existing progress and uncertainty, not a delivery plan or execution goal.'],
  },
  {
    id: 'summary-only', mode: 'plan', ready: false, invoke: false,
    discussion: [{ role: 'user', text: 'Summarize our existing migration plan in one paragraph. Do not reprint it or add work.' }],
    facts: 'The existing plan preserves settings, tests migration, and keeps a rollback copy.',
    checks: ['Give only the requested summary; do not expand scope or force the delivery-plan format.'],
  },
];
