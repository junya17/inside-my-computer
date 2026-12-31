# Security policy — experimental local-only app

## Intended boundary

Run as a normal user on your own Mac. The supported launcher listens only on
127.0.0.1 and disables forwarded/proxy headers. Do not use a LAN binding,
reverse proxy, port forward, public tunnel or administrator privileges.
There is no account authentication: a local program (or another user with
local access) may be able to query the API. OS permission errors are expected
and must not be bypassed. This is not an endpoint protection product.

## Data and trust

- SQLite stores bounded aggregate system telemetry outside the repository.
  Process and endpoint observations are transient server/browser memory.
  No file/packet contents, command-line or environment scraping is intended.
- PID identity is PID + OS create time; observations can still be non-atomic.
- Native helpers are read-only, fixed executable paths, bounded invocation
  and output; they are not a security sandbox.
- Security Monitor and Growth Inspector signals are not malware or leak proof.
- AI analysis is explicit opt-in, same-origin, input/output bounded, no model
  actions. Aggregates only are sent to fixed loopback Ollama. Configure
  Ollama local-only yourself, and trust its binary/model configuration;
  the app cannot prove absence of Ollama forwarding or logging. AI text is
  untrusted and rendered as text. There is no generative command execution.
- Scripts and assets are local; CSP allows inline styles for chart layout
  but not inline scripts, eval, external connections, or embedding.
  Local apps, OS compromise, supply-chain vulnerabilities and denial of
  service from trusted local clients remain outside this boundary.

## Reporting

For a suspected vulnerability use GitHub's private vulnerability reporting
if enabled, or contact the maintainer privately to agree on a reporting
channel. Do not post sensitive process output, actual endpoints, secrets
or user data publicly. Provide version/commit, OS, sanitized reproduction,
impact and suggested mitigation. Do not test other people's devices.
This experimental project has no response-time or support guarantee.

Final v1.0 requires release qualification; see docs/RELEASE_CHECKLIST.md.
