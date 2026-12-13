#!/bin/sh
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac --release 17 -d "$out" $(find android com -name '*.java') ../../../origin-os/android/*.java
java -cp "$out" com.longbridge.nsh.VivoMaterialTest
