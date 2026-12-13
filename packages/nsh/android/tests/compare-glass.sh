#!/bin/sh
# Run once per foreground app with the same display mode, warmed tab and gesture distance.
set -eu
pkg=${1:?package}
start=${2:?startX}
end=${3:?endX}
y=${4:?tabCenterY}
adb=${ADB:-adb}
case "$pkg" in com.android.contacts|com.bbk.appstore|com.yee94.yuri.nsh) ;; *) exit 2 ;; esac
for x in "$start" "$end" "$y"; do case "$x" in ''|*[!0-9]*) exit 2 ;; esac; done
foreground() {
    "$adb" shell dumpsys window windows | grep 'mCurrentFocus=' | grep -Fq " $pkg/" || {
        echo "Open $pkg at its bottom navigation first" >&2
        exit 1
    }
}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for i in 1 2 3 4 5; do
    foreground
    "$adb" shell dumpsys gfxinfo "$pkg" reset >/dev/null
    "$adb" shell input swipe "$start" "$y" "$end" "$y" 450
    sleep 0.6
    foreground
    "$adb" shell dumpsys gfxinfo "$pkg" framestats > "$work/$i"
    next=$start; start=$end; end=$next
done
awk -F, '
    /^Flags,/ {for (i=1;i<=NF;i++) col[$i]=i; next}
    /^0,/ && col["IntendedVsync"] && col["FrameDeadline"] && col["FrameCompleted"] && col["FrameInterval"] {
        t=$(col["IntendedVsync"]); d=$(col["FrameDeadline"]); c=$(col["FrameCompleted"]); interval=$(col["FrameInterval"])
        if (d>t && c>t && c-t<10000000000 && interval>0) print (c-t)/1000000, (c>d), int(1000000000/interval+.5)
    }' "$work"/* | sort -n > "$work/samples"
awk -v pkg="$pkg" '
    {times[NR]=$1; late+=$2; hz[$3]++}
    END {
        if (!NR) { print "No usable frame deadlines for",pkg; exit 1 }
        print pkg, NR,"frames, p95(ms)",times[int(.95*NR+.999)],"late(%)",100*late/NR
        for (rate in hz) print rate,"Hz",hz[rate],"frames"
    }' "$work/samples"
