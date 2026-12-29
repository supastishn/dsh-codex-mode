#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
export TERM=xterm-256color
export DSH_HOME=$(mktemp -d)
trap 'node -e "require(\"node:fs\").rmSync(process.env.DSH_HOME,{recursive:true,force:true})"' EXIT
profile="$DSH_HOME/profiles/web"
mkdir -p "$profile/node_modules/verify-mode" "$DSH_HOME/work"
ln -s "$PWD" "$profile/node_modules/dsh-codex-mode"
cat > "$profile/package.json" <<'JSON'
{"name":"dsh-profile-web","private":true,"dependencies":{"dsh-codex-mode":"link:./node_modules/dsh-codex-mode"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","dsh-codex-mode"]}}}
JSON
if [[ -f ../dsh-persistent-mode/package.json ]]; then
  ln -s "$PWD/../dsh-persistent-mode" "$profile/node_modules/dsh-persistent-mode"
  sed -i 's/"dsh-codex-mode"\]/"dsh-persistent-mode","dsh-codex-mode"]/;s/"dependencies":{/"dependencies":{"dsh-persistent-mode":"link:.\/node_modules\/dsh-persistent-mode",/' "$profile/package.json"
fi
echo '[]' > "$profile/cordis.yml"
echo '{"name":"verify-mode","version":"1.0.0","type":"module","main":"index.js"}' > "$profile/node_modules/verify-mode/package.json"
cp test/web-probe.js "$profile/node_modules/verify-mode/index.js"
cat > "$profile/cordis.patch.yml" <<'YAML'
- id: permission
  config:
    defaultPreset: danger-full-access
- id: session-title-llm
  disabled: true
- insert:
    - id: verify-mode
      name: verify-mode
YAML
cd "$DSH_HOME/work"
timeout -k 5s 150s dsh web --no-open --port 0 2>&1 | sed -u -E 's/token=[^ ]+/token=REDACTED/g' | tee "$DSH_HOME/smoke.log"
grep -q '^CODEX_SMOKE_OK' "$DSH_HOME/smoke.log"
