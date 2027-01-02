import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));

describe('ResourceImageCache native disk cache (Swift + Java)', () => {
  it('enforces authorization partitioning, stat validation, LRU eviction, corruption recovery, retirement and clearAll', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'nsh-resource-image-cache-'));
    try {
      const driver = path.join(out, 'main.swift');
      writeFileSync(driver, `
import Foundation

func check(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \\(msg)\\n", stderr)
        exit(1)
    }
}

let tempDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("ric-test-" + UUID().uuidString, isDirectory: true)
defer { try? FileManager.default.removeItem(at: tempDir) }

let cache = ResourceImageCache(directory: tempDir, maxBytes: 4096, maxEntries: 2, maxItemBytes: 2048)

// 1. Legacy or empty authorization must not partition/store.
check(ResourceImageCache.partitionName(connectionID: "conn-1", authorizationID: "legacy") == nil, "legacy auth must not cache")
check(ResourceImageCache.partitionName(connectionID: "", authorizationID: "auth-1") == nil, "empty connectionID must not cache")

let keyA = ResourceImageCache.entryKey(["file", "/work/a.png"])
let keyB = ResourceImageCache.entryKey(["file", "/work/b.png"])
let keyC = ResourceImageCache.entryKey(["file", "/work/c.png"])

let origA = Data(repeating: 0x41, count: 600)
let thumbA = Data([0xFF, 0xD8, 0xFF, 0xD9])
let epoch0 = cache.currentEpoch()

cache.storeResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, fileName: "a.png",
                    kind: "image", mime: "image/png", preview: "quicklook", originalData: origA,
                    thumbnailJPEG: thumbA, width: 320, height: 240, statSize: 600, statMtimeMs: 1000.0, statIsBinary: true,
                    expectedEpoch: epoch0)

// 2. Hit in same partition with matching stat.
let hitA = cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0)
check(hitA != nil, "expected cache hit for A")
check(hitA?.width == 320 && hitA?.height == 240, "expected dimensions preserved")
check(hitA?.thumbnail == "data:image/jpeg;base64," + thumbA.base64EncodedString(), "expected thumbnail preserved")

// 3. Stat mismatch misses.
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 601, expectedMtimeMs: 1000.0) == nil, "size mismatch must miss")
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 2000.0) == nil, "mtime mismatch must miss")

// 4. Cross-partition isolation.
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-2", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0) == nil, "different auth must not read A")
check(cache.lookupResource(connectionID: "conn-2", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0) == nil, "different connection must not read A")

// 5. Materialize copies original into a lease-owned destination so removing lease doesn't break cache.
let leaseURL = tempDir.appendingPathComponent("lease-copy/a.png")
try! cache.materialize(cachedOriginal: hitA!.originalURL, to: leaseURL)
check((try? Data(contentsOf: leaseURL)) == origA, "materialized lease bytes must match original")
try? FileManager.default.removeItem(at: leaseURL.deletingLastPathComponent())
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0) != nil, "removing lease copy must not delete cache")

// 6. LRU eviction by entry count (maxEntries = 2).
Thread.sleep(forTimeInterval: 0.02)
cache.storeResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyB, fileName: "b.png",
                    kind: "image", mime: "image/png", preview: "quicklook", originalData: Data(repeating: 0x42, count: 600),
                    thumbnailJPEG: thumbA, width: 100, height: 100, statSize: 600, statMtimeMs: 1001.0, statIsBinary: true)
// Touch A so B becomes oldest.
Thread.sleep(forTimeInterval: 0.02)
_ = cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0)
Thread.sleep(forTimeInterval: 0.02)
cache.storeResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyC, fileName: "c.png",
                    kind: "image", mime: "image/png", preview: "quicklook", originalData: Data(repeating: 0x43, count: 600),
                    thumbnailJPEG: thumbA, width: 100, height: 100, statSize: 600, statMtimeMs: 1002.0, statIsBinary: true)
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyB, expectedSize: 600, expectedMtimeMs: 1001.0) == nil, "oldest entry B should be evicted")
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0) != nil, "recently accessed A should remain")
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyC, expectedSize: 600, expectedMtimeMs: 1002.0) != nil, "newest entry C should remain")

// 7. Corruption recovery: truncating original causes clean miss and removal.
let corruptHit = cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyC, expectedSize: 600, expectedMtimeMs: 1002.0)!
try! Data([0x01]).write(to: corruptHit.originalURL)
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyC, expectedSize: 600, expectedMtimeMs: 1002.0) == nil, "corrupted original must miss")

// 8. Project icon cache hit & retirement.
let iconKey = ResourceImageCache.entryKey(["projectIcon", "/api/projects/p1/icon?v=1", ""])
cache.storeProjectIcon(connectionID: "conn-1", authorizationID: "auth-2", key: iconKey, mime: "image/png", data: Data([137, 80, 78, 71]))
let iconHit = cache.lookupProjectIcon(connectionID: "conn-1", authorizationID: "auth-2", key: iconKey)
check(iconHit?.mime == "image/png" && iconHit?.data == Data([137, 80, 78, 71]), "expected project icon cache hit")

// 9. Authorization retirement deletes only that partition and blocks stale in-flight writes to it.
try! cache.retireAuthorization(connectionID: "conn-1", authorizationID: "auth-1")
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0) == nil, "retired partition must be empty")
check(cache.lookupProjectIcon(connectionID: "conn-1", authorizationID: "auth-2", key: iconKey) != nil, "unrelated partition must survive retirement")
cache.storeResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, fileName: "a.png",
                    kind: "image", mime: "image/png", preview: "quicklook", originalData: origA,
                    thumbnailJPEG: thumbA, width: 320, height: 240, statSize: 600, statMtimeMs: 1000.0, statIsBinary: true)
check(cache.lookupResource(connectionID: "conn-1", authorizationID: "auth-1", key: keyA, expectedSize: 600, expectedMtimeMs: 1000.0) == nil, "retired partition must reject late writes")

// 10. clearAll clears everything and invalidates stale epoch writes.
let beforeClearEpoch = cache.currentEpoch()
try! cache.clearAll()
check(cache.lookupProjectIcon(connectionID: "conn-1", authorizationID: "auth-2", key: iconKey) == nil, "clearAll must wipe icons")
cache.storeProjectIcon(connectionID: "conn-1", authorizationID: "auth-2", key: iconKey, mime: "image/png", data: Data([137, 80, 78, 71]), expectedEpoch: beforeClearEpoch)
check(cache.lookupProjectIcon(connectionID: "conn-1", authorizationID: "auth-2", key: iconKey) == nil, "stale epoch write after clearAll must be ignored")

print("RESOURCE_IMAGE_CACHE_SWIFT_OK")
`);
      const bin = path.join(out, 'test-cache');
      execFileSync('xcrun', ['swiftc', '-swift-version', '5', path.join(root, 'ios/ResourceImageCache.swift'), driver, '-o', bin], { stdio: 'inherit' });
      const stdout = execFileSync(bin, [], { encoding: 'utf8' });
      expect(stdout.trim()).toBe('RESOURCE_IMAGE_CACHE_SWIFT_OK');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);

  it('Android Java ResourceImageCache mirrors partitioning, stat validation, LRU eviction, corruption recovery, retirement and clearAll', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'nsh-resource-image-cache-java-'));
    try {
      const pkg = path.join(out, 'src/com/yee94/yuri/nsh');
      const classes = path.join(out, 'classes');
      execFileSync('mkdir', ['-p', pkg, classes]);
      const driver = path.join(pkg, 'ResourceImageCacheCheck.java');
      writeFileSync(driver, `
package com.yee94.yuri.nsh;

import java.io.File;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.UUID;

public final class ResourceImageCacheCheck {
    private static void check(boolean cond, String msg) {
        if (!cond) {
            System.err.println("FAIL: " + msg);
            System.exit(1);
        }
    }

    public static void main(String[] args) throws Exception {
        File dir = Files.createTempDirectory("ric-java-").toFile();
        try {
            ResourceImageCache cache = new ResourceImageCache(dir, 4096, 2, 2048);
            check(ResourceImageCache.partitionName("conn-1", "legacy") == null, "legacy must not cache");
            check(ResourceImageCache.partitionName("", "auth-1") == null, "empty connectionID must not cache");

            String keyA = ResourceImageCache.entryKey("file", "/work/a.png");
            String keyB = ResourceImageCache.entryKey("file", "/work/b.png");
            String keyC = ResourceImageCache.entryKey("file", "/work/c.png");
            byte[] origA = new byte[600];
            Arrays.fill(origA, (byte) 0x41);
            byte[] thumbA = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF, (byte) 0xD9 };
            int epoch0 = cache.currentEpoch();

            cache.storeResource("conn-1", "auth-1", keyA, "a.png", "image", "image/png", "quicklook",
                    origA, thumbA, 320, 240, 600L, 1000.0, Boolean.TRUE, epoch0);

            ResourceImageCache.CachedImage hitA = cache.lookupResource("conn-1", "auth-1", keyA, 600L, 1000.0);
            check(hitA != null, "expected hit for A");
            check(Integer.valueOf(320).equals(hitA.width) && Integer.valueOf(240).equals(hitA.height), "expected dimensions");
            check(hitA.thumbnail != null && hitA.thumbnail.startsWith("data:image/jpeg;base64,"), "expected thumbnail");

            check(cache.lookupResource("conn-1", "auth-1", keyA, 601L, 1000.0) == null, "size mismatch");
            check(cache.lookupResource("conn-1", "auth-1", keyA, 600L, 2000.0) == null, "mtime mismatch");
            check(cache.lookupResource("conn-1", "auth-2", keyA, 600L, 1000.0) == null, "auth isolation");
            check(cache.lookupResource("conn-2", "auth-1", keyA, 600L, 1000.0) == null, "connection isolation");

            File leaseFile = new File(new File(dir, "lease-" + UUID.randomUUID()), "a.png");
            cache.materialize(hitA.originalFile, leaseFile);
            check(Arrays.equals(Files.readAllBytes(leaseFile.toPath()), origA), "materialized bytes match");
            leaseFile.delete();
            leaseFile.getParentFile().delete();
            check(cache.lookupResource("conn-1", "auth-1", keyA, 600L, 1000.0) != null, "cache survives lease delete");

            Thread.sleep(15);
            cache.storeResource("conn-1", "auth-1", keyB, "b.png", "image", "image/png", "quicklook",
                    new byte[600], thumbA, 100, 100, 600L, 1001.0, Boolean.TRUE, epoch0);
            Thread.sleep(15);
            cache.lookupResource("conn-1", "auth-1", keyA, 600L, 1000.0);
            Thread.sleep(15);
            cache.storeResource("conn-1", "auth-1", keyC, "c.png", "image", "image/png", "quicklook",
                    new byte[600], thumbA, 100, 100, 600L, 1002.0, Boolean.TRUE, epoch0);
            check(cache.lookupResource("conn-1", "auth-1", keyB, 600L, 1001.0) == null, "oldest B evicted");
            check(cache.lookupResource("conn-1", "auth-1", keyA, 600L, 1000.0) != null, "recent A kept");
            check(cache.lookupResource("conn-1", "auth-1", keyC, 600L, 1002.0) != null, "newest C kept");

            ResourceImageCache.CachedImage corrupt = cache.lookupResource("conn-1", "auth-1", keyC, 600L, 1002.0);
            Files.write(corrupt.originalFile.toPath(), new byte[] { 1 });
            check(cache.lookupResource("conn-1", "auth-1", keyC, 600L, 1002.0) == null, "corrupt entry removed");

            String iconKey = ResourceImageCache.entryKey("projectIcon", "/api/projects/p1/icon?v=1", "");
            byte[] iconBytes = new byte[] { (byte) 137, 80, 78, 71 };
            cache.storeProjectIcon("conn-1", "auth-2", iconKey, "image/png", iconBytes, 256 * 1024, epoch0);
            ResourceImageCache.CachedIcon iconHit = cache.lookupProjectIcon("conn-1", "auth-2", iconKey);
            check(iconHit != null && "image/png".equals(iconHit.mime) && Arrays.equals(iconHit.data, iconBytes), "icon hit");

            cache.retireAuthorization("conn-1", "auth-1");
            check(cache.lookupResource("conn-1", "auth-1", keyA, 600L, 1000.0) == null, "retired cleared");
            check(cache.lookupProjectIcon("conn-1", "auth-2", iconKey) != null, "other auth survives");
            cache.storeResource("conn-1", "auth-1", keyA, "a.png", "image", "image/png", "quicklook",
                    origA, thumbA, 320, 240, 600L, 1000.0, Boolean.TRUE, epoch0);
            check(cache.lookupResource("conn-1", "auth-1", keyA, 600L, 1000.0) == null, "retired blocks late writes");

            int beforeClear = cache.currentEpoch();
            cache.clearAll();
            check(cache.lookupProjectIcon("conn-1", "auth-2", iconKey) == null, "clearAll wipes icons");
            cache.storeProjectIcon("conn-1", "auth-2", iconKey, "image/png", iconBytes, 256 * 1024, beforeClear);
            check(cache.lookupProjectIcon("conn-1", "auth-2", iconKey) == null, "stale epoch write ignored");

            System.out.println("RESOURCE_IMAGE_CACHE_JAVA_OK");
        } finally {
            delete(dir);
        }
    }

    private static void delete(File f) {
        if (f == null || !f.exists()) return;
        File[] children = f.listFiles();
        if (children != null) for (File c : children) delete(c);
        f.delete();
    }
}
`);
      const javaSrc = path.join(root, 'android/src/com/yee94/yuri/nsh');
      execFileSync('javac', [
        '-encoding', 'UTF-8',
        '-d', classes,
        path.join(javaSrc, 'ResourceImageCache.java'),
        path.join(javaSrc, 'ResourceWebPreviewScope.java'),
        path.join(javaSrc, 'ResourceFailure.java'),
        path.join(javaSrc, 'HostLease.java'),
        path.join(javaSrc, 'ResourceJson.java'),
        path.join(javaSrc, 'ResourceMediaPolicy.java'),
        path.join(javaSrc, 'NativeHandlersJson.java'),
        driver,
      ], { stdio: 'inherit' });
      const stdout = execFileSync('java', ['-cp', classes, 'com.yee94.yuri.nsh.ResourceImageCacheCheck'], { encoding: 'utf8' });
      expect(stdout.trim()).toBe('RESOURCE_IMAGE_CACHE_JAVA_OK');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 60_000);
});
