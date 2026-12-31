# Inside My Computer

A macOS system analysis tool built with C, Python, and JavaScript.

**Status: v0.3.0 Persistent Monitoring — experimental, local-only.**

## What it does

- System CPU and CPU per logical core; memory, swap, memory pressure, disk and network I/O
- Top 10 processes by CPU or RSS
- Process Inspector: CPU time, RSS, VMS, status and OS thread count
- Native macOS thread inspection using libproc, per-thread CPU and state timelines
- Bounded live history, server-side monotonic sampling timestamps, automatic recovery from transient sampling failures
- Local SQLite/WAL recording of system metrics, retention limits, historical charts and replay

## Architecture

```text
macOS / psutil
      |
      v
Single background sampler (system ~1s; processes ~2s)
      |                                    |
      v                                    v
Latest live snapshots             bounded history queue
      |                                    |
      |                             SQLite writer thread
      |                                    |
      v                                    v
FastAPI read-only API  <---------- SQLite / WAL
      |     ^
      |     C / libproc helper (selected PID on demand)
      v
JavaScript / Canvas: live monitor + historical replay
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
- Live charts retain up to 60 browser samples; closing or reloading loses those
  charts. The separate Recorded History panel reads saved system metrics from
  SQLite and survives closing the browser or restarting the server.
- Durable process/thread-specific history and anomaly detection are not implemented.

## Persistent monitoring (v0.3)

`python app.py` starts both live collection and the local history writer. On
macOS the database is stored outside the repository:

```text
~/Library/Application Support/Inside My Computer/history.sqlite3
```

The dedicated directory must be user-owned and mode 0700 (or more restrictive);
the database is created with mode 0600. A custom directory can be configured
with an environment variable. The application refuses a broadly accessible
directory/database or unsupported database schema, while live monitoring keeps
working. Linux development uses
`~/.local/share/inside-my-computer/history.sqlite3`.

### Recording and retention

Only system-wide CPU/RAM/swap percentages, memory pressure, disk and network
throughput and swap I/O are recorded. Process names/PIDs, command lines, thread
IDs, credentials and network destinations are not stored. Per-core history
remains live-only.

The writer runs separately from the sampler with a bounded 32-record queue and
a five-second retry delay after storage failures. If recording falls behind,
failed submissions are counted; no synthetic samples are backfilled.
Writes use SQLite WAL and FULL synchronous mode. A normal shutdown attempts to
flush queued records; abrupt termination or power loss can still lose samples.

| Environment variable | Default | Allowed |
|---|---:|---|
| `IMC_HISTORY_ENABLED` | 1 | 0 (disabled) or 1 |
| `IMC_HISTORY_DIR` | OS-specific path above | Dedicated private directory |
| `IMC_HISTORY_INTERVAL` | 5 | 1–300 seconds |
| `IMC_HISTORY_RETENTION_DAYS` | 7 | 1–30 days |
| `IMC_HISTORY_MAX_ROWS` | 150000 | 100–500000 |

The effective limit is whichever is reached first: age or maximum rows.
Pruning occurs at database initialization and after writes. The interval is a
minimum target, not a guaranteed schedule; samples can be missed during high
load, sleep, collection failures or writer backpressure. SQLite reuses freed
pages; pruning does not guarantee immediate file-size reduction. There is no
hard byte quota or secure erasure guarantee. System sleep or server shutdown
stops collection; browser closure does not. This is not a macOS LaunchAgent.

Example: record for up to 14 days, reducing the sampling rate to ten seconds:

```bash
IMC_HISTORY_RETENTION_DAYS=14 IMC_HISTORY_INTERVAL=10 python app.py
```

To stop storing new samples (without deleting existing data):

```bash
IMC_HISTORY_ENABLED=0 python app.py
```

The database uses ordinary SQLite, not application-level encryption. Use macOS
FileVault where appropriate; system-performance metadata may be sensitive.
Keep the directory private and do not upload it. The history database and its
sidecars are excluded from Git.

### Recorded History panel

Open **保存履歴を見る** from the dashboard. Choose 15 minutes to 30 days and
optionally set a local end time. Click **履歴を取得** to refresh the historical
view. Use the slider or replay button to inspect a time bucket. The storage
badge shows the actual recorder state; the count is refreshed periodically.

History queries return at most 720 time buckets (360 in this UI); each contains
a recorded sample count, mean of available numeric observations, CPU/RAM maxima,
and the highest observed Memory Pressure state. Empty buckets and unavailable
metrics are null/gaps, not zeros. Averages are not duration-weighted; maxima
cover sampled points, not exact unsampled peaks. Intervals use UTC Unix seconds
on disk and are displayed in the browser's local timezone. A process restart has
a distinct session ID, and wall-clock adjustments may affect grouping/retention.

Replay advances one bucket per 0.4 seconds; it is a visual replay of recorded
aggregates, not a reproduction of kernel timings.

### Read-only history API

- `GET /api/history/status`: recording state, configuration, row count, date
  bounds, dropped samples, and queued record count.
- `GET /api/history/system?seconds=3600&max_points=360`: bounded time-bucket
  aggregates; optional `end` is a Unix timestamp in seconds. Range 60 seconds
  to 30 days; 1–720 buckets. Returns 503 when storage is unavailable or too busy.
  Neither history API accepts write/delete commands or arbitrary file paths.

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
- History is stored locally; no history uploads, credentials, AI connection,
  arbitrary command execution API, automated remediation, or remote telemetry.

## Tests

```bash
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests -v
node --check script.js
node --check history.js
node --test tests/*.test.cjs
```

Python unit/API tests cover counters, process identity, snapshot concurrency,
unavailable samples, loopback/Host restrictions and native helper error handling
with simulated data. History tests cover persistence across app restarts,
private SQLite/WAL storage, allowlisted metrics, bounded ranges, nulls, peak
aggregation, retention/row cap, concurrent reads, storage failure recovery, and
queue backpressure. Node.js tests cover missing values, duplicate samples,
collection timestamps, 64-bit thread IDs, permission cooldown, chart gaps,
replay controls and no-data states.
The live native helper test requires macOS and the compiled helper; elsewhere
it is skipped. GitHub Actions checks Linux and macOS (native compilation on
macOS). These checks do not replace a long-duration macOS performance test.
`cpu_test.py` remains a manual CPU workload generator, not a unit test.

## Roadmap

- v0.3: persistent SQLite history, configurable retention and replay (implemented)
- v0.4: advanced memory/VM region and network analysis
- v0.5: anomaly detection and correlated diagnostics
- v0.6: optional read-only AI diagnosis, bounded execution and audit records

Built as an independent learning and engineering project.
