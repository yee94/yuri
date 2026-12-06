#!/bin/sh
# resources-preview JVM contract test; see README.md.
set -eu
cd "$(dirname "$0")/../.."
ANDROID_JAR=${ANDROID_JAR:-/opt/homebrew/share/android-commandlinetools/platforms/android-35/android.jar}
WEBKIT_JAR=libs/androidx-webkit-1.12.1-classes.jar
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

javac --release 17 -d "$OUT/classes" -cp "$ANDROID_JAR:$WEBKIT_JAR" \
  tests/resources-preview/stubs/com/longbridge/nsh/*.java \
  src/com/yee94/yuri/nsh/HostLease.java src/com/yee94/yuri/nsh/HostLeaseProvider.java \
  src/com/yee94/yuri/nsh/RuntimeHostScope.java src/com/yee94/yuri/nsh/RuntimeHostScopeFailure.java \
  src/com/yee94/yuri/nsh/RuntimeHostText.java src/com/yee94/yuri/nsh/RuntimeHostUri.java \
  src/com/yee94/yuri/nsh/NativeHandlersJson.java src/com/yee94/yuri/nsh/NotificationHostScope.java \
  src/com/yee94/yuri/nsh/NotificationPolicy.java src/com/yee94/yuri/nsh/NotificationFailure.java \
  src/com/yee94/yuri/nsh/NotificationJson.java \
  src/com/yee94/yuri/nsh/ForegroundHold.java \
  src/com/yee94/yuri/nsh/GuiNetwork*.java \
  src/com/yee94/yuri/nsh/Resource*.java src/com/yee94/yuri/nsh/GuiPlugin*.java \
  src/com/yee94/yuri/nsh/SheetWebView.java \
  src/com/yee94/yuri/nsh/YuriViewExport*.java

javac --release 17 -d "$OUT/test" -cp "$OUT/classes:$ANDROID_JAR:$WEBKIT_JAR" \
  tests/resources-preview/ResourcesPreviewTest.java \
  tests/resources-preview/ResourceLoopbackPreviewTest.java \
  tests/resources-preview/GuiNetworkGatewayTest.java

java -cp "$OUT/test:$OUT/classes:$ANDROID_JAR:$WEBKIT_JAR" com.yee94.yuri.nsh.ResourcesPreviewTest
java -cp "$OUT/test:$OUT/classes:$ANDROID_JAR:$WEBKIT_JAR" com.yee94.yuri.nsh.ResourceLoopbackPreviewTest
java -cp "$OUT/test:$OUT/classes:$ANDROID_JAR:$WEBKIT_JAR" com.yee94.yuri.nsh.GuiNetworkGatewayTest
