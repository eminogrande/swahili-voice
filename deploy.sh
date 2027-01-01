#!/usr/bin/env bash
# Deploy the current checkout to /srv/swahili-voice and restart the relay.
# Idempotent: syncs git-tracked files, installs prod deps, restarts, smoke-checks.
# Usage: ./deploy.sh [--allow-untracked]
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="/srv/swahili-voice"
SERVICE="swahili-relay"
URL="https://swahili.178.105.82.203.sslip.io/"

ALLOW_UNTRACKED=0
for arg in "$@"; do
  case "$arg" in
    --allow-untracked) ALLOW_UNTRACKED=1 ;;
    *) echo "deploy: unknown argument: $arg (only --allow-untracked is supported)" >&2; exit 1 ;;
  esac
done

# Issue #12 guard: only git-tracked files are synced, so an untracked file under
# public/ or server/ would silently be MISSING live (e.g. a new module 404s the
# shell). Refuse by default; --allow-untracked warns and continues deliberately.
UNTRACKED="$(git -C "$REPO_DIR" status --porcelain -- public server | grep '^??' || true)"
if [[ -n "$UNTRACKED" ]]; then
  echo "deploy: untracked files under public/ or server/:" >&2
  echo "$UNTRACKED" >&2
  if [[ "$ALLOW_UNTRACKED" != "1" ]]; then
    echo "deploy: refusing to deploy — untracked files are NOT synced (tracked files only) and would be missing live." >&2
    echo "deploy: commit or delete them, or re-run with --allow-untracked to override." >&2
    exit 1
  fi
  echo "deploy: WARNING continuing anyway (--allow-untracked); the files above will NOT be deployed." >&2
fi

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
