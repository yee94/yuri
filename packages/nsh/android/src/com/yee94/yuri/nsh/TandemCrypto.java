package com.yee94.yuri.nsh;

import dev.yee94.tandem.TandemNative;
import dev.yee94.tandem.TandemTransit;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * Thin Java wrapper over the official Tandem Embedded Network SDK JNI ABI
 * (`libtandem_sdk.so`, `libtandem_jni.so`, and `libyuri_tandem_jni.so`).
 * All Ed25519, X25519, crypto_box_seal_open, crypto_kx, and TDL1/TDP2 XChaCha20-Poly1305
 * operations execute inside official `libtandem_sdk`; zero custom protocol crypto in Java.
 */
public final class TandemCrypto {
    public static final int TDP2_DATA = 2;
    public static final int TDP2_FIN = 3;
    public static final int TDP2_RESET = 4;

    private static final SecureRandom RNG = new SecureRandom();
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    private static volatile boolean nativeReady = false;
    private static volatile long capabilities;
    private static volatile RuntimeException nativeInitError = null;

    // Dedicated single-thread runtime executor owning tandem_rt_thread_enter() for Blood FFI safety.
    private static final ExecutorService RT_WORKER = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(() -> {
            try {
                // Triggers static initializer of TandemNative (loads libtandem_sdk + libtandem_jni)
                int rc = TandemNative.threadEnter();
                if (rc != 0) {
                    nativeInitError = new IllegalStateException("tandem_rt_thread_enter failed: " + rc);
                } else {
                    int major = TandemNative.abiMajor();
                    long caps = TandemNative.capabilities();
                    if (major != TandemNative.ABI_MAJOR) {
                        nativeInitError = new IllegalStateException("Tandem ABI major mismatch: " + major);
                    } else if ((caps & TandemNative.CAP_BASE) != TandemNative.CAP_BASE) {
                        nativeInitError = new IllegalStateException("Tandem SDK capabilities mismatch: 0x" + Long.toHexString(caps));
                    } else {
                        System.loadLibrary("yuri_tandem_jni");
                        capabilities = caps;
                        nativeReady = true;
                    }
                }
            } catch (Throwable err) {
                nativeInitError = new IllegalStateException("Failed to load official Tandem SDK: " + err.getMessage(), err);
            }
            r.run();
        }, "yuri-tandem-sdk-rt");
        t.setDaemon(true);
        return t;
    });

    private static native byte[] nativeCryptoOp(byte[] reqUtf8);
    private static native int nativeRecordFeed(int format, byte[] input, int offset, int count, ByteBuffer scratch, int[] state);
    private static native byte[] nativeRecordEncode(int format, int kind, int seq, byte[] input);

    static byte[] encodeRecord(boolean service, int kind, int seq, byte[] input) {
        byte[] encoded = execNative(() -> nativeRecordEncode(service ? 1 : 0, kind, seq, input));
        if (encoded == null) throw new IllegalArgumentException("Invalid Tandem record");
        return encoded;
    }

    static final class RecordDecoder {
        private final int format;
        private final int header;
        private final int[] state = new int[6];
        private ByteBuffer scratch = ByteBuffer.allocateDirect(9);

        RecordDecoder(boolean service) {
            format = service ? 1 : 0;
            header = service ? 9 : 4;
        }

        int kind() { return state[2]; }
        int consumed() { return state[1]; }
        void finish() throws java.io.IOException {
            if (state[0] != 0) throw new java.io.IOException("Truncated Tandem record");
        }

        byte[] next(byte[] input, int offset, int count) throws java.io.IOException {
            int rc = execNative(() -> {
                int status = nativeRecordFeed(format, input, offset, count, scratch, state);
                if (status == -2 && state[4] > scratch.capacity()) {
                    ByteBuffer grown = ByteBuffer.allocateDirect(state[4]);
                    scratch.clear().limit(state[0]);
                    grown.put(scratch);
                    scratch = grown;
                    status = nativeRecordFeed(format, input, offset, count, scratch, state);
                }
                return status;
            });
            if (rc == -12) return null;
            if (rc != 0 || consumed() <= 0) throw new java.io.IOException("Invalid Tandem record");
            if (state[5] != 0) return Arrays.copyOfRange(input, offset + header, offset + state[4]);
            byte[] result = new byte[state[4] - header];
            scratch.clear().position(header);
            scratch.get(result);
            return result;
        }
    }
    private static native byte[] nativeFrameSeal(byte[] txKey, int kind, int streamId, long seq, byte[] payload);
    private static native byte[] nativeFrameOpen(byte[] rxKey, byte[] wire);

    private TandemCrypto() {}

    public static final class Keypair {
        public final byte[] seed;      // 32 bytes
        public final byte[] publicKey; // 32 bytes
        public final byte[] secretKey; // 64 bytes (seed || publicKey)

        Keypair(byte[] seed, byte[] publicKey, byte[] secretKey) {
            this.seed = seed;
            this.publicKey = publicKey;
            this.secretKey = secretKey;
        }

        public String seedHex() { return toHex(seed); }
        public String pkHex() { return toHex(publicKey); }
        public String skHex() { return toHex(secretKey); }
    }

    public static final class EphemeralPair {
        public final byte[] publicKey; // 32 bytes X25519 pk
        public final byte[] secretKey; // 32 bytes X25519 sk

        EphemeralPair(byte[] publicKey, byte[] secretKey) {
            this.publicKey = publicKey;
            this.secretKey = secretKey;
        }

        public String pkHex() { return toHex(publicKey); }
        public String skHex() { return toHex(secretKey); }
    }

    public static final class SessionKeys {
        public final byte[] rxKey; // 32 bytes
        public final byte[] txKey; // 32 bytes

        SessionKeys(byte[] rxKey, byte[] txKey) {
            this.rxKey = rxKey;
            this.txKey = txKey;
        }
    }

    public static final class DecryptedFrame {
        public final int kind;
        public final int streamId;
        public final long seq;
        public final byte[] payload;

        DecryptedFrame(int kind, int streamId, long seq, byte[] payload) {
            this.kind = kind;
            this.streamId = streamId;
            this.seq = seq;
            this.payload = payload;
        }
    }

    private static <T> T execNative(Callable<T> task) {
        Future<T> fut = RT_WORKER.submit(() -> {
            if (!nativeReady) {
                RuntimeException err = nativeInitError;
                throw err != null ? err : new IllegalStateException("Official Tandem native SDK is not initialized");
            }
            return task.call();
        });
        try {
            return fut.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted waiting for Tandem SDK", e);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause instanceof RuntimeException re) throw re;
            throw new IllegalStateException(cause != null ? cause.getMessage() : "Tandem SDK call failed", cause);
        }
    }

    public static void verifyNativeSdk() {
        execNative(() -> {
            int major = TandemNative.abiMajor();
            long caps = TandemNative.capabilities();
            if (major != TandemNative.ABI_MAJOR || (caps & TandemNative.CAP_BASE) != TandemNative.CAP_BASE) {
                throw new IllegalStateException("Incompatible libtandem_sdk ABI " + major + " caps=" + caps);
            }
            return Boolean.TRUE;
        });
    }

    static boolean supportsNativeSelection() {
        if (!nativeReady) verifyNativeSdk();
        return (capabilities & TandemNative.CAP_ADAPTIVE_ROUTING) != 0;
    }

    static boolean supportsTransit() { return (capabilities & TandemNative.CAP_RELAY_SET) != 0; }

    static TandemTransit controller(Map<String,Object> self, byte[] seed, boolean lan) {
        if (!supportsTransit()) return null;
        return new TandemTransit(capabilities, self, lan, true, new TandemTransit.Crypto() {
            public String sign(String message) { return signHex(seed, message); }
            public boolean verify(String key, String message, String proof) { return verifyHex(key, message, proof); }
            public byte[] seal(String key, String message) {
                var box = cryptoOp(Map.of("op", "seal", "pkHex", key, "message", message));
                return fromHex(RuntimeBridgeJson.string(box.get("cipherHex")));
            }
        }, new TandemTransit.Json() {
            public String encode(Object value) throws Exception { return RuntimeBridgeJson.stringify(value); }
            public Map<String,Object> decode(String value) throws Exception { return RuntimeBridgeJson.object(RuntimeBridgeJson.parse(value)); }
        });
    }

    // Scope the SDK handle to the current snapshot, including its policy and network.
    static List<?> selectRoutes(Map<String, Object> config, List<Map<String, Object>> eligible) {
        try {
            byte[] cfg = RuntimeBridgeJson.stringify(config).getBytes(StandardCharsets.UTF_8);
            byte[] req = RuntimeBridgeJson.stringify(Map.of("op", "select", "eligible", eligible,
                "preferDirect", true, "nowMs", System.currentTimeMillis())).getBytes(StandardCharsets.UTF_8);
            byte[] raw = execNative(() -> {
                long handle = TandemNative.networkOpen(cfg);
                if (handle == 0) throw new IllegalStateException("Tandem networkOpen failed");
                try { return TandemNative.networkOp(handle, req); }
                finally { TandemNative.networkClose(handle); }
            });
            if (raw == null) throw new IllegalStateException("Tandem networkOp failed");
            Map<String, Object> result = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(raw, StandardCharsets.UTF_8)));
            if (result == null || !(Boolean.TRUE.equals(result.get("ok")) || "unavailable".equals(result.get("error")))
                || !(result.get("routes") instanceof List<?> routes)) throw new IllegalStateException("Invalid Tandem selection");
            return routes;
        } catch (RuntimeBridgeFailure e) {
            throw new IllegalStateException("Invalid Tandem selection", e);
        }
    }

    private static Map<String, Object> cryptoOp(Map<String, Object> req) {
        byte[] reqBytes;
        try {
            reqBytes = RuntimeBridgeJson.stringify(req).getBytes(StandardCharsets.UTF_8);
        } catch (RuntimeBridgeFailure e) {
            throw new IllegalArgumentException("Invalid Tandem crypto request", e);
        }
        byte[] raw = execNative(() -> nativeCryptoOp(reqBytes));
        if (raw == null || raw.length == 0) {
            throw new IllegalStateException("libtandem_sdk tandem_crypto_op returned null");
        }
        Map<String, Object> parsed;
        try {
            parsed = RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(raw, StandardCharsets.UTF_8)));
        } catch (RuntimeBridgeFailure e) {
            throw new IllegalStateException("Invalid JSON from libtandem_sdk", e);
        }
        if (parsed == null || !Boolean.TRUE.equals(parsed.get("ok"))) {
            String err = parsed != null ? RuntimeBridgeJson.string(parsed.get("error")) : "crypto_op_failed";
            throw new SecurityException("Tandem crypto op failed: " + (err != null ? err : "unknown"));
        }
        return parsed;
    }

    // ---- Hex / Little-Endian / Platform SHA-256 Utilities ----

    public static String toHex(byte[] data) {
        char[] out = new char[data.length * 2];
        for (int i = 0; i < data.length; i++) {
            int b = data[i] & 0xff;
            out[i * 2] = HEX[b >>> 4];
            out[i * 2 + 1] = HEX[b & 0x0f];
        }
        return new String(out);
    }

    public static byte[] fromHex(String hex) {
        if (hex == null) return null;
        String s = hex.trim();
        if ((s.length() & 1) != 0) return null;
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) {
            int hi = Character.digit(s.charAt(i * 2), 16);
            int lo = Character.digit(s.charAt(i * 2 + 1), 16);
            if (hi < 0 || lo < 0) return null;
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    public static String randomHex(int byteCount) {
        try {
            Map<String, Object> req = new LinkedHashMap<>();
            req.put("op", "random_hex");
            req.put("byteLen", Math.max(1, byteCount));
            String hex = RuntimeBridgeJson.string(cryptoOp(req).get("hex"));
            if (hex != null && !hex.isEmpty()) return hex;
        } catch (RuntimeException ignored) {
            // Fall back to OS SecureRandom only if called before native init.
        }
        byte[] buf = new byte[Math.max(1, byteCount)];
        RNG.nextBytes(buf);
        return toHex(buf);
    }

    public static String sha256Hex(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            return toHex(md.digest(data));
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    public static void storeU32LE(byte[] buf, int off, int v) {
        buf[off] = (byte) (v & 0xff);
        buf[off + 1] = (byte) ((v >>> 8) & 0xff);
        buf[off + 2] = (byte) ((v >>> 16) & 0xff);
        buf[off + 3] = (byte) ((v >>> 24) & 0xff);
    }

    public static int loadU32LE(byte[] buf, int off) {
        return (buf[off] & 0xff)
            | ((buf[off + 1] & 0xff) << 8)
            | ((buf[off + 2] & 0xff) << 16)
            | ((buf[off + 3] & 0xff) << 24);
    }

    // ---- Official Tandem SDK Crypto Primitives ----

    public static Keypair generateKeypair() {
        Map<String, Object> res = cryptoOp(Map.of("op", "keygen"));
        byte[] seed = fromHex(RuntimeBridgeJson.string(res.get("seedHex")));
        byte[] pk = fromHex(RuntimeBridgeJson.string(res.get("pkHex")));
        byte[] sk = fromHex(RuntimeBridgeJson.string(res.get("skHex")));
        if (seed == null || seed.length != 32 || pk == null || pk.length != 32 || sk == null || sk.length != 64) {
            throw new IllegalStateException("Invalid keygen output from libtandem_sdk");
        }
        return new Keypair(seed, pk, sk);
    }

    public static Keypair keypairFromSeed(byte[] seed) {
        if (seed == null || seed.length != 32) throw new IllegalArgumentException("Invalid Ed25519 seed");
        Map<String, Object> res = cryptoOp(Map.of("op", "keypair_from_seed", "seedHex", toHex(seed)));
        byte[] pk = fromHex(RuntimeBridgeJson.string(res.get("pkHex")));
        byte[] sk = fromHex(RuntimeBridgeJson.string(res.get("skHex")));
        if (pk == null || pk.length != 32 || sk == null || sk.length != 64) {
            throw new IllegalStateException("Invalid keypair_from_seed output from libtandem_sdk");
        }
        return new Keypair(seed.clone(), pk, sk);
    }

    static byte[] serviceJoin(byte[] seed, String peer, byte[] challenge, Map<String, Object> match) {
        Keypair key = keypairFromSeed(seed);
        Map<String, Object> request = new java.util.LinkedHashMap<>();
        request.put("op", "service_join");
        request.put("client", true);
        request.put("skHex", key.skHex());
        request.put("deviceId", key.pkHex());
        request.put("peerPkHex", peer);
        request.put("pkHex", match.get("pkHex"));
        request.put("challengeHex", toHex(challenge));
        request.put("rendezvous", match.get("rendezvous"));
        return fromHex(RuntimeBridgeJson.string(cryptoOp(request).get("cipherHex")));
    }

    public static String signHex(byte[] seed, String message) {
        Keypair kp = keypairFromSeed(seed);
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("op", "sign");
        req.put("skHex", kp.skHex());
        req.put("message", message);
        String sigHex = RuntimeBridgeJson.string(cryptoOp(req).get("sigHex"));
        if (sigHex == null || sigHex.isEmpty()) {
            throw new IllegalStateException("Empty signature from libtandem_sdk");
        }
        return sigHex;
    }

    public static boolean verifyHex(String pkHex, String message, String sigHex) {
        try {
            Map<String, Object> req = new LinkedHashMap<>();
            req.put("op", "verify");
            req.put("pkHex", pkHex);
            req.put("message", message);
            req.put("sigHex", sigHex);
            return Boolean.TRUE.equals(cryptoOp(req).get("valid"));
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    public static String unsealHex(byte[] recipientSeed, byte[] recipientEdPk, String cipherHex) {
        if (recipientSeed == null || recipientSeed.length != 32 || recipientEdPk == null || recipientEdPk.length != 32) {
            throw new IllegalArgumentException("Invalid recipient key");
        }
        byte[] sk = new byte[64];
        System.arraycopy(recipientSeed, 0, sk, 0, 32);
        System.arraycopy(recipientEdPk, 0, sk, 32, 32);
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("op", "unseal");
        req.put("skHex", toHex(sk));
        req.put("cipherHex", cipherHex);
        String pt = RuntimeBridgeJson.string(cryptoOp(req).get("plaintext"));
        if (pt == null) throw new SecurityException("libtandem_sdk unseal returned null");
        return pt;
    }

    public static EphemeralPair generateEphemeral() {
        Map<String, Object> res = cryptoOp(Map.of("op", "ephemeral"));
        byte[] pk = fromHex(RuntimeBridgeJson.string(res.get("pkHex")));
        byte[] sk = fromHex(RuntimeBridgeJson.string(res.get("skHex")));
        if (pk == null || pk.length != 32 || sk == null || sk.length != 32) {
            throw new IllegalStateException("Invalid ephemeral output from libtandem_sdk");
        }
        return new EphemeralPair(pk, sk);
    }

    public static SessionKeys deriveClientSessionKeys(EphemeralPair local, String peerPkHex) {
        Map<String, Object> req = new LinkedHashMap<>();
        req.put("op", "derive_session_keys");
        req.put("client", true);
        req.put("pkHex", local.pkHex());
        req.put("skHex", local.skHex());
        req.put("peerPkHex", peerPkHex);
        Map<String, Object> res = cryptoOp(req);
        byte[] rx = fromHex(RuntimeBridgeJson.string(res.get("rxHex")));
        byte[] tx = fromHex(RuntimeBridgeJson.string(res.get("txHex")));
        if (rx == null || rx.length != 32 || tx == null || tx.length != 32) {
            throw new IllegalStateException("Invalid session keys from libtandem_sdk");
        }
        return new SessionKeys(rx, tx);
    }

    // ---- Official TDL1/TDP2 Authenticated Framing (`tandem_frame_seal` / `tandem_frame_open`) ----

    public static byte[] sealTdl1Frame(byte[] txKey, int kind, int streamId, long seq, byte[] payload) {
        if (txKey == null || txKey.length != 32) throw new IllegalArgumentException("Invalid txKey");
        byte[] body = payload != null ? payload : new byte[0];
        byte[] wire = execNative(() -> nativeFrameSeal(txKey, kind, streamId, seq, body));
        if (wire == null || wire.length == 0) {
            throw new IllegalStateException("libtandem_sdk tandem_frame_seal failed");
        }
        return wire;
    }

    public static DecryptedFrame openTdl1Frame(byte[] rxKey, byte[] wire) {
        if (rxKey == null || rxKey.length != 32) throw new IllegalArgumentException("Invalid rxKey");
        if (wire == null || wire.length == 0) throw new SecurityException("Empty TDL1 wire frame");
        byte[] packed = execNative(() -> nativeFrameOpen(rxKey, wire));
        if (packed == null || packed.length < 13) {
            throw new SecurityException("TDL1/TDP2 authentication failed");
        }
        int kind = packed[0] & 0xff;
        int streamId = ((packed[1] & 0xff) << 24)
            | ((packed[2] & 0xff) << 16)
            | ((packed[3] & 0xff) << 8)
            | (packed[4] & 0xff);
        long seq = ((long) (packed[5] & 0xff) << 56)
            | ((long) (packed[6] & 0xff) << 48)
            | ((long) (packed[7] & 0xff) << 40)
            | ((long) (packed[8] & 0xff) << 32)
            | ((long) (packed[9] & 0xff) << 24)
            | ((long) (packed[10] & 0xff) << 16)
            | ((long) (packed[11] & 0xff) << 8)
            | (long) (packed[12] & 0xff);
        byte[] payload = Arrays.copyOfRange(packed, 13, packed.length);
        return new DecryptedFrame(kind, streamId, seq, payload);
    }
}
