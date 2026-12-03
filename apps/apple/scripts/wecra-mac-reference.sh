#!/bin/sh
# Xcode build phase "Wecra reference (Mac)" of StudioIOSTests: the Mac's render of the pixel
# test's document (scripts/wecra-mac-reference.mjs: the built page in Electron, the Mac app's
# runtime) into apps/apple/StudioIOS/build/wecra-reference (gitignored), when the app was built
# with Wecra and the page changed. Never fails the build: without Electron the pixel test skips
# and says why.
set -u

WEB="${BUILT_PRODUCTS_DIR}/Studio.app/WecraWeb"
OUT="${SRCROOT}/build/wecra-reference"
[ -f "$WEB/wecra-web.json" ] || { echo "note: Wecra yok; Mac referansı atlandı."; exit 0; }

NODE=""
for candidate in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node \
  "$HOME/.volta/bin/node" "$HOME/.local/bin/node"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then NODE="$candidate"; break; fi
done
[ -n "$NODE" ] || { echo "note: Node yok; Mac referansı atlandı."; exit 0; }

"$NODE" "${SRCROOT}/../scripts/wecra-mac-reference.mjs" --web "$WEB" --out "$OUT" ||
  echo "note: Mac referansı üretilemedi; piksel testi atlanır."
exit 0
