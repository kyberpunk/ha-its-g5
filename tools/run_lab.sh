#!/usr/bin/env bash
# Start and test only the ITS-G5 Explorer Compose lab.
set -euo pipefail

cd "$(dirname "$0")/.."
compose=(docker compose --project-name its-g5-lab --file compose.lab.yaml)

wait_for_ha() {
  local url="http://127.0.0.1:${ITS_G5_HA_PORT:-18123}"
  for ((attempt=0; attempt<90; attempt++)); do
    if curl --silent --fail "$url/auth/providers" >/dev/null       || curl --silent --fail "$url/api/onboarding" >/dev/null; then
      return
    fi
    sleep 1
  done
  "${compose[@]}" logs --tail=80 ha
  return 1
}

"${compose[@]}" up -d broker
"${compose[@]}" run --no-deps --rm -T --entrypoint sh ha -c \
  'test -f /config/configuration.yaml || cp /lab/tools/ha.lab.yaml /config/configuration.yaml'
"${compose[@]}" up -d --force-recreate ha
wait_for_ha
"${compose[@]}" exec -T ha python /lab/tests/lab_smoke.py
"${compose[@]}" stop ha
"${compose[@]}" run --no-deps --rm -T --entrypoint python ha /lab/tests/lab_smoke.py --stage-old-ivim
"${compose[@]}" start ha
wait_for_ha
"${compose[@]}" exec -T ha python /lab/tests/lab_smoke.py --check-restart
"${compose[@]}" stop broker
trap '"${compose[@]}" start broker >/dev/null' EXIT
"${compose[@]}" exec -T ha python /lab/tests/lab_smoke.py --broker-state down
"${compose[@]}" start broker
trap - EXIT
"${compose[@]}" exec -T ha python /lab/tests/lab_smoke.py --broker-state up
