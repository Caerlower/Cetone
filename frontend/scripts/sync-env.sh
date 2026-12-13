#!/usr/bin/env bash
# Copy Blockfrost from off-chain/.env into repo-root .env.local when needed.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
local_env="$root/.env.local"
off_env="$root/off-chain/.env"
bf=""
if [[ -f "$off_env" ]]; then
  bf="$(grep -E '^BLOCKFROST_PROJECT_ID=' "$off_env" | head -1 | cut -d= -f2- | tr -d '"' | tr -d "'")"
fi
if [[ ! -f "$local_env" ]]; then
  cat > "$local_env" <<EOF
# Auto-created for Cetone frontend — gitignored.
VITE_BLOCKFROST_PROJECT_ID=${bf}
VITE_LLM_API_KEY=
VITE_LLM_BASE_URL=https://api.openai.com/v1/chat/completions
VITE_LLM_MODEL=gpt-4o-mini
EOF
  echo "Created .env.local"
  exit 0
fi
current="$(grep -E '^VITE_BLOCKFROST_PROJECT_ID=' "$local_env" | head -1 | cut -d= -f2- || true)"
if [[ -n "$bf" && ( -z "$current" || "$current" == *YourProjectIdHere* ) ]]; then
  if grep -q '^VITE_BLOCKFROST_PROJECT_ID=' "$local_env"; then
    sed -i.bak "s|^VITE_BLOCKFROST_PROJECT_ID=.*|VITE_BLOCKFROST_PROJECT_ID=$bf|" "$local_env" && rm -f "$local_env.bak"
  else
    printf '\nVITE_BLOCKFROST_PROJECT_ID=%s\n' "$bf" >> "$local_env"
  fi
  echo "Synced Blockfrost into .env.local"
fi
