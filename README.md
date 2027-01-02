# Inside My Computer

A macOS system analysis tool built with C, Python, and JavaScript.

**Status: v1.0.0rc1 — release candidate, experimental, local-only.**

## What it does

- System CPU and CPU per logical core; memory, swap, memory pressure, disk and network I/O
- Top 10 processes by CPU or RSS
- Searchable process tree, PPID relationships and bounded observed lifecycle events
- Process Inspector: CPU time, RSS, VMS, status and OS thread count
- Native macOS thread inspection using libproc, per-thread CPU and state timelines
- Selected-process VM region metadata, permission breakdown and page statistics
- Selected-process IPv4/IPv6 TCP/UDP sockets with local/remote endpoints and state
- Bounded live history, server-side monotonic sampling timestamps, automatic recovery from transient sampling failures
- Local SQLite/WAL recording of system metrics, retention limits, historical charts and replay
- FD metadata, Mach/Unix aggregate counters, resource growth candidates and security review signals
- Shared-time-axis event timeline and opt-in local Ollama analysis of anonymized aggregates

## Architecture

```text
macOS / psutil
      |
      v
Single background sampler (system ~1s; top processes ~2s; process tree ~3s)
      |                                    |
      v                                    v
Latest live snapshots             bounded history queue
      |                                    |
      |                             SQLite writer thread
      |                                    |
      v                                    v
FastAPI read-only API  <---------- SQLite / WAL
      |     ^
      |     C / libproc helpers + psutil socket helper (selected PID on demand)
      v
JavaScript / Canvas: live monitor + historical replay + review + optional local AI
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

From the repository root, use `bash scripts/setup-macos.sh` (normal user,
Python 3.12+, Clang), or follow these explicit steps:

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
clang -std=c11 -Wall -Wextra native/libproc_threads_json.c -o native/libproc_threads_json
clang -std=c11 -Wall -Wextra native/libproc_regions_json.c -o native/libproc_regions_json
clang -std=c11 -Wall -Wextra native/libproc_fds_json.c -o native/libproc_fds_json
clang -std=c11 -Wall -Wextra native/libproc_syscalls_json.c -o native/libproc_syscalls_json
python app.py
```

Open **http://127.0.0.1:8000**. Press Ctrl+C in the terminal to stop both the
server and sampler. Rebuild the native helper after updating the source (v0.2
distinguishes helper permission errors, missing processes and other failures).
If a helper cannot be built, the main metrics remain available but the relevant
native Thread or Memory Map Inspector is unavailable.

Use the provided single-worker launcher; do not run multiple Uvicorn workers.

## Process Workspace (2.0 Phase 1 experimental)

The Process Workspace appears below Top Processes. Choose a process in the
existing list, by PID, or in Process Tree; the center shows its selected
identity and the cards open the existing CPU, Thread, Memory Map, FD,
Network, System Call, Resource Growth and relationship inspectors. Use the
return link in each inspector to move back to the workspace.

The overview reuses verified detail samples and existing on-demand observations.
It does not add any collection requests, polling loops, storage, or native
permissions. A warm-up CPU sample, unavailable measurement, or busy on-demand
query is not zero. Detail cards indicate browser receipt time (the detail API
provides a monotonic timestamp, not wall time); manual observations use the
API-reported observation time. Memory shows process RSS alongside the last
observed VM region page count, not a total mapping count. FD truncation is a
lower bound, socket records are OS-reported, and system-call rates are interval
averages. Resource Growth remains a heuristic, never a confirmed leak.
The cards are not an atomic snapshot; the lines represent navigation
relationships, not causation. Expensive collection or optional 5-second
recording is still initiated only in the corresponding Inspector.

Changing process identity (PID and creation time), ending the process, or
encountering a failed detail request clears the relevant view; stale results
cannot be attributed to another selection. This is an experimental layer on the
v1.0.0rc1 prerequisite. The v1.0 Mac manual acceptance, long-duration run and
release approval remain separate work; this is not a final 2.0 release.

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
- Process lifecycle events are in-memory observations, not durable process/thread-specific
  history or exact kernel events. Review candidates are heuristic, not proof of an anomaly.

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

