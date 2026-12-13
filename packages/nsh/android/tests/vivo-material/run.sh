#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac --release 17 -d "$out" $(find android com -name '*.java') ../../../scripts/android/Vivo*.java ../../src/com/longbridge/nsh/VivoFusionGeometry.java
java -cp "$out" com.longbridge.nsh.VivoMaterialTest
