package com.yee94.yuri.nsh;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Persistent, authorization-partitioned disk cache for authenticated Host image
 * resources (raster thumbnails/originals, SVGs, and versioned project icons).
 * Mirrors iOS {@code ResourceImageCache.swift}.
 */
public final class ResourceImageCache {
    static final class CachedImage {
        final String kind;
        final String mime;
        final String preview;
        final int size;
        final Long statSize;
        final Double statMtimeMs;
        final Boolean statIsBinary;
        final Integer width;
        final Integer height;
        final String thumbnail;
        final File originalFile;

        CachedImage(String kind, String mime, String preview, int size,
                    Long statSize, Double statMtimeMs, Boolean statIsBinary,
                    Integer width, Integer height, String thumbnail, File originalFile) {
            this.kind = kind;
            this.mime = mime;
            this.preview = preview;
            this.size = size;
            this.statSize = statSize;
            this.statMtimeMs = statMtimeMs;
            this.statIsBinary = statIsBinary;
            this.width = width;
            this.height = height;
            this.thumbnail = thumbnail;
            this.originalFile = originalFile;
        }
    }

    private static final int FORMAT_VERSION = 1;
    private final File root;
    private final long maxBytes;
    private final int maxEntries;
    private final int maxItemBytes;
    private final Set<String> retiredPartitions = new HashSet<>();
    private int clearEpoch = 0;

    synchronized int currentEpoch() { return clearEpoch; }

    public ResourceImageCache(File directory) {
        this(directory, 128L * 1024 * 1024, 512, ResourceMediaPolicy.BINARY_LIMIT);
    }

    ResourceImageCache(File directory, long maxBytes, int maxEntries, int maxItemBytes) {
        this.root = directory;
        this.maxBytes = Math.max(1L, maxBytes);
        this.maxEntries = Math.max(1, maxEntries);
        this.maxItemBytes = Math.max(1, maxItemBytes);
    }

    static String partitionName(String connectionID, String authorizationID) {
        if (connectionID == null || connectionID.isEmpty()
                || authorizationID == null || authorizationID.isEmpty()
                || "legacy".equals(authorizationID)) {
            return null;
        }
        return sha256Hex("yuri.resource.cache.v1\0" + connectionID + "\0" + authorizationID);
    }