Open **保存履歴を見る** from the dashboard. Choose 1 minute to 30 days and
optionally set a local end time. Click **履歴を取得** to refresh the historical
view. Use the slider or replay button to inspect a time bucket. The storage
badge shows the actual recorder state; the count is refreshed periodically.

History queries return at most 720 time buckets (360 in this UI). The bucket
width is at least the configured recording interval (v0.4); slight scheduling
delays can still produce genuine empty buckets. Each contains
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

## Memory & Network Analysis (v0.4)

Choose a row in Top Processes, or enter a PID using **PID指定**.
**監視サーバー自身** selects the running FastAPI process, which is a convenient
first inspection target. Then use the Memory Map or Network Inspector links.
The inspectors collect only after clicking the corresponding acquisition
button; a process selection alone does not trigger the new expensive queries.

### Memory Map Inspector

- The C helper calls macOS libproc `PROC_PIDREGIONINFO` with a validated PID
  and virtual address cursor. It collects region metadata only: start and
  exclusive end, mapped size, current and maximum R/W/X protection, OS VM tag
  and share mode, resident, dirty, swapped-out, private and shared page counts.
- The page contains up to 128 regions in address order (API maximum 512).
  **次へ** continues at the returned cursor and **前へ** re-queries the previous
  cursor. The map can change between calls or during a page; this is not an
  atomic dump. The address-order strip omits unmapped gaps; its widths are
  proportional only to the observed mapped sizes. The permission chart and
  totals are for the current page, not the entire process.
- 64-bit addresses and byte lengths are decimal/hex strings on the wire to
  preserve precision. Current R/W/X protection is distinct from maximum
  allowed protection. A W+X mapping is not by itself proof of a vulnerability.
  VM tag numbers and share-mode values are OS-reported (unknown modes are
  preserved); the page counts can duplicate shared physical pages. The host
  page size is reported separately; it is not assumed to be the target
  mapping's page size. Swapped-out pages are an OS counter, not proof of
  physical disk writes.
- No memory contents, memory modification, task attachment, file paths or
  privilege elevation. Enumeration is limited, can be incomplete, and may be
  denied by macOS. Do not run as root to bypass restrictions.

### Network Inspector

A separate timeout-bounded Python subprocess uses `psutil.Process.net_connections(kind="inet")`
to report IPv4/IPv6 TCP and UDP socket metadata. It reports the OS-visible
local/remote endpoints, protocol, TCP state, and FD where available. The API
returns up to 512 socket records and marks a partial list; the OS may omit
records or deny access. An empty list means no sockets were reported, not proof
of no network activity. UNIX sockets are excluded. No reverse DNS lookups,
connections to those endpoints, packet capture, or content inspection.

**This version does not measure per-process transferred bytes or throughput.**
The existing live Network I/O and recorded I/O remain whole-system counters.
Address/port information is sensitive; the two inspectors do not persist
process-level observations in SQLite and responses are not cached.

### Read-only analysis APIs

- `GET /api/processes/{pid}/regions?create_time=...&cursor=0x0&limit=128`
  returns mapped regions, page-only totals and a continuation cursor or an
  explicit stop reason. Pass a cursor returned by the previous page.
- `GET /api/processes/{pid}/network?create_time=...` returns current socket
  metadata and a flag indicating byte counters are unavailable.
- Both require the creation timestamp from the process list or detail API.
  The backend verifies PID identity before and after the helper invocation.
  A changed identity returns 409, a missing process 404, restricted access
  403, missing/busy helper 503, timeout 504. A failed query is not a zero
  observation. Two concurrent analysis subprocesses are allowed with a
  five-second timeout per subprocess.

