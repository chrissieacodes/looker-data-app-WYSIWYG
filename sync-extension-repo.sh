#!/usr/bin/env bash
# Rebuild Data App Copilot extension bundle and sync into `data-app-copilot/looker-extension/`
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "1. Rebuilding extension/bundle.js..."
(cd "${ROOT_DIR}/extension-build" && npm run build)

echo "2. Syncing manifest.lkml and bundle.js into looker-extension/..."
cp "${ROOT_DIR}/manifest.lkml" "${ROOT_DIR}/looker-extension/manifest.lkml"
cp "${ROOT_DIR}/extension/bundle.js" "${ROOT_DIR}/looker-extension/bundle.js"

echo "Done! Next:"
echo "  cd ${ROOT_DIR}/looker-extension && git status"
