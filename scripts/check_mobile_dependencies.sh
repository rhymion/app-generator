#!/bin/bash
# Says whether the package versions of the generated Expo app are the set Expo recommends (Issue #1603).
#
# Usage: npm run check:mobile-dependencies
#
# Renders code_generator/templates/mobile/package.json.jinja2 with every optional package switched on,
# installs it in a temporary folder and runs `npx expo install --check`. Exit 0: no mismatch. Expo changes
# its recommendation without a change here, so this is a scheduled job and not a gate step
# (.github/workflows/mobile-dependencies.yml). Needs network access.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

(cd "$ROOT/code_generator" && python3 - "$WORK" <<'PY'
import sys
from pathlib import Path

import mobile_release
from generate import _make_env, _render

work = Path(sys.argv[1])
flags = ('has_dev_client', 'has_updates', 'has_splash', 'has_attachment', 'has_bridge_attachment', 'has_payment')
(work / 'package.json').write_text(
    _render(_make_env(), 'mobile/package.json.jinja2', {'app_slug': 'dependency-check', **dict.fromkeys(flags, True)}))
(work / 'app.json').write_text(mobile_release.dump(mobile_release.build_app_json({'enabled': True})))
PY
)

cd "$WORK"
npm install --ignore-scripts --no-audit --no-fund
if ! CI=1 npx expo install --check; then
  echo "The versions in code_generator/templates/mobile/package.json.jinja2 differ from what Expo recommends." >&2
  echo "Raise the whole set together; see docs/knowledge/mobile-app.md (\"Package versions\")." >&2
  exit 1
fi