Implementation references: Apple XNU
[proc_info.h](https://github.com/apple/darwin-xnu/blob/main/bsd/sys/proc_info.h),
[proc_info.c](https://github.com/apple/darwin-xnu/blob/main/bsd/kern/proc_info.c),
and [psutil documentation](https://psutil.readthedocs.io/stable/).

## Process Tree & Lifecycle (v0.5)

The process inventory is collected by the existing single background sampler
approximately every three seconds. It continues collecting when the browser is
closed or the panel is paused. The browser reads the same snapshot across tabs;
refreshes do not trigger extra OS enumeration. Search by name or PID, expand or
collapse branches, page through 100 visible rows, and select a readable process
for the existing inspectors.

**v0.5.1 Relationship Map:** an interactive parent/center/child/grandchild
diagram built from the exact same defensive forest as the table. Select any
readable node to move the center, or use the table's 図 button to jump directly
to it. A separate 中心を解析 button sends the verified center to the existing
inspector. The diagram starts from the selected process (if available), otherwise
a readable root (prefer PID 1). Up to four direct children per page and two
grandchildren per visible branch keep the view legible; counts show the number
of linked children, and clicking a branch reveals its full paginated child list.
The layout stacks branches on small screens. The current center is identified
by PID plus creation time; if it disappears, becomes unreadable or is reused,
the diagram reports that rather than silently retargeting. The graph is local
presentation only; no additional process collection or API fields are needed. The tree uses reported PPID as an **observed** link,
not proof of an atomic parent/child relationship. Missing/unknown parents,
self-links, newer parent identities and cycles are conservatively separated
into roots; a genuine reparented process may therefore appear as a root.

- Each listed PID is retained even if metadata is denied or the process exits
  during collection. Identity is checked before/after reading metadata.
  Partial fields remain unknown; they never become zero data.
- The first successful scan is a baseline, not a batch of birth events.
  Subsequent complete listings report PID appearances/disappearances.
  A changed verified creation timestamp for a previously present PID reports
  reuse, even across temporary metadata gaps. Unknown identity transitions
  alone do not create an event.
- These are **sampling differences**, not continuous kernel notifications:
  short-lived processes between scans, or PID reuse when identity is
  unreadable, may be missed. The detection timestamp is scan completion;
  the observation gap uses a monotonic clock. Slow/failed scans widen the
  gap; a failed or oversized scan does not advance the comparison baseline.
  The inventory is capped at 8192 PIDs; exceeding it produces unavailable
  data rather than false disappearance events.
- The latest 500 events and lifetime-of-server counts are retained in RAM,
  with eviction count shown. They reset on server restart; the v0.3 SQLite
  system history is unchanged. The display has a pause switch for reviewing
  a stable snapshot and a manual refresh.
- Only PID, PPID, process name and creation timestamp are exposed for the
  inventory. No command-line, environment or file-path fields are returned
  or stored; psutil's name resolution may internally consult the executable
  name from argv. This is read-only and requires no privilege escalation.
- `GET /api/process-tree` returns the sampled inventory, time/gap metadata,
  event counts and recent events. It follows the same loopback/no-store and
  stale sample protections as the system API.

### Manual validation on macOS

1. Launch the dashboard normally, open Process Tree and search for the Python
   monitoring process. Click 図 and check the parent and child nodes. Click a
   linked node to recenter and use 中心を解析 to select it for inspection.
2. In a second Terminal tab run `sleep 30`. Wait one or more inventory scans,
   search for `sleep`, and check the appearance event and parent shell.
3. Interrupt your own sleep command with Ctrl+C and wait for the next scan.
   Check for the PID disappearance. Other ordinary OS process changes may
   appear concurrently. This test demonstrates observation, not exact timing.

## File Descriptor Inspector (v0.6)

Select a process and click **FDを取得**. The macOS native helper calls only
`proc_pidinfo(..., PROC_PIDLISTFDS, ...)` to enumerate FD numbers and kernel
type codes. It uses a fixed 4096-entry buffer and the shared analysis helper
timeout (5 seconds) and concurrency cap (2). A full buffer reports a lower
bound and an unknown total; no retries or privilege escalation. No
`proc_pidfdinfo`, pathname lookup, target-file open, file contents, environment,
arguments, socket payloads or credentials are requested. Unknown type codes
remain UNKNOWN. VNODE is a broad type (not necessarily a regular file); the
stdin/stdout/stderr labels are conventional slots, not asserted destinations.
The type counts describe returned records, not all resources or a process's
RLIMIT_NOFILE; the resource limit itself is not queried.

- `GET /api/processes/{pid}/fds?create_time=...` verifies identity before and
  after, returns allowlisted fields only and no process name. Existing loopback,
  Host and no-store protections apply. Missing helper, denied access, process
  exit/reuse, timeouts and malformed output are explicitly unavailable, not zero.
- Filter by type; display 128 records per page. For a socket FD, 通信照合
  selects its number in Network Inspector and requests a fresh INET snapshot.
  FD numbers may be reused even inside one process; separate observations are
  not proof of the same underlying object. UNIX sockets and missing/truncated
  network records may not match. No network endpoints enter FD history.
- Manual observations and optional five-second recording retain only time,
  FD total and VNODE/socket/pipe aggregate counts (120 points) in browser RAM.
  Failed or capped samples have null counts; recording stops on failure,
  pauses while the tab is hidden and resets on process selection/reload.
  The bar sequence uses sample index, not a continuous time axis.
  No SQLite, localStorage, export, server-side FD history or cloud transmission;
  existing system-metric SQLite persistence remains unchanged. An increasing
  count is an investigation signal, not a confirmed FD leak.

Manual validation: choose the monitoring server itself, fetch FDs and compare
TCP socket rows via 通信照合. Start five-second recording; observe normal changes
while accessing the dashboard. No elevated permissions needed. For a controlled
test the macOS CI opens its own temporary file, pipe and socket and verifies
their FD type codes without reading any contents. Linux runs parser/API/frontend
tests, but cannot run the macOS helper.

Reference: Apple XNU [proc_info.h](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/proc_info.h)
and [libproc.c](https://github.com/apple-oss-distributions/xnu/blob/main/libsyscall/wrappers/libproc/libproc.c).

## Local security boundary

- The launcher binds to IPv4 loopback (`127.0.0.1`) and disables proxy headers.
  The app rejects non-loopback clients and unexpected Host headers (a defense
  against browser DNS rebinding). API responses are marked `Cache-Control:
  no-store`; cross-origin access is not enabled.
- Native helpers receive validated integers/address cursors only; they run without a
  shell and with five-second timeouts. At most two thread-helper and two
  analysis-helper invocations can run concurrently.
  Thread permission-denied polling cools down for 30 seconds; the VM and
  network inspectors are manual, not continuously polled.
- Run as a normal user, not root. macOS may restrict information about other
  processes. Process metadata is sensitive. Neither authentication nor a
  privilege separation/sandbox for the native helper is implemented; local
  processes can query the API. Do not expose it on a LAN, use a reverse proxy,
  or open it to the Internet.
- History stays local. Optional AI analysis sends only previewed aggregate data to
  fixed loopback Ollama after explicit consent; no cloud integration, arbitrary
  command execution API, automated remediation, or remote telemetry.

## Tests

```bash
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests -v
node --check script.js
node --check history.js
node --check analysis.js
node --check process_tree.js
node --test tests/*.test.cjs
```

Python unit/API tests cover counters, process identity, snapshot concurrency,
unavailable samples, loopback/Host restrictions and native helper error handling
with simulated data. History tests cover persistence across app restarts,
private SQLite/WAL storage, allowlisted metrics, bounded ranges, nulls, peak
aggregation, retention/row cap, concurrent reads, storage failure recovery, and
queue backpressure. Node.js tests cover missing values, duplicate samples,
collection timestamps, 64-bit thread IDs, permission cooldown, chart gaps,
replay controls and no-data states. Analysis tests exercise exact addresses,
region validation and pagination, PID identity, error/permission handling,
bounded socket output, a live local listener, and stale frontend responses.
Process tree tests cover real child creation/disappearance, partial metadata,
PID reuse across observation gaps, bounded retention, API snapshot reuse,
search/ancestor visibility, cycle defense and stale selections.
The live native helper tests require macOS and the compiled helpers; elsewhere
they are skipped. GitHub Actions checks Linux and macOS (native compilation on
macOS). These checks do not replace a long-duration macOS performance test.
`cpu_test.py` remains a manual CPU workload generator, not a unit test.

## Roadmap

- v0.3: persistent SQLite history, configurable retention and replay (implemented)
- v0.4: VM region metadata and per-process socket inspection (implemented; per-process throughput deferred)
- v0.5: process tree and observed lifecycle events (implemented)
- v0.6: FD metadata and aggregate count history (implemented)
- v0.7: aggregate Mach/Unix system-call counters and rate chart (implemented)
- v0.8: RSS and FD sustained-growth candidates (implemented)
- v0.9: local process and network review signals (implemented)
- v0.10: shared-time-axis event and system history review (implemented)
- v0.11: opt-in local AI hypotheses from anonymized timeline aggregates (implemented)
- v1.0.0rc1: release checks, local browser security headers, setup and manual qualification (implemented; final release pending)

Built as an independent learning and engineering project.


## System Call Inspector (v0.7)

Select a PID (or the monitoring server itself), then click カウンターを取得.
Start 5秒観測 for an optional 5-second sampling cadence. Mach and Unix
cumulative counters and interval-average rates are shown separately.
The first observation is a baseline; a second successful observation gives
a rate. The horizontal axis is observation order, not uniform elapsed time.

- Read-only endpoint: GET /api/processes/{pid}/syscalls?create_time=...
  calls macOS libproc PROC_PIDTASKINFO; exposes only PID, creation time,
  observation timestamps, 32-bit Mach/Unix counters and width metadata.
  The native helper prints no other task-info fields.
- The OS ABI represents these counts as signed 32-bit fields; the helper
  preserves their bits as unsigned values. A decrease, nonpositive elapsed
  time or different process identity makes the interval unavailable. Multiple
  wraps between samples cannot be detected. The counters are OS-reported,
  not a guarantee of complete syscall accounting.
- Rate = counter difference / elapsed monotonic seconds (midpoint estimate
  of helper execution, not exact syscall time). A successful zero rate is
  distinct from an unavailable interval.
- PID + creation time checked before and after collection; helper timeout
  5 seconds; shared maximum 2 concurrent analysis helpers. Permission
  errors and unsupported platforms fail closed; no sudo, tracing, task
  port, SIP changes, syscall names, arguments, return values or contents.
- History is capped at 120 observations in browser RAM. No automatic
  collection until enabled; polling stops on hidden tab, errors, target
  changes, and clearing. No SQLite, persistent browser storage, or export.
  Watching the monitoring server includes its own monitoring overhead.
- This is an aggregate activity indicator, not a syscall trace or a
  security diagnosis.

Apple XNU source: [proc_info.h](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/proc_info.h)
and [bsd_kern.c](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/bsd_kern.c).

Manual check: build the helper, select the server, collect twice or enable
5-second observation; verify the rate chart, clear history and switch PID.
On macOS the native test creates controlled local pipe I/O in its own
process; Linux runs parser, identity, error and frontend tests only.

## Resource Growth Inspector (v0.8)

Choose one process, then enable **5秒観測**. Two independently timed trends
show resident memory (RSS) and observed FD count; virtual size (VMS) is
context only. This feature detects sustained increases, not confirmed leaks.

- GET /api/processes/{pid}/growth?create_time=... returns RSS/VMS bytes
  and FD count only (no descriptor rows, paths, names, data or endpoints).
  Uses the existing bounded FD helper; unsupported, restricted, failed,
  timed-out and truncated results are not treated as zero. Memory remains
  separately available if FD enumeration fails. PID and creation time
  checked before/after. No root, external calls or process mutation.
- Opt-in 5-second polling; only the newest 120 aggregate points in browser
  RAM. Stop on tab hiding, selected process change, clearing, fatal error
  or explicit stop. A missing metric resets only its own trend; gaps over
  15 seconds and non-increasing timestamps split the observation window.
- Evaluate at most 12 consecutive valid samples spanning at least 30 s
  with at least 7 observations. Difference = median(last 3) - median(first 3).
  Candidate when RSS grows by at least 16 MiB or FD grows by at least 8,
  with at least 3 increasing intervals and at least 80% nondecreasing
  intervals for that metric. No result means insufficient evidence or
  no match to this rule, not proof of a leak-free process.
- These experimental thresholds are heuristics, not a learned baseline.
  Normal caching, load, allocator retention, memory compression, FD churn
  and sampling cadence can cause false positives or false negatives.
  No threat classification, alert escalation or automatic remediation.
- Charts are independent zero-based scales, in observation order.
  No persistent history, no export, no input contents, no AI.

Manual test: in another terminal run `python examples/growth_demo.py`.
Select its printed PID and start observation during the initial 15-second
wait. The demo touches at most 40 MiB of buffers and opens at most 20 pipe
FDs, holds them briefly, then closes/releases them and exits. Ctrl+C also
cleans up. It intentionally holds resources temporarily, not a real leak.
Check sustained-growth candidates, stop/clear, and switch processes.

## Security Monitor (v0.9)

Two independent opt-in 5-second observers: all process inventory metadata
(reuses the existing cached process tree; no additional system scan),
and network metadata for the selected verified PID only. Initial observation
is the reference, not an alert. Subsequent consecutive observations produce
explainable review signals:

| Signal | Meaning |
| --- | --- |
| New process / PID reuse | Informational appearance of verified identity, not proof of launch |
| Name change / PPID change | Review candidate for the same verified process; normal exec/reparenting is possible |
| New globally classified remote endpoint | Review candidate, observed established TCP or UDP remote endpoint; no direction or reputation inferred |
| New non-loopback TCP listener | Review candidate, includes wildcard bind; not proof of reachability or firewall exposure |

The current network table shows qualifying endpoints even on the initial
or partial snapshot. GET /api/processes/{pid}/review-network?create_time=...
uses the existing permission-respecting bounded socket helper, validates
PID + creation time twice, then deduplicates endpoint metadata (no FD,
packet contents, DNS, IP enrichment, or outbound requests). Address scope
uses Python ipaddress classification, with special handling of
IPv4-mapped IPv6, multicast, wildcard, loopback and link-local addresses.
Globally classified does not mean reachable, malicious or foreign.

A partial/truncated network observation resets the comparison; stale gaps
over 15 seconds, non-increasing timestamps, failures, hiding the tab and
stopping break continuity. Duplicate cached process samples are ignored.
Unknown process identity/name/parent are not treated as a change.
Process metadata is non-atomic and can miss short-lived processes. A newly
observed endpoint is relative to the immediately preceding complete
snapshot, not a historical reputation claim. The last 200 events and
current reference snapshots live only in browser RAM, no SQLite or export;
changing selection removes old network events. No automatic blocking,
process termination, security verdict, or root privileges.

Manual check: turn on process observation, then open and close Terminal
or a local application; verify new-process observations without an alarm.
Select the monitoring server (loopback listener should not count), then
a browser you already use and turn on network observation; initial
existing global remotes are context, subsequent endpoint changes are
review candidates. Do not open unknown endpoints just to generate events.

## Event Timeline (v0.10)

Open Event Timeline and choose 5 minutes, 15 minutes, 1 hour or 24 hours,
with optional explicit ending time. Press **時間軸を取得**. The snapshot
combines four existing observation sources without new server collection
or a database schema change:

- System CPU/RAM averages and network RX/TX rates: existing SQLite history
  endpoint, at most 360 buckets. Disk rates and sample count are displayed
  in cursor detail. Blank means no measurement, not zero; no interpolation
  across missing buckets. History failure leaves the event lanes usable.
- Process lifecycle: up to 500 existing server-memory events (appearance,
  disappearance, PID replacement); all use observation timestamps.
- Security Monitor: up to 200 existing browser-memory observations, only
  review candidates on the timeline to avoid duplicating lifecycle
  appearance/PID reuse records. Exact endpoint metadata is visible locally
  as in Security Monitor, never persisted.
- Resource Growth Inspector: up to 120 browser-memory transitions into
  candidate state with PID + creation time, observed wall-clock time,
  metric, median difference and window span. Consecutive candidate samples
  do not create duplicate events; a gap breaks the active state. Detection
  time is not the estimated start of growth.

Click an event's 時刻へ action, chart or slider to inspect its containing
half-open interval [start,end). The chart aligns event markers to actual
reported observation wall time, while averages are drawn at bucket
midpoints. Use Play for 0.4-second-per-bucket browsing, not real-time
recreation. Table is paginated (50 rows); maximum event inputs are bounded
at 820. Events without a persistent metric sample still appear.

Sources are explicitly distinguished: SQLite vs server RAM vs browser RAM.
The snapshot is frozen until manually refreshed, and clears when the
selected target changes or source history is cleared, so stale private
endpoint copies do not remain in the panel. Browser refresh loses browser
events, and server restart loses lifecycle events. Clock changes, retention
limits, polling, permissions and asynchronous observations can obscure or
misalign temporal relationships; coincidence does not establish causality.
Empty event intervals do not prove inactivity. No event database, export,
AI diagnosis, process control or external calls in this release.

## AI Analyzer (v0.11)

Optional local Ollama inference, not required for monitoring. It is disabled
until you load Event Timeline, choose a bucket, preview the anonymized
aggregate JSON, select an installed model, and explicitly consent.

1. Confirm your Ollama server uses the local-only setting. Official
   instructions: https://docs.ollama.com/faq (set
   `disable_ollama_cloud: true` in Ollama server configuration, or
   `OLLAMA_NO_CLOUD=1` in its environment, then restart Ollama and verify
   its logs). Inside My Computer does not change or independently verify
   Ollama's configuration.
2. Make sure Ollama is running on IPv4 loopback port 11434 and a supported
   local model is installed (`qwen2.5:3b`, `qwen2.5-coder:3b`, or
   `llama3.2:3b`). No model is downloaded or pulled by the app.
3. Load the Timeline, select a bucket and click **選択区間の集計を確認**.
   Review the exact JSON, tick the local-only/consent checkbox, then
   **ローカルAIで分析**. Changing target, cursor, model or clearing history
   invalidates a preview and discards late UI responses. Reconfirm each call.

Only up to five relative buckets (selected +/-2), their duration, sample
counts, CPU/RAM and system I/O averages, and enumerated observation counts
are sent. No absolute timestamps, PID, names, addresses, file content,
path, environment, payloads, or event evidence text. Unavailable metrics
are null; zero observed events does not imply no activity. Browser-supplied
aggregates are not authenticated kernel evidence.

The POST endpoint requires same-origin Origin and a custom intent header,
JSON, bounded 16 KiB input and strict schema. It rejects unknown fields
without echoing them. One subprocess slot, 60-second hard child timeout,
fixed GET /api/tags and POST /api/chat on 127.0.0.1:11434, no proxy,
redirect, model download, cloud URL, or API key. Known local model names
and nonempty installed model metadata are checked; a compromised or
misconfigured Ollama server cannot be made trustworthy by these checks.
Use the official local-only configuration, not merely the loopback URL.
No actual Ollama model inference is required for automated tests.

The response is bounded and validated against a structured schema
(https://docs.ollama.com/capabilities/structured-outputs), including
relative evidence references. The UI displays the original aggregate rows separately
from AI-generated hypotheses, with missing values distinct from zero. Duplicate
categories/checks are collapsed without merging unrelated evidence references.
A conservative category gate checks cited buckets: FD/RSS growth markers,
RAM rise of at least 5 percentage points, CPU at least 80% or a rise of 20
percentage points, observed network activity or process changes as applicable.
These are eligibility checks, not anomaly thresholds or causal validation.
Unsupported categories are shown as insufficient evidence; lifecycle changes
may be normal starts/exits. The model's free-text summary and supported
explanations remain unverified; confidence labels are not calibrated.
Only low/medium-confidence hypotheses
and fixed read-only UI checks are accepted. Free-text explanations are
untrusted, rendered as text, never executed and never used as commands.
A model may hallucinate or give invalid JSON; errors are explicit. Use
observed evidence and human review, not AI conclusions, for diagnosis.
No new persistence, export or model calls in the background. No guarantee
that Ollama itself does not log; follow its own configuration.


## v1.0 release candidate

This is not a final security certification or production release. The
release candidate adds first-party-only scripts, a restrictive content
security policy (inline styles are retained for charts), anti-framing,
same-origin request and resource protections, no-store API responses
(including rejected requests), and no CDN-backed API docs UI. The raw
OpenAPI schema remains available locally at /openapi.json. The app is
not an authentication boundary against other local programs.

- Read [SECURITY.md](SECURITY.md) for the threat model and responsible reporting.
- Read [CHANGELOG.md](CHANGELOG.md) and [release qualification](docs/RELEASE_CHECKLIST.md).
- Run `bash scripts/check-release.sh` after installing development dependencies.
- Run `python scripts/smoke_local.py --seconds 15` for a temporary,
  loopback-only two-client API/history smoke test; it does not invoke AI.
  It reports observed server RSS, not a leak verdict or a long-run benchmark.
- Final release requires macOS native/visual checks, real local Ollama
  inference, longer-term stability and dependency advisory review.
  No tag, release, or merge is implied by this candidate.
