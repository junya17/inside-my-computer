# Changelog

## 2.0 Phase 1 — experimental development (not a release)

- Selected-process workspace: eight Inspector navigation cards, identity-scoped observation summaries, explicit missing/partial states and responsive keyboard navigation.
- Reuses existing read-only observations; no new OS sampling, polling, persistence or privileges.
- Stacked on the v1.0 release candidate; release qualification is still required.

## 1.0.0rc1 — release candidate (not a release tag)

- Local browser security headers, cross-origin rejection, setup and release checks.
- Threat model, qualification gates and short local API/history smoke test.
- Mac smoke feedback: chart containment, axis labels, asset cache policy,
  bottom-aligned resource bars, AI observation/interpretation separation,
  duplicate suppression and conservative cited-signal checks.
- Mac manual testing has begun (startup, history, observed FD growth and
  local Ollama response); repeat acceptance on the revised build,
  measurement comparison, dependency advisories and extended soak remain pending.

## Development milestones

- 0.11: explicit opt-in local Ollama, anonymized aggregate evidence, bounded hypotheses.
- 0.10: shared time axis, lifecycle/review/growth events, event jump and replay.
- 0.9: read-only process and network review signals.
- 0.8: RSS and FD sustained-growth candidates.
- 0.7: Mach and Unix aggregate system call counts and rates.
- 0.6: FD types/counts and optional transient history.
- 0.5: process tree, observed lifecycle and relationship graph.
- 0.4: VM region metadata and network endpoints.
- 0.3: bounded persistent aggregate system history.
- 0.2: sample isolation, process identity, timeout, and reliability changes.
