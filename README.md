# Inside My Computer

A macOS system analysis tool built with C, Python, and JavaScript.

**Status: v0.2.0 Reliability — experimental, local-only.**

## What it does

- System CPU and CPU per logical core; memory, swap, memory pressure, disk and network I/O
- Top 10 processes by CPU or RSS
- Process Inspector: CPU time, RSS, VMS, status and OS thread count
- Native macOS thread inspection using libproc, per-thread CPU and state timelines
- Bounded in-memory history, server-side monotonic sampling timestamps, automatic recovery from transient sampling failures

## Architecture

```text
macOS / psutil
      |
      v
Single background sampler (system ~1s; processes ~2s)
      |
      v
Thread-safe latest snapshots --> FastAPI read-only API --> JavaScript / Canvas
                                       ^
                                       |
                            C / libproc helper
                            (selected PID on demand)
```

Opening more dashboard tabs does not advance the shared CPU/I/O counter baselines.
Individual process and thread inspections remain on demand. Each returned sample is
timestamped at collection (not when the browser receives it); timestamps are an
approximation, not exact kernel event times. Slow collection may miss a tick.
The worker deliberately skips missed ticks rather than running catch-up bursts.

## Requirements and startup

- macOS
- Python 3.12 recommended
- Clang (Xcode Command Line Tools)
- Modern web browser

From the repository root:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
clang -std=c11 -Wall -Wextra native/libproc_threads_json.c -o native/libproc_threads_json
python app.py
```

Open **http://127.0.0.1:8000**. Press Ctrl+C in the terminal to stop both the
server and sampler. Rebuild the native helper after updating the source (v0.2
distinguishes helper permission errors, missing processes and other failures).
If a helper cannot be built, the main metrics remain available but native thread
inspection is unavailable.

Use the provided single-worker launcher; do not run multiple Uvicorn workers.

## Meaning of the numbers

- System CPU uses 0–100% across logical cores; process and thread CPU usage uses
  100% per logical CPU. A multithreaded process can exceed 100%.
- Initial delta measurements and missing/reset counters return JSON `null`
  (displayed as N/A), not a misleading zero. Memory pressure can be UNKNOWN.
- Disk and network speeds are MiB/s. RAM/swap totals are GiB. RSS is MiB.
- PID plus creation time identifies a process; a change during inspection can
  return HTTP 409. Native thread IDs are decimal **strings** in the API to avoid
  losing precision when JavaScript reads 64-bit IDs.
- Thread state markers are point observations: green Runnable, orange Waiting,
  red Uninterruptible, gray Stopped/other. They do not establish the exact time,
  duration or frequency of state transitions. Uninterruptible does not by
  itself indicate an error. Threads can exit between samples and disappear
  before their details can be read.
- Native enumeration is capped at 4096 IDs. Compare the returned
  `thread_count` and `enumerated_thread_count`; `possibly_truncated` indicates
  the cap was reached, not that all threads were necessarily observed.
- A fresh sample is requested through the API; before the first sample, after a
  failed collection, or if the latest snapshot is too old (10 seconds), the
  endpoint returns HTTP 503. The dashboard identifies unavailable/stale results.
- History is limited to 60 samples in the browser. Reloading or closing the page
  loses chart history. The server keeps only the latest snapshot of each metric
  group. Durable history and anomaly detection are not implemented.

## Local security boundary

- The launcher binds to IPv4 loopback (`127.0.0.1`) and disables proxy headers.
  The app rejects non-loopback clients and unexpected Host headers (a defense
  against browser DNS rebinding). API responses are marked `Cache-Control:
  no-store`; cross-origin access is not enabled.
- The native helper receives only a validated integer PID; it is run without a
  shell, with at most two simultaneous invocations and a five-second timeout.
  Permission-denied requests cool down for 30 seconds in the dashboard.
- Run as a normal user, not root. macOS may restrict information about other
  processes. Process metadata is sensitive. Neither authentication nor a
  privilege separation/sandbox for the native helper is implemented; local
  processes can query the API. Do not expose it on a LAN, use a reverse proxy,
  or open it to the Internet.
- There is no AI connection, arbitrary command execution API, automated
  remediation, credential collection or remote telemetry in this release.

## Tests

```bash
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests -v
node --check script.js
node --test tests/frontend.test.cjs
```

Python unit/API tests cover counters, process identity, snapshot concurrency,
unavailable samples, loopback/Host restrictions and native helper error handling
with simulated data. Node.js tests cover missing values, duplicate samples,
collection timestamps, 64-bit thread IDs and permission cooldown.
The live native helper test requires macOS and the compiled helper; elsewhere
it is skipped. GitHub Actions checks Linux and macOS (native compilation on
macOS). These checks do not replace a long-duration macOS performance test.
`cpu_test.py` remains a manual CPU workload generator, not a unit test.

## Roadmap

- v0.3: persistent SQLite history, configurable retention and replay
- v0.4: advanced memory/VM region and network analysis
- v0.5: anomaly detection and correlated diagnostics
- v0.6: optional read-only AI diagnosis, bounded execution and audit records

Built as an independent learning and engineering project.
