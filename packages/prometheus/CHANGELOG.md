# Changelog

## Unreleased

- Add the bundled `delivery-plan` skill for complete planning, measurable
  acceptance, and a copy-ready goal of at most three paragraphs.
- Preserve user definitions independently for both bundled skills.
- Add native loading, reload, unload, clean-install coverage, and synthetic
  planning evaluation scenarios. Live-model planning quality requires separate
  approved evaluation.

## 0.2.0

- Native OpenCode V2 investigation commands: `/spike` and `/grill-me`.
- Findings and decision records through `prometheus_record`.
- Independent candidate verification through `prometheus_verify`.
- Bundled `project-check-in` skill; existing user definitions are preserved.
- Native OpenCode goals replace the v0.1 controller workflow.

Requires OpenCode >=2.2.1 <3 and Node >=22.22.2 <25.
See the package guide for migration from v0.1.
