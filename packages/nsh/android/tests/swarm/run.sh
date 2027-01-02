#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
BINDINGS=${YURI_TANDEM_BINDINGS_DIR:-$(bun ../scripts/tandem-native-sdk.mjs android)/bindings}

javac --release 17 -d "$OUT" \
  tests/swarm/stubs/com/longbridge/nsh/*.java \
  src/dev/yee94/tandem/TandemNative.java \
  "$BINDINGS/android/java/dev/yee94/tandem/TandemTransit.java" \
  src/com/yee94/yuri/nsh/RuntimeBridgeFailure.java \
  src/com/yee94/yuri/nsh/RuntimeBridgeJson.java \
  src/com/yee94/yuri/nsh/RuntimeHostUri.java \
  src/com/yee94/yuri/nsh/RuntimeBridgeWebSocket.java \
  src/com/yee94/yuri/nsh/DeepLinkInbox.java \
  src/com/yee94/yuri/nsh/TandemCrypto.java \
  src/com/yee94/yuri/nsh/SwarmStreamTransport.java \
  src/com/yee94/yuri/nsh/SwarmNetworkBridge.java \
  tests/swarm/SwarmNativeBridgeTest.java

java -cp "$OUT" com.yee94.yuri.nsh.SwarmNativeBridgeTest "$PWD"
