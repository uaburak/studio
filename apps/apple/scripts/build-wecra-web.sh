#!/bin/sh
# Xcode build phase "Wecra (iPhone)" of Studio.app: the iPhone's Wecra page (apps/apple/WecraWeb)
# built from the Wecra copy and copied into the app bundle as `WecraWeb/`.
#
# Wecra is closed source and never in git: the page is built at build time from the copy on this
# Mac (apps/apple/WecraWeb/build.mjs says where it looks: this checkout's
# apps/desktop/src/renderer/vendor/wecra-editor, else the main working tree's) into DerivedData,
# never into the repository. Without the copy, without Node or without node_modules the app builds
# without it and every Wecra feature is off (WecraWebHost.isAvailable). STUDIO_WECRA = NO in
# Config/Local.xcconfig turns it off on purpose.
set -u

DEST="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/WecraWeb"
CACHE="${PROJECT_TEMP_DIR}/WecraWeb"
WEB="${SRCROOT}/../WecraWeb"

off() {
  rm -rf "$DEST"
  echo "note: Wecra iPhone'da kapalı: $1"
  exit 0
}

[ "${STUDIO_WECRA:-YES}" = "NO" ] && off "STUDIO_WECRA = NO"

NODE=""
for candidate in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node \
  "$HOME/.volta/bin/node" "$HOME/.local/bin/node"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then NODE="$candidate"; break; fi
done
if [ -z "$NODE" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  NODE="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -1)"
fi
[ -n "$NODE" ] || off "Node bulunamadı"

"$NODE" "$WEB/build.mjs" --out "$CACHE"
code=$?
case $code in
  0) ;;
  3) off "Wecra'nın kopyası ya da node_modules yok" ;;
  *)
    rm -rf "$DEST"
    echo "warning: Wecra'nın iPhone sayfası derlenemedi (çıkış $code); uygulama Wecra'sız."
    exit 0
    ;;
esac

mkdir -p "$DEST"
rsync -a --delete --exclude ".fingerprint" "$CACHE/" "$DEST/"
