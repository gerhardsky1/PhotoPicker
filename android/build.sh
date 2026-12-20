#!/usr/bin/env bash
# Baut die Notiz-Inbox-APK ohne Gradle.
# Aufruf: ANDROID_SDK=/pfad/zum/sdk KEYSTORE=/pfad/zum/keystore.jks KEYPASS=... ./build.sh [ausgabe.apk]
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_SDK:?ANDROID_SDK setzen}" "${KEYSTORE:?KEYSTORE setzen}" "${KEYPASS:?KEYPASS setzen}"
BT="$ANDROID_SDK/build-tools/35.0.0"; JAR="$ANDROID_SDK/platforms/android-35/android.jar"
OUT="${1:-build/notiz-inbox.apk}"; B=build; rm -rf "$B"; mkdir -p "$B/assets/www" "$B/classes" "$B/dex"
cp ../docs/{index.html,app.js,jspdf.umd.min.js,style.css,manifest.webmanifest,icon-192.png,icon-512.png} "$B/assets/www/"
"$BT/aapt2" compile --dir res -o "$B/res.zip"
"$BT/aapt2" link -o "$B/base.apk" -I "$JAR" --manifest AndroidManifest.xml -A "$B/assets" "$B/res.zip"
javac -nowarn -source 11 -target 11 -classpath "$JAR" -d "$B/classes" $(find src -name '*.java')
"$BT/d8" --release --min-api 29 --lib "$JAR" --output "$B/dex" $(find "$B/classes" -name '*.class')
(cd "$B/dex" && zip -q ../base.apk classes.dex)
"$BT/zipalign" -f 4 "$B/base.apk" "$B/aligned.apk"
mkdir -p "$(dirname "$OUT")"
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:$KEYPASS" --out "$OUT" "$B/aligned.apk"
"$BT/apksigner" verify --verbose "$OUT" | head -5
echo "Fertig: $OUT"
