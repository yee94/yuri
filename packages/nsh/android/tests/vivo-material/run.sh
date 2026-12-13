#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac --release 17 -d "$out" $(find android com -name '*.java') ../../../scripts/android/*Material.java ../../../scripts/android/AndroidGlass.java ../../src/com/longbridge/nsh/VivoFusionGeometry.java
java -cp "$out" com.longbridge.nsh.VivoMaterialTest
# Vendor API discovery is process-local. Each simulated phone needs a fresh VM.
for brand in Xiaomi Redmi POCO; do
    java -cp "$out" com.longbridge.nsh.XiaomiMaterialTest "$brand"
done
for brand in Google Samsung HONOR OPPO iQOO; do
    java -cp "$out" com.longbridge.nsh.XiaomiMaterialTest "$brand" unsupported
done
