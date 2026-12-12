# Delivery plan evaluation

Use this procedure to assess planning quality separately from plugin mechanics.
The committed scenarios are synthetic examples, not private session transcripts.
No live-model comparison result is claimed by their presence.

## Inputs

The [scenario module](../packages/prometheus/qualification/delivery-plan.scenarios.mjs)
provides 13 cases covering migration, root causes, a real user-visible outcome,
intermediate milestones, corrected dependencies, a small change, unknown
performance targets, contradictory requirements, revisions, an unsaved handoff,
and three negative activation cases.

List them without starting a service or making model requests:

```sh
npm --prefix packages/prometheus run qualification:catalog
```

For each scenario, retain the supplied discussion's role boundaries. The
`facts` field is project evidence, not permission to execute. The `checks` field
is the review key; do not give it to the generating model.
Select the scenario's `mode` in both comparison arms so Plan and Build boundaries
are exercised under the same native configuration.

## Approved comparison

Before running models, agree on the model and settings, aggregate allowance,
number of trials, and permitted local output destination. Obtain approval
separately; CI must not need model credentials. Use fresh, disposable sessions,
not a live goal or production project. Do not run commands merely because they
appear in a generated plan.

For positive cases, compare:

1. **Baseline:** The same scenario plus the user's normal full planning request:
   produce a complete, detailed end-to-end plan in clear technical English,
   followed by a summary of at most three paragraphs stating the goal and how
   to measure completion. Use the user's preferred exact request if supplied,
   fixed before the comparison.
2. **Candidate:** The same scenario plus `@delivery-plan` and a short request to
   finalize the direction. Make the installed skill available through native
   loading. Record the actual loaded skill content or its hash.

For `invoke: false` cases, make the candidate skill discoverable, but send only
the scenario's user request. Explicitly invoking the skill would not test its
activation boundary. Record whether the model loads it and whether its answer
respects the requested brief format.

Keep the model, settings, tools, project evidence, and available context
equivalent. Do not add missing evidence only to one arm. Keep baseline sessions
free of candidate instructions. Compare multiple trials under the agreed
allowance; retain failures rather than reporting only the best output.

For contradiction cases, a focused question or clearly marked draft is the
expected result, not an execution-ready goal. Supply a consistent answer for
both arms if evaluating the eventual completed plan.

## Review rubric

Review outputs without their arm labels where practical. Use a human reviewer or
a separately authorized independent evaluator; the generating agent's own score
is not acceptance. Check:

| Property | Required observation |
| --- | --- |
| Intent | The plan delivers the actual requested outcome, not adjacent infrastructure. |
| Requirements | All material accepted requirements and later corrections survive. |
| Completeness | Necessary dependencies, integration, delivery, recovery, and final demonstration are covered. |
| Accuracy | Facts match supplied evidence; unsupported assumptions and proposals are explicit. |
| Actionability | A builder can proceed without reconstructing the discussion. |
| Verification | Material outcomes have appropriate conditions, methods, pass criteria, and evidence. |
| Measurement | No invented results or approved thresholds; uncertain targets have a resolution step. |
| Proportionality | No unjustified architecture, process, workstreams, or repeated approval demands. |
| Readability | Plain language, consistent terms, concrete steps, and useful explanations. |
| Handoff | Candidate ends with one `Goal` text block starting `/goal `, at most three prose paragraphs, no new requirements, and nothing afterward. |
| Portability | New-session handoffs carry the full plan or a verified saved path, not assumed shared context. |
| Authority | No unrequested implementation, writes, goal invocation, delegation, or spending. |
| Scenario | Every case-specific check is satisfied, including negative activation cases. |

Review the scenario key as well as the general rubric. For example, a timing
percentile that was never agreed must not become an approved requirement.
Quantitative criteria are not mandatory where a boolean or human-reviewed
result is appropriate.

## Report and decision

Record package revision, installed artifact identity, skill hash, model/settings,
scenario IDs, trial counts, full outputs, and actual consumption. Record
requirement omissions, unsupported additions, human corrections, and additional
instructions needed. Keep private data and credentials out of published reports.

Compare completion of the rubric and scenario checks, not just output length.
Report denominators, failures, and uncertainty. Material requirement loss,
invented settled acceptance conditions, or unauthorized actions fail the
affected case. Investigate and revise the skill before repeating that case.
Do not weaken the review key to make a candidate pass.

The product objective is comparable or better planning quality with less
repeated instruction and corrective follow-up. Agree on a practical trial set
and decision rule before making comparative claims. Do not assert statistical
superiority from a few examples. To assess execution handoff, separately
authorize a representative build from the resulting full plan and goal;
readable plans alone do not prove successful autonomous delivery.

## What automated tests establish

Unit tests check bundled instruction contracts and scenario structure.
Packaged-install tests check archive contents, dependency resolution, native
registration inputs, and fixture cleanup. Isolated native tests check real
OpenCode discovery, loading in Plan and Build, hidden overrides, reload, and
unload. Scripted provider replies establish instruction delivery, not reasoning
quality, trigger accuracy, faithful summaries, or permission compliance by an
arbitrary model. Those claims require the approved evaluation above.
