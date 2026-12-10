#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(grep -m1 '^version' Cargo.toml | sed -E 's/.*"([^"]+)".*/\1/')"
APP_NAME="VimBrowser"
BUNDLE_DIR="$ROOT_DIR/dist/${APP_NAME}.app"
CONTENTS_DIR="$BUNDLE_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
ICONSET_DIR="$ROOT_DIR/dist/AppIcon.iconset"

echo "Building ${APP_NAME} v${VERSION} (release)..."
cargo build --release

rm -rf "$BUNDLE_DIR" "$ICONSET_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR" "$ICONSET_DIR"

cp "$ROOT_DIR/target/release/vim-browser" "$MACOS_DIR/vim-browser"
chmod +x "$MACOS_DIR/vim-browser"

# Build macOS .icns from assets/icon.png using native sips + iconutil.
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$ROOT_DIR/assets/icon.png" --out "$ICONSET_DIR/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$ROOT_DIR/assets/icon.png" --out "$ICONSET_DIR/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET_DIR" -o "$RESOURCES_DIR/AppIcon.icns"
rm -rf "$ICONSET_DIR"

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>com.juninhopo.vim-browser</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>vim-browser</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>VimBrowser uses your microphone for video calls (Google Meet, Slack, WhatsApp) and 100% offline local speech-to-text dictation.</string>
  <key>NSAppSleepDisabled</key>
  <true/>
  <key>NSCameraUsageDescription</key>
  <string>VimBrowser uses your camera for video calls (Google Meet, Zoom, Slack, WhatsApp).</string>
  <key>NSLocationWhenInUseUsageDescription</key>
  <string>VimBrowser uses your location only when you allow a website to access it.</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>Web URL</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>http</string>
        <string>https</string>
      </array>
    </dict>
  </array>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key>
      <string>Web &amp; Document Files</string>
      <key>CFBundleTypeRole</key>
      <string>Viewer</string>
      <key>LSItemContentTypes</key>
      <array>
        <string>public.html</string>
        <string>public.xhtml</string>
        <string>com.adobe.pdf</string>
        <string>public.svg-image</string>
        <string>public.png</string>
        <string>public.jpeg</string>
        <string>public.webp</string>
        <string>public.gif</string>
        <string>public.plain-text</string>
        <string>public.json</string>
        <string>net.daringfireball.markdown</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
EOF

# Ad-hoc sign so macOS Gatekeeper / Dock treats the bundle cleanly.
codesign --force --deep --sign - "$BUNDLE_DIR" 2>/dev/null || true

ARCH="$(uname -m)"
ARCHIVE="$ROOT_DIR/dist/${APP_NAME}-macos-${ARCH}.tar.gz"
rm -f "$ARCHIVE"
tar -C "$ROOT_DIR/dist" -czf "$ARCHIVE" "${APP_NAME}.app"

echo "Built bundle:  $BUNDLE_DIR"
echo "Built archive: $ARCHIVE"

if [[ "${1:-}" == "--install" ]]; then
  DEST="/Applications/${APP_NAME}.app"
  rm -rf "$DEST"
  cp -R "$BUNDLE_DIR" "$DEST"
  echo "Installed to:  $DEST"
fi
