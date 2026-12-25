#!/usr/bin/env bash
# Builds dist/browser-capture-<version>.zip for the Chrome Web Store / Edge Add-ons.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(python3 -c "import json;print(json.load(open('manifest.json'))['version'])")
mkdir -p dist
OUT="dist/browser-capture-${VERSION}.zip"
rm -f "$OUT"
zip -qr "$OUT" manifest.json background.js content popup export options lib icons
echo "Built $OUT"
