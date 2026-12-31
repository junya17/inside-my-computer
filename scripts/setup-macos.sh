#!/usr/bin/env bash
# Run explicitly from a normal account; no sudo or model downloads.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin ]]; then
  echo "This setup script requires macOS." >&2
  exit 1
fi
if [[ "$(id -u)" == 0 ]]; then
  echo "Run from a normal user account, not root." >&2
  exit 1
fi
python3 -c 'import sys; assert sys.version_info >= (3,12), "Python 3.12+ required"'
command -v clang >/dev/null || { echo "Install Xcode Command Line Tools first." >&2; exit 1; }
if [[ ! -d .venv ]]; then
  python3 -m venv .venv
fi
.venv/bin/python -c 'import sys; assert sys.version_info >= (3,12), "Recreate the venv with Python 3.12+"'
.venv/bin/python -m pip install -r requirements.txt
tmp=$(mktemp -d native/.build.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
for helper in threads regions fds syscalls; do
  clang -std=c11 -Wall -Wextra -Werror "native/libproc_${helper}_json.c" -o "$tmp/libproc_${helper}_json"
done
for helper in threads regions fds syscalls; do
  mv "$tmp/libproc_${helper}_json" "native/libproc_${helper}_json"
done
echo "Setup complete. Run: .venv/bin/python app.py"
