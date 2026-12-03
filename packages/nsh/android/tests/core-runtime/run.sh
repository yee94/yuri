#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

javac --release 17 -sourcepath src -d "$OUT" tests/core-runtime/*.java

java -cp "$OUT" CoreRuntimeTest
for test in RuntimeBridgeAttachmentsTest DisplayModePolicyTest ChatStreamRegistryTest SessionStreamRetirementTest; do
  java -cp "$OUT" "com.yee94.yuri.nsh.$test"
done
