#!/usr/bin/env bash
# Complete onboarding metadata for the disposable lab without enabling optional services.
set -euo pipefail

cd "$(dirname "$0")/.."
compose=(docker compose --project-name its-g5-lab --file compose.lab.yaml)
"${compose[@]}" stop ha
"${compose[@]}" run --no-deps --rm -T --entrypoint python ha - <<'PY'
import json
from pathlib import Path

session = Path("/config/.its_g5_lab_session.json")
if not session.is_file():
    raise SystemExit("Run the Docker smoke test to create the lab account first.")
path = Path("/config/.storage/onboarding")
data = json.loads(path.read_text())
assert data["key"] == "onboarding" and "user" in data["data"]["done"]
data["data"]["done"] = ["user", "core_config", "analytics", "integration"]
temp = path.with_suffix(".lab-new")
temp.write_text(json.dumps(data))
temp.replace(path)
PY
"${compose[@]}" up -d ha
