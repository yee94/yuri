package com.yee94.yuri.nsh;

import com.longbridge.nsh.NshView;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class DraftStorage {
    private static final int MAX_BYTES = 5 * 1024 * 1024;
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();

    static void install(NshView view, File filesDirectory) {
        File directory = new File(filesDirectory, "drafts-v1");
        view.handle("draftStorage.read", (input, reply) -> IO.execute(() -> {
            try {
                Map<?, ?> args = arguments(input, false);
                byte[] bytes = Files.readAllBytes(file(directory, (String) args.get("key")).toPath());
                reply.resolve(new String(bytes, StandardCharsets.UTF_8));
            } catch (NoSuchFileException missing) {
                reply.resolve(null);
            } catch (IllegalArgumentException invalid) {
                reply.reject("draft_storage_invalid_request");
            } catch (Exception failure) {
                reply.reject("draft_storage_read_failed");
            }
        }));
        view.handle("draftStorage.write", (input, reply) -> IO.execute(() -> {
            try {
                Map<?, ?> args = arguments(input, true);
                byte[] bytes = ((String) args.get("value")).getBytes(StandardCharsets.UTF_8);
                if (bytes.length > MAX_BYTES) throw new IOException();
                write(file(directory, (String) args.get("key")), bytes);
                reply.resolve(true);
            } catch (IllegalArgumentException invalid) {
                reply.reject("draft_storage_invalid_request");
            } catch (Exception failure) {
                reply.reject("draft_storage_write_failed");
            }
        }));
        view.setParams(Map.of("draftStorage", true));
    }

    private static Map<?, ?> arguments(Object input, boolean writing) {
        if (!(input instanceof Map<?, ?> args) || !args.keySet().equals(writing ? Set.of("key", "value") : Set.of("key"))
                || !(args.get("key") instanceof String key) || key.getBytes(StandardCharsets.UTF_8).length > 128 * 1024
                || !(key.startsWith("nsh:chat-draft:v1:") || key.startsWith("nsh:new-session:v1:"))
                || writing && !(args.get("value") instanceof String)) throw new IllegalArgumentException();
        return args;
    }

    private static File file(File directory, String key) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(key.getBytes(StandardCharsets.UTF_8));
        StringBuilder name = new StringBuilder();
        for (byte digit : hash) name.append(Character.forDigit((digit & 0xff) >>> 4, 16)).append(Character.forDigit(digit & 0xf, 16));
        return new File(directory, name + ".json");
    }

    private static void write(File file, byte[] bytes) throws IOException {
        File directory = file.getParentFile();
        Files.createDirectories(directory.toPath());
        File temporary = File.createTempFile(file.getName(), ".tmp", directory);
        try {
            try (FileOutputStream output = new FileOutputStream(temporary)) {
                output.write(bytes);
                output.getFD().sync();
            }
            Files.move(temporary.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(temporary.toPath());
        }
    }
}
