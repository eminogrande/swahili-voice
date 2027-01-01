#!/usr/bin/env bash
# Deploy the current checkout to /srv/swahili-voice and restart the relay.
# Idempotent: syncs git-tracked files, installs prod deps, restarts, smoke-checks.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="/srv/swahili-voice"
SERVICE="swahili-relay"
URL="https://swahili.178.105.82.203.sslip.io/"

mkdir -p "$TARGET"

# Sync tracked files only. Preserve .git and node_modules (both excluded).
git -C "$REPO_DIR" ls-files -z \
  | rsync -a --delete --from0 --files-from=- \
      --exclude '.git' --exclude 'node_modules' \
      "$REPO_DIR/" "$TARGET/"

cd "$TARGET"
if [[ -f package-lock.json ]]; then
  npm ci --omit=dev
else
  npm install --omit=dev
fi

systemctl restart "$SERVICE"

# Wait briefly for the restarted relay to answer.
code="000"
for _ in $(seq 1 20); do
  code="$(curl -sS -o /dev/null -w '%{http_code}' "$URL" || true)"
  if [[ "$code" == "200" ]]; then break; fi
  sleep 0.5
done

echo "Deployed $REPO_DIR -> $TARGET"
echo "URL: $URL"
echo "Smoke check: HTTP $code"
if [[ "$code" != "200" ]]; then
  echo "deploy: smoke check failed (HTTP $code)" >&2
  exit 1
fi