    static String entryKey(String... parts) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) sb.append('\0');
            sb.append(parts[i] == null ? "" : parts[i]);
        }
        return sha256Hex(sb.toString());
    }

    synchronized CachedImage lookupResource(String connectionID, String authorizationID, String key,
                                            Long expectedSize, Double expectedMtimeMs) {
        String partition = partitionName(connectionID, authorizationID);
        if (partition == null || key == null || key.isEmpty()) return null;
        File dir = entryDirectory(partition, key);
        File metaFile = new File(dir, "meta.json");
        if (!metaFile.isFile()) return null;
        try {
            Map<String, Object> meta = ResourceJson.object(ResourceJson.parse(new String(Files.readAllBytes(metaFile.toPath()), StandardCharsets.UTF_8)));
            if (meta == null) { deleteTree(dir); return null; }
            Long version = ResourceJson.integer(meta.get("version"), 1, 100);
            String storedKey = ResourceJson.text(meta.get("key"));
            String kind = ResourceJson.text(meta.get("kind"));
            String mime = ResourceJson.text(meta.get("mime"));
            String preview = ResourceJson.text(meta.get("preview"));
            String fileName = ResourceJson.text(meta.get("fileName"));
            Long size = ResourceJson.integer(meta.get("size"), 1, maxItemBytes);
            if (version == null || version != FORMAT_VERSION || !key.equals(storedKey)
                    || kind == null || mime == null || preview == null || size == null
                    || fileName == null || fileName.isEmpty() || fileName.contains("/")
                    || fileName.contains("\\") || fileName.equals(".") || fileName.equals("..")) {
                deleteTree(dir);
                return null;
            }
            Long statSize = meta.get("statSize") instanceof Number ? ((Number) meta.get("statSize")).longValue() : null;
            Double statMtimeMs = ResourceJson.number(meta.get("statMtimeMs"));
            Boolean statIsBinary = meta.get("statIsBinary") instanceof Boolean ? (Boolean) meta.get("statIsBinary") : null;
            if (expectedSize != null && !expectedSize.equals(statSize)) return null;
            if (expectedMtimeMs != null && (statMtimeMs == null || Double.compare(expectedMtimeMs, statMtimeMs) != 0)) return null;

            File origFile = new File(new File(dir, "orig"), fileName);
            if (!origFile.isFile() || origFile.length() != size) {
                deleteTree(dir);
                return null;
            }
            String thumbnail = null;
            if (Boolean.TRUE.equals(meta.get("hasThumbnail"))) {
                File thumbFile = new File(dir, "thumb.jpg");
                if (!thumbFile.isFile() || thumbFile.length() <= 0) {
                    deleteTree(dir);
                    return null;
                }
                byte[] thumbBytes = Files.readAllBytes(thumbFile.toPath());
                thumbnail = "data:image/jpeg;base64," + Base64.getEncoder().encodeToString(thumbBytes);
            }
            Integer width = meta.get("width") instanceof Number ? ((Number) meta.get("width")).intValue() : null;
            Integer height = meta.get("height") instanceof Number ? ((Number) meta.get("height")).intValue() : null;
            meta.put("accessedAt", System.currentTimeMillis());
            writeAtomic(metaFile, NativeHandlersJson.stringify(meta).getBytes(StandardCharsets.UTF_8));
            return new CachedImage(kind, mime, preview, size.intValue(), statSize, statMtimeMs, statIsBinary, width, height, thumbnail, origFile);
        } catch (Exception ignored) {
            deleteTree(dir);
            return null;
        }
    }

    synchronized void storeResource(String connectionID, String authorizationID, String key, String fileName,
                                    String kind, String mime, String preview, byte[] originalData,
                                    byte[] thumbnailJPEG, Integer width, Integer height,
                                    Long statSize, Double statMtimeMs, Boolean statIsBinary,
                                    Integer expectedEpoch) {
        String partition = partitionName(connectionID, authorizationID);
        if (partition == null || retiredPartitions.contains(partition)
                || (expectedEpoch != null && expectedEpoch != clearEpoch)
                || key == null || key.isEmpty() || originalData == null
                || originalData.length == 0 || originalData.length > maxItemBytes
                || fileName == null || fileName.isEmpty() || fileName.contains("/")
                || fileName.contains("\\") || fileName.equals(".") || fileName.equals("..")) {
            return;
        }
        File partDir = partitionDirectory(partition);
        File targetDir = entryDirectory(partition, key);
        File stagingDir = new File(partDir, ".tmp-" + UUID.randomUUID());
        try {
            File origDir = new File(stagingDir, "orig");
            if (!origDir.mkdirs() && !origDir.isDirectory()) return;
            writeAtomic(new File(origDir, fileName), originalData);
            long totalBytes = originalData.length;
            boolean hasThumbnail = thumbnailJPEG != null && thumbnailJPEG.length > 0;
            if (hasThumbnail) {
                writeAtomic(new File(stagingDir, "thumb.jpg"), thumbnailJPEG);
                totalBytes += thumbnailJPEG.length;
            }
            Map<String, Object> meta = new LinkedHashMap<>();
            meta.put("version", FORMAT_VERSION);
            meta.put("key", key);
            meta.put("kind", kind);
            meta.put("mime", mime);
            meta.put("preview", preview);
            meta.put("size", originalData.length);
            if (statSize != null) meta.put("statSize", statSize);
            if (statMtimeMs != null) meta.put("statMtimeMs", statMtimeMs);
            if (statIsBinary != null) meta.put("statIsBinary", statIsBinary);
            if (width != null && width > 0) meta.put("width", width);
            if (height != null && height > 0) meta.put("height", height);
            meta.put("hasThumbnail", hasThumbnail);
            meta.put("fileName", fileName);
            meta.put("accessedAt", System.currentTimeMillis());
            meta.put("storedBytes", totalBytes);
            writeAtomic(new File(stagingDir, "meta.json"), NativeHandlersJson.stringify(meta).getBytes(StandardCharsets.UTF_8));
            deleteTree(targetDir);
            if (!stagingDir.renameTo(targetDir)) {
                Files.move(stagingDir.toPath(), targetDir.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            pruneLocked();
        } catch (Exception ignored) {
            deleteTree(stagingDir);
        }
    }

    static final class CachedIcon {
        final String mime;
        final byte[] data;

        CachedIcon(String mime, byte[] data) {
            this.mime = mime;
            this.data = data;
        }
    }

    synchronized CachedIcon lookupProjectIcon(String connectionID, String authorizationID, String key) {
        String partition = partitionName(connectionID, authorizationID);
        if (partition == null || key == null || key.isEmpty()) return null;
        File dir = iconDirectory(partition, key);
        File metaFile = new File(dir, "meta.json");
        File dataFile = new File(dir, "icon.bin");
        if (!metaFile.isFile() || !dataFile.isFile()) return null;
        try {
            Map<String, Object> meta = ResourceJson.object(ResourceJson.parse(new String(Files.readAllBytes(metaFile.toPath()), StandardCharsets.UTF_8)));
            if (meta == null) { deleteTree(dir); return null; }
            Long version = ResourceJson.integer(meta.get("version"), 1, 100);
            String storedKey = ResourceJson.text(meta.get("key"));
            String mime = ResourceJson.text(meta.get("mime"));
            if (version == null || version != FORMAT_VERSION || !key.equals(storedKey) || mime == null) {
                deleteTree(dir);
                return null;
            }
            byte[] bytes = Files.readAllBytes(dataFile.toPath());
            if (bytes.length == 0) {
                deleteTree(dir);
                return null;
            }
            meta.put("accessedAt", System.currentTimeMillis());
            writeAtomic(metaFile, NativeHandlersJson.stringify(meta).getBytes(StandardCharsets.UTF_8));
            return new CachedIcon(mime, bytes);
        } catch (Exception ignored) {
            deleteTree(dir);
            return null;
        }
    }

    synchronized void storeProjectIcon(String connectionID, String authorizationID, String key, String mime, byte[] data,
                                       int maxIconBytes, Integer expectedEpoch) {
        String partition = partitionName(connectionID, authorizationID);
        if (partition == null || retiredPartitions.contains(partition)
                || (expectedEpoch != null && expectedEpoch != clearEpoch)
                || key == null || key.isEmpty() || mime == null || data == null
                || data.length == 0 || data.length > maxIconBytes) {
            return;
        }
        File partDir = partitionDirectory(partition);
        File targetDir = iconDirectory(partition, key);
        File stagingDir = new File(partDir, ".tmp-icon-" + UUID.randomUUID());
        try {
            if (!stagingDir.mkdirs() && !stagingDir.isDirectory()) return;
            writeAtomic(new File(stagingDir, "icon.bin"), data);
            Map<String, Object> meta = new LinkedHashMap<>();
            meta.put("version", FORMAT_VERSION);
            meta.put("key", key);
            meta.put("mime", mime);
            meta.put("accessedAt", System.currentTimeMillis());
            meta.put("storedBytes", (long) data.length);
            writeAtomic(new File(stagingDir, "meta.json"), NativeHandlersJson.stringify(meta).getBytes(StandardCharsets.UTF_8));
            deleteTree(targetDir);
            if (!stagingDir.renameTo(targetDir)) {
                Files.move(stagingDir.toPath(), targetDir.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            pruneLocked();
        } catch (Exception ignored) {
            deleteTree(stagingDir);
        }
    }

    synchronized void materialize(File cachedOriginal, File destination) throws IOException {
        File parent = destination.getParentFile();
        if (parent != null && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("Unable to create lease directory");
        }
        Files.copy(cachedOriginal.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING);
    }

    public synchronized void retireAuthorization(String connectionID, String authorizationID) throws IOException {
        String partition = partitionName(connectionID, authorizationID);
        if (partition == null) return;
        retiredPartitions.add(partition);
        File dir = partitionDirectory(partition);
        if (dir.exists()) {
            deleteTree(dir);
            if (dir.exists()) throw new IOException("Unable to retire resource image cache partition");
        }
    }

    public synchronized void clearAll() throws IOException {
        clearEpoch++;
        if (root.exists()) {
            deleteTree(root);
            if (root.exists()) throw new IOException("Unable to clear resource image cache");
        }
    }

    private File partitionDirectory(String partition) { return new File(root, partition); }
    private File entryDirectory(String partition, String key) { return new File(partitionDirectory(partition), "r-" + key); }
    private File iconDirectory(String partition, String key) { return new File(partitionDirectory(partition), "i-" + key); }

    private static final class EntryRecord {
        final File dir;
        final long accessedAt;
        final long bytes;
        EntryRecord(File dir, long accessedAt, long bytes) {
            this.dir = dir;
            this.accessedAt = accessedAt;
            this.bytes = bytes;
        }
    }

    private void pruneLocked() {
        File[] partitions = root.listFiles();
        if (partitions == null) return;
        List<EntryRecord> records = new ArrayList<>();
        long totalBytes = 0;
        for (File part : partitions) {
            File[] items = part.listFiles();
            if (items == null) continue;
            for (File item : items) {
                if (item.getName().startsWith(".tmp-")) {
                    deleteTree(item);
                    continue;
                }
                File metaFile = new File(item, "meta.json");
                try {
                    Map<String, Object> meta = ResourceJson.object(ResourceJson.parse(new String(Files.readAllBytes(metaFile.toPath()), StandardCharsets.UTF_8)));
                    long accessed = meta != null && meta.get("accessedAt") instanceof Number ? ((Number) meta.get("accessedAt")).longValue() : -1L;
                    long bytes = meta != null && meta.get("storedBytes") instanceof Number ? ((Number) meta.get("storedBytes")).longValue() : -1L;
                    if (accessed >= 0 && bytes >= 0) {
                        records.add(new EntryRecord(item, accessed, bytes));
                        totalBytes += bytes;
                    } else {
                        deleteTree(item);
                    }
                } catch (Exception ignored) {
                    deleteTree(item);
                }
            }
        }
        if (records.size() <= maxEntries && totalBytes <= maxBytes) return;
        records.sort(Comparator.comparingLong(r -> r.accessedAt));
        int remainingCount = records.size();
        long remainingBytes = totalBytes;
        for (EntryRecord record : records) {
            if (remainingCount <= maxEntries && remainingBytes <= maxBytes) break;
            deleteTree(record.dir);
            remainingCount--;
            remainingBytes -= record.bytes;
        }
    }

    private static void writeAtomic(File target, byte[] bytes) throws IOException {
        File temp = new File(target.getParentFile(), "." + target.getName() + "." + UUID.randomUUID() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(bytes);
            out.getFD().sync();
        } catch (IOException failure) {
            temp.delete();
            throw failure;
        }
        try {
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException fallback) {
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        file.delete();
    }

    private static String sha256Hex(String text) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        } catch (Exception impossible) {
            throw new RuntimeException(impossible);
        }
    }
}
