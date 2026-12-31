# v1.0 qualification checklist

This list intentionally distinguishes a release candidate from a production
or security-certified product. Do not tag, merge or announce final v1.0 until
the maintainer has reviewed every gate.

## Automated checks

- [ ] Run `bash scripts/setup-macos.sh` on a normal-user Mac to compile all
  four native helpers with warnings as errors.
- [ ] Install development dependencies in a dedicated virtual environment;
  run `bash scripts/check-release.sh` (Python/Node tests, syntax checks,
  dependency consistency and short two-client live API smoke).
- [ ] Confirm GitHub Actions for the exact release commit, both Linux and macOS.
- [ ] Review current dependency advisories in a network-enabled authorized
  environment; dependency compatibility checks do not establish CVE absence.
- [ ] Review native integer bounds, process identity, permission/error paths,
  API local boundary, XSS sinks, output limits and Ollama network restrictions.
  Static/manual review is not a professional security audit.

## Mac manual acceptance

- [ ] Start app as normal user; no administrator or SIP changes.
- [ ] Validate live CPU, RSS, thread state, I/O; verify historical SQLite
  samples survive restart without process names or socket endpoints.
- [ ] Test selecting a process, PID reuse/exit, restricted system processes,
  relationship map navigation, VM map pagination, FD filter and socket matching.
- [ ] Verify Mach/Unix counters using a local workload; missing helper or
  permission errors are distinct from zero.
- [ ] Run examples/growth_demo.py, select its PID, check candidate detection
  and cleanup. Normal fluctuating workload should not always alarm.
- [ ] Review Security Monitor and Event Timeline with normal process and
  network observations, missing buckets, source clearing, cursor and replay.
- [ ] Configure Ollama cloud-disabled mode and a supported trusted local
  model; check actual response schema, no unexpected outbound traffic,
  consent preview, no PIDs/names/addresses, model failure and timeout.
- [ ] Inspect layout on desktop and narrow viewport; check keyboard controls,
  labels, charts and contrast.
- [ ] Long-run soak (recommended 24 hours) in normal conditions; compare
  server RSS/FD trends, CPU overhead, disk growth, dropped history, restart,
  sleep/wake, fault recovery and responsiveness. Record actual measurements,
  target hardware and workload; short smoke is not a performance benchmark.
- [ ] Review licenses and release notes, then request explicit maintainer
  approval to merge/tag/release. No release automation performs a merge.
