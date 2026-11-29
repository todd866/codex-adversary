#!/usr/bin/env bash
# Run the same verification as the optional hosted workflow.
set -euo pipefail
cd "$(dirname "$0")/.."

for f in bin/codex-adversary.sh install.sh uninstall.sh test/run.sh; do
  bash -n "$f"
done
shellcheck -S warning bin/codex-adversary.sh install.sh uninstall.sh test/run.sh
./test/run.sh
