#!/usr/bin/env bash
set -euo pipefail
: "${ANDROID_JAR:?Set ANDROID_JAR to the path to the SDK platform android.jar}"
: "${BUILD_TOOLS:?Set BUILD_TOOLS to the Android SDK build-tools directory}"
: "${SIGNING_STORE:?Set SIGNING_STORE to the path to your signing keystore}"
: "${SIGNING_ALIAS:?Set SIGNING_ALIAS to the signing key alias}"
: "${SIGNING_PASSWORD:?Set SIGNING_PASSWORD to the keystore and key password}"
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work"/{classes,dex,gen,assets/site,res/drawable-nodpi}
cp -R "$root/android/res/." "$work/res/"
cp "$root/app-icon-maskable.png" "$work/res/drawable-nodpi/icon_face.png"
cp "$root/app-icon-192.png" "$work/res/drawable-nodpi/kopeyka.png"
site_files=(
    index.html app.js amount-privacy.js section-swipe.js overview.js charts.js finance.js icons.js reports.js transactions.js usage.js usage-panel.js sw.js
    sync-ledger.js sync-cloud.js sync-panel.js sync.css
    account-scope.js account-config.js account-auth.js account-sync.js wallet-transport.js wallet-upload.js account-panel.js account-avatar.js account.css
    family-sync.js family-realtime.js family-panel.js family.css
    styles.css christmas.css christmas.js reports.css transactions.css manifest.webmanifest
    kopeyka-coins.svg app-icon.svg
    app-icon-48.png app-icon-192.png app-icon-512.png app-icon-maskable.png lucide-LICENSE
)
for file in "${site_files[@]}"; do cp "$root/$file" "$work/assets/site/"; done
cp -R "$root/fonts" "$work/assets/site/"
"$BUILD_TOOLS/aapt" package -m -f -M "$root/android/AndroidManifest.xml" \
    -J "$work/gen" -I "$ANDROID_JAR" -S "$work/res" -A "$work/assets" -F "$work/package.apk"
generated="$work/gen/ru/kopeyka/finance"
python3 "$root/android/configure_backend.py" "$work/assets/site/account-config.js" "$generated/AccountBackend.java"
src=("$root/android/src/ru/kopeyka/finance/MainActivity.java" "$root/android/src/ru/kopeyka/finance/WalletTransport.java" "$generated/R.java" "$generated/AccountBackend.java")
boot_classpath="$ANDROID_JAR:$BUILD_TOOLS/core-lambda-stubs.jar"
if [[ -n "${ECJ_JAR:-}" ]]; then
    java -jar "$ECJ_JAR" -nowarn -8 -encoding UTF-8 -bootclasspath "$boot_classpath" -d "$work/classes" "${src[@]}"
else
    javac -source 8 -target 8 -encoding UTF-8 -bootclasspath "$boot_classpath" -d "$work/classes" "${src[@]}"
fi
"$BUILD_TOOLS/d8" --min-api 26 --lib "$ANDROID_JAR" --output "$work/dex" \
    "$work"/classes/ru/kopeyka/finance/*.class
(cd "$work/dex" && "$BUILD_TOOLS/aapt" add "$work/package.apk" classes.dex >/dev/null)
"$BUILD_TOOLS/zipalign" -p -f 4 "$work/package.apk" "$work/aligned.apk"
"$BUILD_TOOLS/apksigner" sign --ks "$SIGNING_STORE" --ks-key-alias "$SIGNING_ALIAS" \
    --ks-pass env:SIGNING_PASSWORD --key-pass env:SIGNING_PASSWORD --v4-signing-enabled false \
    --out "$work/signed.apk" "$work/aligned.apk"
"$BUILD_TOOLS/apksigner" verify --verbose "$work/signed.apk"
"$BUILD_TOOLS/zipalign" -c -p 4 "$work/signed.apk"
cp "$work/signed.apk" "${OUTPUT_APK:-$root/kopeyka.apk}"
