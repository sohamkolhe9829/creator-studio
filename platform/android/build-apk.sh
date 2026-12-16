#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ANDROID_DIR="$SCRIPT_DIR"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BUILD_TOOLS="$SDK/build-tools/35.0.0"
PLATFORM_JAR="$SDK/platforms/android-35/android.jar"
BUILD_OUT="$ANDROID_DIR/build"

echo "Building CreatorStudio APK using SDK: $SDK"
rm -rf "$BUILD_OUT"
mkdir -p "$BUILD_OUT"/{gen,obj,dex,assets,res_compiled}

# 1. Copy latest standalone HTML into Android assets
cp "$PROJECT_ROOT/dist/CreatorStudio-standalone.html" "$BUILD_OUT/assets/index.html"

# 2. Compile resources with aapt2
"$BUILD_TOOLS/aapt2" compile --dir "$ANDROID_DIR/app/src/main/res" -o "$BUILD_OUT/res_compiled/"
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD_OUT/base.apk" \
  -I "$PLATFORM_JAR" \
  --manifest "$ANDROID_DIR/AndroidManifest.xml" \
  --java "$BUILD_OUT/gen" \
  -A "$BUILD_OUT/assets" \
  "$BUILD_OUT"/res_compiled/*.flat

# 3. Compile Java sources
javac --release 17 \
  -classpath "$PLATFORM_JAR" \
  -d "$BUILD_OUT/obj" \
  "$ANDROID_DIR/app/src/main/java/com/creatorstudio/app/MainActivity.java" \
  "$ANDROID_DIR/app/src/main/java/com/creatorstudio/app/SafBridge.java"

# 4. Convert .class to classes.dex with d8
"$BUILD_TOOLS/d8" --lib "$PLATFORM_JAR" --output "$BUILD_OUT/dex" "$BUILD_OUT"/obj/com/creatorstudio/app/*.class

# 5. Add classes.dex to base.apk
cd "$BUILD_OUT/dex"
zip -q "$BUILD_OUT/base.apk" classes.dex
cd "$SCRIPT_DIR"

# 6. Align & sign debug APK
"$BUILD_TOOLS/zipalign" -f 4 "$BUILD_OUT/base.apk" "$BUILD_OUT/aligned.apk"

KEYSTORE="$BUILD_OUT/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass android -alias androiddebugkey \
    -keypass android -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=CreatorStudio Debug,O=CreatorStudio,C=US" >/dev/null 2>&1
fi

mkdir -p "$PROJECT_ROOT/dist"
OUT_APK="$PROJECT_ROOT/dist/CreatorStudio-debug.apk"
"$BUILD_TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android --out "$OUT_APK" "$BUILD_OUT/aligned.apk"
"$BUILD_TOOLS/apksigner" verify "$OUT_APK"

echo "Successfully built and verified: $OUT_APK ($(du -h "$OUT_APK" | cut -f1))"
