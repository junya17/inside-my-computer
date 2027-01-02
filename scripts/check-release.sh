#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
PYTHON=${PYTHON:-python}
"$PYTHON" -m pip check
if [[ "$(uname -s)" == Darwin ]]; then
  for helper in threads regions fds syscalls; do
    [[ -x "native/libproc_${helper}_json" ]] || { echo "Build native helpers first (scripts/setup-macos.sh)." >&2; exit 1; }
  done
fi
"$PYTHON" -m unittest discover -s tests -v
for js in script history analysis process_tree syscall growth security_review timeline ai_analyzer process_workspace; do
  node --check "$js.js"
done
node --test tests/*.test.cjs
"$PYTHON" scripts/smoke_local.py --seconds 15
