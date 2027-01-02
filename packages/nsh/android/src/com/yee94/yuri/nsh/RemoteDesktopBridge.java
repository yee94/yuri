package com.yee94.yuri.nsh;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.util.DisplayMetrics;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Ported from RemoteDesktopBridge in ios/RemoteDesktopBridge.swift. Native capture receiver only:
 * no permission prompts, Host settings writes, WebView, stored credential, frame persistence or
 * input replay. A frame is acknowledged only after {@link BitmapFactory} decoded it.
 *
 * <p>Reachability uses {@link ConnectivityManager} instead of NWPathMonitor and falls back to
 * "online" when the host app holds no ACCESS_NETWORK_STATE; the retry/backoff contract is unchanged.
 */
public final class RemoteDesktopBridge {
    private static final Pattern OWNER = Pattern.compile("^desktop-[0-9]{1,16}$");
    private static final Set<String> TERMINAL_CODES = Set.of(
            "disabled", "unsupported", "helper_unavailable", "authentication_required", "permission_denied", "runtime_changed", "local_disconnected");
    private static final Set<String> DEVICE_KINDS = Set.of("desktop", "tablet", "phone");
    private static final Set<String> CURSOR_MODES = Set.of("host", "local");
    private static final Set<String> QUALITY_PRESETS = Set.of("auto", "high", "saver");
    private static final Set<String> POINTER_ACTIONS = Set.of("move", "down", "up", "click", "right");
    private static final Set<String> V1_KEYS = Set.of(
            "Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown",
            "ArrowLeft", "ArrowRight", "Delete", "Home", "End", "PageUp", "PageDown");
    private static final Set<String> W3C_KEY_CODES = buildW3CKeyCodes();
    private static final int MAX_CLIPBOARD_BYTES = 65_536;

    /** Zero-copy native video/JPEG sink implemented by {@code RemoteDesktopSurface}. */
    public interface SurfaceSink {
        boolean isActive();

        boolean deliverVideoFrame(int codec, int flags, int width, int height, long seq, byte[] data, int offset, int length);

        boolean deliverJpegFrame(byte[] data, int offset, int length, int width, int height);

        void resetPresentation();
    }

    private static final ConcurrentHashMap<String, WeakReference<SurfaceSink>> SURFACES = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, Runnable> BIND_HANDLERS = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, Runnable> KEYFRAME_HANDLERS = new ConcurrentHashMap<>();

    public static void registerSurface(String owner, SurfaceSink sink) {
        if (owner == null || owner.isEmpty() || sink == null) return;
        SURFACES.put(owner, new WeakReference<>(sink));
        Runnable onBind = BIND_HANDLERS.get(owner);
        if (onBind != null) onBind.run();
    }

    public static void unregisterSurface(String owner, SurfaceSink sink) {
        if (owner == null || owner.isEmpty()) return;
        SURFACES.computeIfPresent(owner, (key, existing) -> {
            SurfaceSink current = existing.get();
            return (current == null || current == sink) ? null : existing;
        });
    }

    public static void requestKeyframe(String owner) {
        if (owner == null || owner.isEmpty()) return;
        Runnable handler = KEYFRAME_HANDLERS.get(owner);
        if (handler != null) handler.run();
    }

    private static SurfaceSink activeSurface(String owner) {
        WeakReference<SurfaceSink> ref = SURFACES.get(owner);
        if (ref == null) return null;
        SurfaceSink sink = ref.get();
        if (sink == null) {
            SURFACES.remove(owner, ref);
            return null;
        }
        return sink.isActive() ? sink : null;
    }

    private static void clearSurface(String owner) {
        WeakReference<SurfaceSink> ref = SURFACES.get(owner);
        if (ref == null) return;
        SurfaceSink sink = ref.get();
        if (sink != null) sink.resetPresentation();
    }

    private static Set<String> buildW3CKeyCodes() {
        Set<String> codes = new HashSet<>(Arrays.asList(
                "Enter", "Escape", "Backspace", "Tab", "Space",
                "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash",
                "Semicolon", "Quote", "Backquote", "Comma", "Period", "Slash",
                "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
                "Home", "End", "PageUp", "PageDown", "Delete", "Insert",
                "CapsLock", "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight",
                "AltLeft", "AltRight", "MetaLeft", "MetaRight",
                "NumpadEnter", "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadDecimal"
        ));
        for (char c = 'A'; c <= 'Z'; c++) codes.add("Key" + c);
        for (int d = 0; d <= 9; d++) {
            codes.add("Digit" + d);
            codes.add("Numpad" + d);
        }
        for (int f = 1; f <= 12; f++) codes.add("F" + f);
        return Collections.unmodifiableSet(codes);
    }

    private static final class Viewport {
        final int width;
        final int height;
        final double scale;

        Viewport(int width, int height, double scale) {
            this.width = width;
            this.height = height;
            this.scale = scale;
        }
    }

    private static final class DirectLanChannel {
        private static final int MAX_RECORD_LENGTH = 1024 * 1024 + 64;
        private static final byte[] C2H_PREFIX = new byte[] { 0x43, 0x32, 0x48, 0x00 };
        private static final byte[] H2C_PREFIX = new byte[] { 0x48, 0x32, 0x43, 0x00 };

        private final Socket socket;
        private final DataInputStream in;
        private final OutputStream out;
        private final SecretKeySpec keySpec;
        private final Object writeLock = new Object();
        private long txCounter;
        private long lastRxCounter;
        private volatile boolean closed;

        private DirectLanChannel(Socket socket, byte[] keyBytes) throws IOException {
            this.socket = socket;
            this.in = new DataInputStream(socket.getInputStream());
            this.out = socket.getOutputStream();
            this.keySpec = new SecretKeySpec(keyBytes, "AES");
        }

        static DirectLanChannel raceConnect(
                List<String> endpoints,
                byte[] sessionId,
                byte[] keyBytes,
                ExecutorService executor
        ) {
            if (endpoints == null || endpoints.isEmpty() || sessionId == null || sessionId.length != 16
                    || keyBytes == null || keyBytes.length != 32) {
                return null;
            }
            List<InetSocketAddress> targets = new ArrayList<>();
            int limit = Math.min(8, endpoints.size());
            for (int i = 0; i < limit; i++) {
                InetSocketAddress addr = parseEndpoint(endpoints.get(i));
                if (addr != null) targets.add(addr);
            }
            if (targets.isEmpty()) return null;

            Socket winner = raceTcp(targets, 600, executor);
            if (winner == null) return null;
            DirectLanChannel channel = null;
            try {
                winner.setTcpNoDelay(true);
                winner.setSoTimeout(1500);
                channel = new DirectLanChannel(winner, keyBytes);
                channel.out.write(sessionId);
                channel.out.flush();
                channel.sendEncrypted(0x01, "{\"type\":\"direct-auth\"}".getBytes(StandardCharsets.UTF_8));
                Object reply = channel.receive();
                if (!(reply instanceof String)) {
                    channel.close();
                    return null;
                }
                Object parsed = TerminalJson.parse((String) reply);
                if (!(parsed instanceof Map)) {
                    channel.close();
                    return null;
                }
                Map<?, ?> signal = (Map<?, ?>) parsed;
                if (!"transport".equals(signal.get("type")) || !"direct".equals(signal.get("transport"))) {
                    channel.close();
                    return null;
                }
                winner.setSoTimeout(30_000);
                return channel;
            } catch (Exception ignored) {
                if (channel != null) channel.close();
                else closeQuietly(winner);
                return null;
            }
        }

        void sendText(String text) throws RemoteDesktopFailure {
            byte[] body = text.getBytes(StandardCharsets.UTF_8);
            if (body.length > 96 * 1024) throw RemoteDesktopFailure.of("invalid_message");
            try {
                sendEncrypted(0x01, body);
            } catch (Exception error) {
                throw RemoteDesktopFailure.of("connection_failed");
            }
        }

        Object receive() throws RemoteDesktopFailure {
            if (closed) throw RemoteDesktopFailure.of("connection_failed");
            try {
                int recordLen = in.readInt();
                if (recordLen < 12 + 16 + 1 || recordLen > MAX_RECORD_LENGTH) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                byte[] record = new byte[recordLen];
                in.readFully(record);
                if (record[0] != H2C_PREFIX[0] || record[1] != H2C_PREFIX[1]
                        || record[2] != H2C_PREFIX[2] || record[3] != H2C_PREFIX[3]) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                long counter = 0;
                for (int i = 4; i < 12; i++) {
                    counter = (counter << 8) | (record[i] & 0xFFL);
                }
                if (Long.compareUnsigned(counter, lastRxCounter) <= 0) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                byte[] nonce = Arrays.copyOfRange(record, 0, 12);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, keySpec, new GCMParameterSpec(128, nonce));
                byte[] plain = cipher.doFinal(record, 12, recordLen - 12);
                lastRxCounter = counter;
                if (plain.length < 1) throw RemoteDesktopFailure.of("invalid_message");
                int kind = plain[0] & 0xFF;
                if (kind == 0x01) {
                    return new String(plain, 1, plain.length - 1, StandardCharsets.UTF_8);
                }
                if (kind == 0x02 || kind == 0x03) {
                    return Arrays.copyOfRange(plain, 1, plain.length);
                }
                throw RemoteDesktopFailure.of("invalid_message");
            } catch (RemoteDesktopFailure failure) {
                throw failure;
            } catch (Exception error) {
                throw RemoteDesktopFailure.of("connection_failed");
            }
        }

        void close() {
            closed = true;
            closeQuietly(socket);
        }

        private void sendEncrypted(int kind, byte[] body) throws Exception {
            synchronized (writeLock) {
                if (closed) throw new IOException("closed");
                txCounter++;
                byte[] nonce = new byte[12];
                System.arraycopy(C2H_PREFIX, 0, nonce, 0, 4);
                for (int i = 0; i < 8; i++) {
                    nonce[4 + i] = (byte) ((txCounter >>> (56 - i * 8)) & 0xFF);
                }
                byte[] plaintext = new byte[1 + body.length];
                plaintext[0] = (byte) kind;
                System.arraycopy(body, 0, plaintext, 1, body.length);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, keySpec, new GCMParameterSpec(128, nonce));
                byte[] ciphertextAndTag = cipher.doFinal(plaintext);
                int recordLen = 12 + ciphertextAndTag.length;
                byte[] header = new byte[16];
                header[0] = (byte) ((recordLen >>> 24) & 0xFF);
                header[1] = (byte) ((recordLen >>> 16) & 0xFF);
                header[2] = (byte) ((recordLen >>> 8) & 0xFF);
                header[3] = (byte) (recordLen & 0xFF);
                System.arraycopy(nonce, 0, header, 4, 12);
                out.write(header);
                out.write(ciphertextAndTag);
                out.flush();
            }
        }

        private static Socket raceTcp(List<InetSocketAddress> targets, int timeoutMs, ExecutorService executor) {
            AtomicReference<Socket> winner = new AtomicReference<>();
            AtomicBoolean done = new AtomicBoolean(false);
            CountDownLatch settled = new CountDownLatch(1);
            CountDownLatch remaining = new CountDownLatch(targets.size());
            List<Socket> candidates = Collections.synchronizedList(new ArrayList<>());

            for (InetSocketAddress target : targets) {
                executor.execute(() -> {
                    Socket candidate = new Socket();
                    candidates.add(candidate);
                    try {
                        candidate.connect(target, timeoutMs);
                        if (done.compareAndSet(false, true)) {
                            winner.set(candidate);
                            settled.countDown();
                        } else {
                            closeQuietly(candidate);
                        }
                    } catch (IOException ignored) {
                        closeQuietly(candidate);
                    } finally {
                        remaining.countDown();
                        if (remaining.getCount() == 0) {
                            settled.countDown();
                        }
                    }
                });
            }

            try {
                settled.await(timeoutMs, TimeUnit.MILLISECONDS);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
            done.set(true);
            Socket selected = winner.get();
            synchronized (candidates) {
                for (Socket candidate : candidates) {
                    if (candidate != selected) closeQuietly(candidate);
                }
            }
            return selected;
        }

        private static InetSocketAddress parseEndpoint(String value) {
            if (value == null) return null;
            String trimmed = value.trim();
            if (trimmed.isEmpty()) return null;
            String host;
            String portPart;
            if (trimmed.startsWith("[")) {
                int close = trimmed.indexOf(']');
                if (close < 0 || close + 2 >= trimmed.length() || trimmed.charAt(close + 1) != ':') return null;
                host = trimmed.substring(1, close);
                portPart = trimmed.substring(close + 2);
            } else {
                int colon = trimmed.lastIndexOf(':');
                if (colon <= 0 || colon + 1 >= trimmed.length()) return null;
                host = trimmed.substring(0, colon);
                portPart = trimmed.substring(colon + 1);
            }
            if (host.isEmpty()) return null;
            try {
                int port = Integer.parseInt(portPart);
                if (port < 1 || port > 65535) return null;
                return new InetSocketAddress(host, port);
            } catch (NumberFormatException ignored) {
                return null;
            }
        }

        private static void closeQuietly(Socket socket) {
            if (socket == null) return;
            try {
                socket.close();
            } catch (IOException ignored) {
                // Socket teardown errors are harmless.
            }
        }
    }

    public interface SwarmTransportFactory {
        RemoteDesktopTransport open(Map<?, ?> swarmTarget) throws RemoteDesktopFailure;
    }

    private final Activity activity;
    private final HostLeaseProvider leases;
    private final NshView view;
    private volatile SwarmTransportFactory swarmTransportFactory;
    private final Object lock = new Object();
    private final ExecutorService io;
    private final ScheduledExecutorService scheduler;
    private Session session;
    private boolean foreground = true;
    private volatile boolean online = true;
    private volatile boolean destroyed;
    private ConnectivityManager.NetworkCallback network;
    private volatile java.util.function.Consumer<NetworkCapabilities> swarmNetworkObserver;
    private volatile NetworkCapabilities defaultCapabilities;

    private static final class Session {
        final String owner;
        final RemoteDesktopTransport transport;
        final Object writeLock = new Object();
        final Object videoLock = new Object();
        long lastVideoSeq = -1;
        boolean needVideoKey;
        long lastVideoProgress;
        Thread task;
        ScheduledFuture<?> heartbeat;
        ScheduledFuture<?> frameDeadline;
        int queued;
        RemoteDesktopTransport.Socket socket;
        DirectLanChannel direct;
        Future<?> directOfferTask;
        Thread directReader;
        long attempt;
        String attemptError;
        long frameSequence;
        Long pendingFrame;
        boolean live;
        int failures;
        boolean desiredZoom;
        boolean sentZoom;
        boolean zoomSupported;
        boolean videoAckSupported;
        long pendingVideoAckSeq;
        boolean videoAckInFlight;
        boolean syncingZoom;
        boolean fallback;
        boolean helloSent;
        int hostProtocolVersion = 1;
        boolean preferVideo;
        Viewport viewport;
        String deviceKind;
        String cursorMode;
        String quality;
        String transportKind = "tunnel";
        String hostPlatform;
        String activeCodec;
        Boolean virtualDisplay;
        int videoWidth;
        int videoHeight;
        Integer logicalWidth;
        Integer logicalHeight;
        Double scaleFactor;
        Integer rttMs;
        long statsWindowStartMs;
        int statsWindowFrames;
        long statsWindowBytes;
        double measuredFps;
        int measuredBitrateKbps;
        long lastHostStatsAtMs;
        long lastVideoEventAtMs;
        boolean terminal;
        int inputCount;
        long inputWindow;
        long startupDeadline;

        Session(
                String owner,
                RemoteDesktopTransport transport,
                boolean zoomed,
                boolean preferVideo,
                Viewport viewport,
                String deviceKind,
                String cursorMode,
                String quality
        ) {
            this.owner = owner;
            this.transport = transport;
            this.desiredZoom = zoomed;
            this.preferVideo = preferVideo;
            this.viewport = viewport;
            this.deviceKind = deviceKind;
            this.cursorMode = cursorMode;
            this.quality = quality;
        }
    }

    private static final class Decoded {
        final int width;
        final int height;
        final String source;

        Decoded(int width, int height, String source) {
            this.width = width;
            this.height = height;
            this.source = source;
        }
    }

    public RemoteDesktopBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.leases = leases;
        this.view = view;
        this.io = Executors.newCachedThreadPool(daemon("yuri-desktop"));
        this.scheduler = Executors.newScheduledThreadPool(2, daemon("yuri-desktop-scheduler"));
        observeReachability();
    }

    public void setSwarmTransportFactory(SwarmTransportFactory factory) {
        this.swarmTransportFactory = factory;
    }

    // Reuse the existing default-network callback. Do not request or bind a network.
    void setSwarmNetworkObserver(java.util.function.Consumer<NetworkCapabilities> observer) {
        swarmNetworkObserver = observer;
        NetworkCapabilities current = defaultCapabilities;
        if (current != null || !online) observer.accept(current);
    }

    private void publishDefaultNetwork(NetworkCapabilities capabilities) {
        defaultCapabilities = capabilities;
        var observer = swarmNetworkObserver;
        if (observer != null && !destroyed) observer.accept(capabilities);
    }

    private static ThreadFactory daemon(String name) {
        return runnable -> {
            Thread thread = new Thread(runnable, name);
            thread.setDaemon(true);
            return thread;
        };
    }

    public void install() {
        view.handle("remoteDesktop.open", (data, reply) -> dispatch(() -> {
            open(data);
            return true;
        }, reply));
        view.handle("remoteDesktop.close", (data, reply) -> {
            Object owner = data instanceof Map ? ((Map<?, ?>) data).get("owner") : null;
            Session detached = detachSession(owner);
            dispatch(() -> {
                if (detached != null) stopDetachedSession(detached);
                return true;
            }, reply);
        });
        view.handle("remoteDesktop.input", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            boolean live;
            synchronized (lock) {
                live = value.live && (value.lastVideoProgress == 0 || activityUptime() - value.lastVideoProgress < 2_000);
            }
            if (!live) return false;
            Map<String, Object> message = projectInput(data);
            String msgType = String.valueOf(message.get("type"));
            boolean isCoalescable = ("pointer".equals(msgType) && "move".equals(message.get("action")))
                    || "scroll".equals(msgType);
            long now = System.nanoTime() / 1_000_000_000L;
            long attempt;
            synchronized (lock) {
                if (now - value.inputWindow >= 1) {
                    value.inputWindow = now;
                    value.inputCount = 0;
                }
                value.inputCount++;
                if (isCoalescable && (value.inputCount > 256 || value.queued >= 24)) {
                    return true;
                }
                if (value.inputCount > 256) throw RemoteDesktopFailure.of("rate_limited");
                attempt = value.attempt;
            }
            send(message, value, attempt);
            return true;
        }, reply));
        view.handle("remoteDesktop.view", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            Boolean zoomed = booleanValue(data instanceof Map ? ((Map<?, ?>) data).get("zoomed") : null);
            if (zoomed == null) throw RemoteDesktopFailure.of("invalid_message");
            long attempt;
            synchronized (lock) {
                value.desiredZoom = zoomed;
                attempt = value.attempt;
            }
            syncZoom(value, attempt);
            return true;
        }, reply));
        view.handle("remoteDesktop.ack", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            long attempt;
            Object frameValue = data instanceof Map ? ((Map<?, ?>) data).get("frame") : null;
            synchronized (lock) {
                attempt = value.attempt;
                Double frame = number(frameValue);
                if (frame == null || Math.rint(frame) != frame) throw RemoteDesktopFailure.of("invalid_message");
                if (value.pendingFrame == null || value.pendingFrame.doubleValue() != frame) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                value.pendingFrame = null;
                if (value.frameDeadline != null) {
                    value.frameDeadline.cancel(false);
                    value.frameDeadline = null;
                }
            }
            send(Map.of("type", "ack"), value, attempt);
            if (!current(value, attempt)) throw RemoteDesktopFailure.of("connection_failed");
            boolean becameLive = false;
            synchronized (lock) {
                value.failures = 0;
                if (!value.live) {
                    value.live = true;
                    becameLive = true;
                }
            }
            if (becameLive) state(value, "live", null);
            return true;
        }, reply));
        view.handle("remoteDesktop.resize", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            if (!(data instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
            Map<?, ?> args = (Map<?, ?>) data;
            Viewport vp = parseViewport(args);
            if (vp == null) throw RemoteDesktopFailure.of("invalid_message");
            String nextDeviceKind;
            Object rawKind = args.get("deviceKind");
            if (rawKind != null) {
                if (!(rawKind instanceof String) || !DEVICE_KINDS.contains(rawKind)) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                nextDeviceKind = (String) rawKind;
            } else {
                synchronized (lock) {
                    nextDeviceKind = value.deviceKind;
                }
            }
            long attempt;
            boolean shouldSend;
            synchronized (lock) {
                value.viewport = vp;
                value.deviceKind = nextDeviceKind;
                attempt = value.attempt;
                shouldSend = value.helloSent && (value.socket != null || value.direct != null);
            }
            if (shouldSend) {
                Map<String, Object> msg = new LinkedHashMap<>();
                msg.put("type", "resize");
                msg.put("width", vp.width);
                msg.put("height", vp.height);
                msg.put("scale", vp.scale);
                msg.put("deviceKind", nextDeviceKind);
                send(msg, value, attempt);
            }
            return true;
        }, reply));
        view.handle("remoteDesktop.cursorMode", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            Object mode = data instanceof Map ? ((Map<?, ?>) data).get("mode") : null;
            if (!(mode instanceof String) || !CURSOR_MODES.contains(mode)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            long attempt;
            boolean shouldSend;
            synchronized (lock) {
                value.cursorMode = (String) mode;
                attempt = value.attempt;
                shouldSend = value.helloSent && (value.socket != null || value.direct != null);
            }
            if (shouldSend) {
                send(Map.of("type", "cursorMode", "mode", mode), value, attempt);
            }
            return true;
        }, reply));
        view.handle("remoteDesktop.quality", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            Object preset = data instanceof Map ? ((Map<?, ?>) data).get("preset") : null;
            if (!(preset instanceof String) || !QUALITY_PRESETS.contains(preset)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            long attempt;
            boolean shouldSend;
            synchronized (lock) {
                value.quality = (String) preset;
                attempt = value.attempt;
                shouldSend = value.helloSent && (value.socket != null || value.direct != null);
            }
            if (shouldSend) {
                send(Map.of("type", "quality", "preset", preset), value, attempt);
            }
            return true;
        }, reply));
        view.handle("remoteDesktop.clipboard", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            boolean live;
            long attempt;
            synchronized (lock) {
                live = value.live;
                attempt = value.attempt;
            }
            if (!live) throw RemoteDesktopFailure.of("connection_failed");
            if (!(data instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
            Map<?, ?> args = (Map<?, ?>) data;
            Object action = args.get("action");
            if (!(action instanceof String) || (!"set".equals(action) && !"get".equals(action))) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("type", "clipboard");
            payload.put("action", action);
            if ("set".equals(action)) {
                Object text = args.get("text");
                if (!(text instanceof String)
                        || ((String) text).getBytes(StandardCharsets.UTF_8).length > MAX_CLIPBOARD_BYTES) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                payload.put("text", text);
            }
            send(payload, value, attempt);
            return true;
        }, reply));
        view.handle("remoteDesktop.keyframe", (data, reply) -> dispatch(() -> {
            Session value = owned(data);
            long attempt;
            boolean shouldSend;
            synchronized (lock) {
                attempt = value.attempt;
                shouldSend = value.helloSent && (value.socket != null || value.direct != null);
            }
            if (shouldSend) {
                send(Map.of("type", "keyframe"), value, attempt);
            }
            return true;
        }, reply));
    }

    /** onResume/onPause. */
    public void setForeground(boolean active) {
        if (destroyed) return;
        boolean changed;
        synchronized (lock) {
            changed = foreground != active;
            foreground = active;
        }
        if (!changed) return;
        if (active) foreground();
        else background();
    }

    public void invalidate() {
        Session value;
        synchronized (lock) {
            value = session;
        }
        if (value == null) return;
        state(value, "closed", "runtime_changed");
        stopSession();
    }

    public void shutdown() {
        destroyed = true;
        swarmNetworkObserver = null;
        ConnectivityManager manager = activity == null ? null
                : (ConnectivityManager) activity.getSystemService(Activity.CONNECTIVITY_SERVICE);
        ConnectivityManager.NetworkCallback registered = network;
        network = null;
        if (manager != null && registered != null) {
            try {
                manager.unregisterNetworkCallback(registered);
            } catch (RuntimeException ignored) {
                // The callback may already be gone with the process.
            }
        }
        invalidate();
        io.shutdownNow();
        scheduler.shutdownNow();
    }

    private void open(Object data) throws RemoteDesktopFailure {
        synchronized (lock) {
            if (destroyed || !foreground) throw RemoteDesktopFailure.of("invalid_message");
            if (session != null) throw RemoteDesktopFailure.of("occupied");
        }
        if (!(data instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
        Map<?, ?> args = (Map<?, ?>) data;
        Object owner = args.get("owner");
        if (!(owner instanceof String) || !OWNER.matcher((String) owner).matches()) {
            throw RemoteDesktopFailure.of("invalid_message");
        }
        Boolean zoomed = booleanValue(args.get("zoomed"));
        if (zoomed == null) throw RemoteDesktopFailure.of("invalid_message");

        boolean preferVideo = false;
        Object rawPrefer = args.get("preferVideo");
        if (rawPrefer != null) {
            Boolean parsedPrefer = booleanValue(rawPrefer);
            if (parsedPrefer == null) throw RemoteDesktopFailure.of("invalid_message");
            preferVideo = parsedPrefer;
        }

        Viewport viewport;
        Object rawViewport = args.get("viewport");
        if (rawViewport != null) {
            if (!(rawViewport instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
            viewport = parseViewport((Map<?, ?>) rawViewport);
            if (viewport == null) throw RemoteDesktopFailure.of("invalid_message");
        } else {
            viewport = defaultViewport();
        }

        String deviceKind;
        Object rawKind = args.get("deviceKind");
        if (rawKind != null) {
            if (!(rawKind instanceof String) || !DEVICE_KINDS.contains(rawKind)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            deviceKind = (String) rawKind;
        } else {
            deviceKind = defaultDeviceKind();
        }

        String cursorMode = "local";
        Object rawCursor = args.get("cursorMode");
        if (rawCursor != null) {
            if (!(rawCursor instanceof String) || !CURSOR_MODES.contains(rawCursor)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            cursorMode = (String) rawCursor;
        }

        String quality = "auto";
        Object rawQuality = args.get("quality");
        if (rawQuality != null) {
            if (!(rawQuality instanceof String) || !QUALITY_PRESETS.contains(rawQuality)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            quality = (String) rawQuality;
        }

        Object rawSwarmTarget = args.get("swarmTarget");
        Object rawHostId = args.get("hostId");
        boolean wantsSwarm = rawSwarmTarget instanceof Map
                || (rawHostId instanceof String && ((String) rawHostId).startsWith("swarm:"));
        RemoteDesktopTransport transport;
        if (wantsSwarm) {
            SwarmTransportFactory factory = this.swarmTransportFactory;
            if (factory == null || !(rawSwarmTarget instanceof Map)) {
                throw RemoteDesktopFailure.of("unsupported");
            }
            transport = factory.open((Map<?, ?>) rawSwarmTarget);
        } else {
            try {
                HostLease lease = leases.capture(null);
                if (lease == null) throw RemoteDesktopFailure.of("authentication_required");
                transport = RemoteDesktopTransport.of(lease);
            } catch (RemoteDesktopFailure failure) {
                throw failure;
            } catch (Exception error) {
                throw RemoteDesktopFailure.of("authentication_required");
            }
        }
        if (transport == null || !transport.isCurrent()) throw RemoteDesktopFailure.of("connection_failed");
        String ownerStr = (String) owner;
        Session value = new Session(ownerStr, transport, zoomed, preferVideo, viewport, deviceKind, cursorMode, quality);
        synchronized (lock) {
            session = value;
        }
        Runnable requestKey = () -> io.execute(() -> {
            long attempt;
            boolean canSend;
            synchronized (lock) {
                attempt = value.attempt;
                canSend = session == value && value.helloSent && (value.socket != null || value.direct != null);
            }
            if (!canSend) return;
            try {
                send(Map.of("type", "keyframe"), value, attempt);
            } catch (RemoteDesktopFailure ignored) {
                // Best-effort keyframe hint; liveness is enforced by frameDeadline.
            }
        });
        BIND_HANDLERS.put(ownerStr, requestKey);
        KEYFRAME_HANDLERS.put(ownerStr, requestKey);
        start(value);
    }

    private void start(Session value) {
        Thread thread = new Thread(() -> runLoop(value), "yuri-desktop-session-" + value.owner);
        thread.setDaemon(true);
        synchronized (lock) {
            if (session != value) return;
            value.task = thread;
        }
        thread.start();
    }

    private Session owned(Object data) throws RemoteDesktopFailure {
        Session value;
        synchronized (lock) {
            value = session;
        }
        Object owner = data instanceof Map ? ((Map<?, ?>) data).get("owner") : null;
        if (value == null || !(owner instanceof String) || !owner.equals(value.owner) || !value.transport.isCurrent()) {
            throw RemoteDesktopFailure.of("connection_failed");
        }
        synchronized (lock) {
            if (!foreground) throw RemoteDesktopFailure.of("connection_failed");
        }
        return value;
    }

    private boolean current(Session value, long attempt) {
        synchronized (lock) {
            return session == value && value.attempt == attempt && value.transport.isCurrent()
                    && foreground && !Thread.currentThread().isInterrupted();
        }
    }

    private void state(Session value, String phase, String code) {
        Map<String, Object> payload = new LinkedHashMap<>();
        synchronized (lock) {
            if (session != value) return;
            payload.put("owner", value.owner);
            payload.put("type", "state");
            payload.put("phase", phase);
            if (code != null) payload.put("code", code);
            if (value.activeCodec != null) payload.put("codec", value.activeCodec);
            if (value.hostProtocolVersion >= 2 || !"tunnel".equals(value.transportKind)) {
                payload.put("transport", value.transportKind);
            }
            if (value.hostPlatform != null) payload.put("platform", value.hostPlatform);
            if (value.virtualDisplay != null) payload.put("virtualDisplay", value.virtualDisplay);
            if (value.videoWidth > 0 && value.videoHeight > 0) {
                payload.put("width", (long) value.videoWidth);
                payload.put("height", (long) value.videoHeight);
            }
            if (value.logicalWidth != null) payload.put("logicalWidth", value.logicalWidth.longValue());
            if (value.logicalHeight != null) payload.put("logicalHeight", value.logicalHeight.longValue());
            if (value.scaleFactor != null) payload.put("scaleFactor", value.scaleFactor);
        }
        view.send("remoteDesktop.event", payload);
    }

    private void stopAttempt(Session value) {
        RemoteDesktopTransport.Socket socket;
        DirectLanChannel direct;
        Future<?> offerTask;
        Thread directReader;
        synchronized (lock) {
            value.attempt++;
            value.live = false;
            value.lastVideoSeq = -1;
            value.needVideoKey = false;
            value.lastVideoProgress = 0;
            value.pendingFrame = null;
            value.syncingZoom = false;
            value.helloSent = false;
            value.transportKind = "tunnel";
            if (value.heartbeat != null) {
                value.heartbeat.cancel(false);
                value.heartbeat = null;
            }
            if (value.frameDeadline != null) {
                value.frameDeadline.cancel(false);
                value.frameDeadline = null;
            }
            offerTask = value.directOfferTask;
            value.directOfferTask = null;
            directReader = value.directReader;
            value.directReader = null;
            direct = value.direct;
            value.direct = null;
            value.queued = 0;
            socket = value.socket;
            value.socket = null;
        }
        if (offerTask != null) offerTask.cancel(true);
        if (directReader != null) directReader.interrupt();
        if (direct != null) direct.close();
        if (socket != null) socket.close();
    }

    private void failAttempt(Session value, long attempt, String code) {
        RemoteDesktopTransport.Socket socket;
        DirectLanChannel direct;
        synchronized (lock) {
            if (!current(value, attempt)) return;
            value.attemptError = code;
            value.live = false;
            socket = value.socket;
            direct = value.direct;
            value.direct = null;
        }
        if (direct != null) direct.close();
        if (socket != null) socket.close();
    }

    private Session detachSession(Object owner) {
        if (!(owner instanceof String)) return null;
        synchronized (lock) {
            if (session == null || !owner.equals(session.owner)) return null;
            Session value = session;
            session = null;
            return value;
        }
    }

    private void stopDetachedSession(Session value) {
        BIND_HANDLERS.remove(value.owner);
        KEYFRAME_HANDLERS.remove(value.owner);
        clearSurface(value.owner);
        Thread task;
        synchronized (lock) {
            task = value.task;
            value.task = null;
        }
        if (task != null) task.interrupt();
        stopAttempt(value);
    }

    private void stopSession() {
        Session value;
        synchronized (lock) {
            value = session;
            session = null;
        }
        if (value == null) return;
        stopDetachedSession(value);
    }

    private void background() {
        Session value;
        synchronized (lock) {
            value = session;
        }
        if (value == null) return;
        if (!value.terminal) state(value, "paused", null);
        Thread task;
        synchronized (lock) {
            task = value.task;
            value.task = null;
        }
        if (task != null) task.interrupt();
        stopAttempt(value);
    }

    private void foreground() {
        Session value;
        synchronized (lock) {
            value = session;
        }
        // The native boundary also recovers if the app was suspended before handling its
        // background effect. It never revives an explicitly denied session.
        if (value == null || value.task != null || value.terminal) return;
        if (!value.transport.isCurrent()) {
            invalidate();
            return;
        }
        start(value);
    }

    private void runLoop(Session value) {
        String lastError = null;
        try {
            while (!Thread.currentThread().isInterrupted()) {
                synchronized (lock) {
                    if (session != value) break;
                }
                if (!value.transport.isCurrent()) {
                    synchronized (lock) {
                        value.terminal = true;
                    }
                    state(value, "closed", "runtime_changed");
                    break;
                }
                if (!online) {
                    state(value, "closed", lastError == null ? "connection_failed" : lastError);
                    if (!retryWait(value, 60)) break;
                    continue;
                }
                long attempt;
                synchronized (lock) {
                    attempt = value.attempt;
                    value.attemptError = null;
                    value.fallback = false;
                    value.helloSent = false;
                    value.zoomSupported = false;
                    value.videoAckSupported = false;
                    value.pendingVideoAckSeq = 0;
                    value.videoAckInFlight = false;
                    value.sentZoom = false;
                    value.transportKind = "tunnel";
                    value.statsWindowStartMs = activityUptime();
                    value.statsWindowFrames = 0;
                    value.statsWindowBytes = 0;
                    value.measuredFps = 0;
                    value.measuredBitrateKbps = 0;
                    value.lastHostStatsAtMs = 0;
                    value.lastVideoEventAtMs = 0;
                }
                state(value, "connecting", lastError);
                try {
                    RemoteDesktopTransport.Response capability = value.transport.capability();
                    if (!current(value, attempt)) break;
                    if (capability.status == 401) {
                        throw RemoteDesktopFailure.of("authentication_required");
                    }
                    if (capability.status == 403) {
                        Object rawCode = capability.body.get("code");
                        if ("permission_denied".equals(rawCode) || "forbidden".equals(rawCode)
                                || "access_revoked".equals(rawCode) || "self_control_denied".equals(rawCode)) {
                            throw RemoteDesktopFailure.of("permission_denied");
                        }
                        if ("disabled".equals(rawCode)) {
                            throw RemoteDesktopFailure.of("disabled");
                        }
                        throw RemoteDesktopFailure.of("authentication_required");
                    }
                    if (capability.status == 501) throw RemoteDesktopFailure.of("unsupported");
                    Boolean supported = booleanValue(capability.body.get("supported"));
                    Boolean enabled = booleanValue(capability.body.get("enabled"));
                    if (capability.status != 200 || supported == null || enabled == null) {
                        throw RemoteDesktopFailure.of("connection_failed");
                    }
                    if (!supported) throw RemoteDesktopFailure.of("unsupported");
                    if (!enabled) throw RemoteDesktopFailure.of("disabled");

                    Double capVersion = number(capability.body.get("protocolVersion"));
                    Object capPlatform = capability.body.get("platform");
                    Boolean capVirtualDisplay = booleanValue(capability.body.get("virtualDisplay"));
                    boolean sendHelloNow;
                    synchronized (lock) {
                        value.hostProtocolVersion = capVersion != null && capVersion >= 2 ? capVersion.intValue() : 1;
                        if (capPlatform instanceof String) value.hostPlatform = (String) capPlatform;
                        if (capVirtualDisplay != null) value.virtualDisplay = capVirtualDisplay;
                        sendHelloNow = value.hostProtocolVersion >= 2 && value.preferVideo;
                    }

                    long deadline;
                    synchronized (lock) {
                        value.startupDeadline = activityUptime() + 60_000;
                        deadline = value.startupDeadline;
                    }
                    RemoteDesktopTransport.Socket socket = value.transport.open();
                    if (!current(value, attempt)) {
                        socket.close();
                        break;
                    }
                    if (activityUptime() >= deadline) {
                        socket.close();
                        throw RemoteDesktopFailure.of("connection_failed");
                    }
                    synchronized (lock) {
                        value.socket = socket;
                    }
                    heartbeat(value, attempt);
                    // No native WebRTC stack: request the Host's existing compatibility stream
                    // instead of embedding a browser peer.
                    long remaining = Math.max(1, (deadline - activityUptime()) / 1000);
                    frameDeadline(value, attempt, remaining * 1000);
                    if (sendHelloNow) {
                        sendHello(value, attempt);
                    }
                    while (current(value, attempt)) {
                        Object message = socket.receive(30_000);
                        if (!current(value, attempt)) break;
                        receive(message, value, attempt);
                    }
                    String errorCode;
                    synchronized (lock) {
                        errorCode = value.attemptError;
                    }
                    throw RemoteDesktopFailure.of(errorCode == null ? "connection_failed" : errorCode);
                } catch (RemoteDesktopFailure failure) {
                    synchronized (lock) {
                        if (session != value) return;
                    }
                    if (Thread.currentThread().isInterrupted()) return;
                    if (!value.transport.isCurrent()) {
                        synchronized (lock) {
                            value.terminal = true;
                        }
                        state(value, "closed", "runtime_changed");
                        break;
                    }
                    String code = failure.code;
                    stopAttempt(value);
                    lastError = code;
                    state(value, "closed", code);
                    if (TERMINAL_CODES.contains(code)) {
                        synchronized (lock) {
                            value.terminal = true;
                        }
                        break;
                    }
                    int failures;
                    synchronized (lock) {
                        failures = value.failures;
                    }
                    long delay = code.equals("permission_required") || !online ? 60 : Math.min(1L << Math.min(failures, 5), 30);
                    synchronized (lock) {
                        value.failures = Math.min(failures + 1, 6);
                    }
                    if (!retryWait(value, delay)) break;
                }
            }
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
        } finally {
            synchronized (lock) {
                if (value.task == Thread.currentThread()) value.task = null;
            }
            synchronized (lock) {
                boolean active = session == value;
                if (active && !Thread.currentThread().isInterrupted()) stopAttempt(value);
            }
        }
    }

    /** Interruptible retry wait; returns false when the session or thread retired. */
    private boolean retryWait(Session value, long seconds) {
        long deadline = System.currentTimeMillis() + seconds * 1000;
        while (System.currentTimeMillis() < deadline) {
            synchronized (lock) {
                if (session != value) return false;
            }
            if (Thread.currentThread().isInterrupted()) return false;
            try {
                Thread.sleep(100);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
        return true;
    }

    private void heartbeat(Session value, long attempt) {
        synchronized (lock) {
            if (value.heartbeat != null) value.heartbeat.cancel(false);
            value.heartbeat = scheduler.scheduleAtFixedRate(() -> {
                if (!current(value, attempt)) return;
                try {
                    long age;
                    boolean stalled;
                    synchronized (lock) {
                        age = value.lastVideoProgress == 0 ? 0 : activityUptime() - value.lastVideoProgress;
                        stalled = value.live && age >= 2_000;
                        if (stalled) {
                            value.live = false;
                            value.needVideoKey = true;
                        }
                    }
                    if (age >= 6_000) {
                        failAttempt(value, attempt, "connection_failed");
                        return;
                    }
                    if (stalled) recoverVideo(value, attempt);
                    Map<String, Object> ping = new LinkedHashMap<>();
                    ping.put("type", "ping");
                    ping.put("ts", activityUptime());
                    send(ping, value, attempt);
                } catch (RemoteDesktopFailure failure) {
                    failAttempt(value, attempt, "connection_failed");
                }
            }, 1, 1, TimeUnit.SECONDS);
        }
    }

    private void frameDeadline(Session value, long attempt, long millis) {
        synchronized (lock) {
            if (value.frameDeadline != null) value.frameDeadline.cancel(false);
            value.frameDeadline = scheduler.schedule(() -> failAttempt(value, attempt, "connection_failed"),
                    Math.max(1, millis), TimeUnit.MILLISECONDS);
        }
    }

    private void rearmFrameDeadline(Session value, long attempt) {
        long delay;
        synchronized (lock) {
            delay = value.live ? 15_000 : Math.min(15_000, Math.max(1, value.startupDeadline - activityUptime()));
        }
        frameDeadline(value, attempt, delay);
    }

    private void sendHello(Session value, long attempt) throws RemoteDesktopFailure {
        Viewport vp;
        String deviceKind;
        String cursorMode;
        String quality;
        synchronized (lock) {
            if (value.helloSent) return;
            value.helloSent = true;
            vp = value.viewport;
            deviceKind = value.deviceKind;
            cursorMode = value.cursorMode;
            quality = value.quality;
        }
        Map<String, Object> vpMap = new LinkedHashMap<>();
        vpMap.put("width", vp.width);
        vpMap.put("height", vp.height);
        vpMap.put("scale", vp.scale);

        Map<String, Object> hello = new LinkedHashMap<>();
        hello.put("type", "hello");
        hello.put("protocolVersion", 2);
        hello.put("codecs", Arrays.asList("h264", "jpeg"));
        hello.put("viewport", vpMap);
        hello.put("deviceKind", deviceKind);
        hello.put("clientPlatform", "android");
        hello.put("cursorMode", cursorMode);
        hello.put("quality", quality);
        hello.put("virtualDisplay", true);

        send(hello, value, attempt);
        rearmFrameDeadline(value, attempt);
    }

    private void requestFallback(Session value, long attempt) throws RemoteDesktopFailure {
        synchronized (lock) {
            if (value.fallback) return;
            value.fallback = true;
        }
        send(Map.of("type", "fallback"), value, attempt);
        rearmFrameDeadline(value, attempt);
    }

    private void receive(Object message, Session value, long attempt) throws RemoteDesktopFailure, InterruptedException {
        if (message instanceof byte[]) {
            byte[] data = (byte[]) message;
            if (data.length == 0 || data.length > RemoteDesktopTransport.INCOMING_LIMIT) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            if (data.length >= 16 && data[0] == 0x59 && data[1] == 0x52) {
                // The direct reader and the tunnel reader may overlap at handover.
                synchronized (value.videoLock) {
                    if (current(value, attempt)) receiveYRFrame(data, value, attempt);
                }
                return;
            }
            boolean preferVideo;
            boolean fallback;
            boolean helloSent;
            int knownW;
            int knownH;
            synchronized (lock) {
                preferVideo = value.preferVideo;
                fallback = value.fallback;
                helloSent = value.helloSent;
                knownW = value.videoWidth;
                knownH = value.videoHeight;
            }
            SurfaceSink surface = preferVideo ? activeSurface(value.owner) : null;
            if (surface != null) {
                if (!fallback && !helloSent) throw RemoteDesktopFailure.of("invalid_message");
                boolean delivered = surface.deliverJpegFrame(data, 0, data.length, knownW, knownH);
                if (!delivered) return;
                rearmFrameDeadline(value, attempt);
                recordFrameMetrics(data.length, value);
                // A v2 encoder can also fall back to the ACK-gated raw JPEG stream.
                send(Map.of("type", "ack"), value, attempt);
                if (!current(value, attempt)) throw RemoteDesktopFailure.of("connection_failed");
                boolean becameLive = false;
                synchronized (lock) {
                    value.failures = 0;
                    value.activeCodec = "jpeg";
                    value.lastVideoProgress = 0;
                    value.lastVideoSeq = -1;
                    value.needVideoKey = false;
                    if (!value.live) {
                        value.live = true;
                        becameLive = true;
                    }
                }
                if (becameLive) state(value, "live", null);
                emitVideoFrameEvent(value, knownW, knownH, "jpeg", becameLive);
                return;
            }

            synchronized (lock) {
                if (!value.fallback || value.pendingFrame != null) throw RemoteDesktopFailure.of("invalid_message");
            }
            Decoded decoded = decode(data);
            if (!current(value, attempt)) throw RemoteDesktopFailure.of("connection_failed");
            long sequence;
            synchronized (lock) {
                value.frameSequence++;
                value.pendingFrame = value.frameSequence;
                sequence = value.frameSequence;
            }
            rearmFrameDeadline(value, attempt);
            Map<String, Object> event = new LinkedHashMap<>();
            event.put("owner", value.owner);
            event.put("type", "frame");
            event.put("frame", sequence);
            event.put("width", (long) decoded.width);
            event.put("height", (long) decoded.height);
            event.put("source", decoded.source);
            view.send("remoteDesktop.event", event);
            return;
        }
        if (!(message instanceof String)) throw RemoteDesktopFailure.of("invalid_message");
        String text = (String) message;
        if (text.getBytes(StandardCharsets.UTF_8).length > 96 * 1024) {
            throw RemoteDesktopFailure.of("invalid_message");
        }
        Object parsed = TerminalJson.parse(text);
        if (!(parsed instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
        Map<?, ?> signal = (Map<?, ?>) parsed;
        Object type = signal.get("type");
        if (!(type instanceof String)) throw RemoteDesktopFailure.of("invalid_message");
        if (type.equals("error")) {
            Object code = signal.get("code");
            if ("clipboard_denied".equals(code)) return;
            throw RemoteDesktopFailure.of(code instanceof String ? (String) code : "connection_failed");
        }
        if (type.equals("ready")) {
            boolean useV2Hello;
            boolean emitState;
            boolean isLive;
            synchronized (lock) {
                value.zoomSupported = Boolean.TRUE.equals(booleanValue(signal.get("zoomQuality")));
                value.videoAckSupported = Boolean.TRUE.equals(booleanValue(signal.get("videoAck")));
                Double pv = number(signal.get("protocolVersion"));
                if (pv != null && pv >= 2) value.hostProtocolVersion = pv.intValue();
                Double w = number(signal.get("width"));
                if (w != null && w > 0) value.videoWidth = w.intValue();
                Double h = number(signal.get("height"));
                if (h != null && h > 0) value.videoHeight = h.intValue();
                Double lw = number(signal.get("logicalWidth"));
                if (lw != null && lw > 0) value.logicalWidth = lw.intValue();
                Double lh = number(signal.get("logicalHeight"));
                if (lh != null && lh > 0) value.logicalHeight = lh.intValue();
                Double sf = number(signal.get("scaleFactor"));
                if (sf != null && sf > 0) value.scaleFactor = sf;
                if (signal.get("codec") instanceof String) value.activeCodec = (String) signal.get("codec");
                Boolean vd = booleanValue(signal.get("virtualDisplay"));
                if (vd != null) value.virtualDisplay = vd;
                if (signal.get("platform") instanceof String) value.hostPlatform = (String) signal.get("platform");
                useV2Hello = value.hostProtocolVersion >= 2 && value.preferVideo;
                emitState = value.hostProtocolVersion >= 2;
                isLive = value.live;
            }
            if (emitState) {
                state(value, isLive ? "live" : "connecting", null);
            }
            if (useV2Hello) {
                sendHello(value, attempt);
            } else {
                syncZoom(value, attempt);
                requestFallback(value, attempt);
            }
        } else if (type.equals("offer") || type.equals("rtc-failed")) {
            boolean helloSent;
            synchronized (lock) {
                helloSent = value.helloSent;
            }
            if (!helloSent) {
                requestFallback(value, attempt);
            }
        } else if (type.equals("transport")) {
            Object transportObj = signal.get("transport");
            if (!"tunnel".equals(transportObj) && !"direct".equals(transportObj)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            boolean emitState;
            boolean isLive;
            synchronized (lock) {
                value.transportKind = (String) transportObj;
                emitState = value.hostProtocolVersion >= 2 || "direct".equals(transportObj);
                isLive = value.live;
            }
            if (emitState) {
                state(value, isLive ? "live" : "connecting", null);
            }
        } else if (type.equals("direct-offer")) {
            handleDirectOffer(signal, value, attempt);
        } else if (type.equals("stats")) {
            Map<String, Object> event = new LinkedHashMap<>();
            synchronized (lock) {
                value.lastHostStatsAtMs = activityUptime();
                event.put("owner", value.owner);
                event.put("type", "stats");
                Double fps = number(signal.get("fps"));
                event.put("fps", fps != null ? fps : value.measuredFps);
                if (value.rttMs != null) event.put("rttMs", value.rttMs.longValue());
                Double bitrate = number(signal.get("bitrateKbps"));
                if (bitrate != null) event.put("bitrateKbps", bitrate);
                event.put("transport", value.transportKind);
                Boolean vd = booleanValue(signal.get("virtualDisplay"));
                if (vd != null) {
                    value.virtualDisplay = vd;
                    event.put("virtualDisplay", vd);
                }
                if (signal.get("codec") instanceof String) {
                    value.activeCodec = (String) signal.get("codec");
                    event.put("codec", value.activeCodec);
                }
            }
            view.send("remoteDesktop.event", event);
        } else if (type.equals("clipboard")) {
            Object clipText = signal.get("text");
            if (!(clipText instanceof String)
                    || ((String) clipText).getBytes(StandardCharsets.UTF_8).length > MAX_CLIPBOARD_BYTES) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            Map<String, Object> event = new LinkedHashMap<>();
            event.put("owner", value.owner);
            event.put("type", "clipboard");
            event.put("text", clipText);
            view.send("remoteDesktop.event", event);
        } else if (type.equals("pong")) {
            Double ts = number(signal.get("ts"));
            if (ts != null) {
                long rtt = Math.max(0L, Math.round(activityUptime() - ts));
                if (rtt <= 60_000L) {
                    synchronized (lock) {
                        value.rttMs = (int) rtt;
                        if (rtt < 2_000 && value.lastVideoSeq >= 0 && !value.needVideoKey) {
                            value.lastVideoProgress = activityUptime();
                        }
                    }
                }
            }
        } else if (!type.equals("ice")) {
            throw RemoteDesktopFailure.of("invalid_message");
        }
    }

    private void recoverVideo(Session value, long attempt) throws RemoteDesktopFailure {
        state(value, "connecting", null);
        send(Map.of("type", "release"), value, attempt);
        requestKeyframe(value.owner);
    }

    private void receiveYRFrame(byte[] data, Session value, long attempt) throws RemoteDesktopFailure {
        int version = data[2] & 0xFF;
        if (version != 0x01) throw RemoteDesktopFailure.of("invalid_message");
        int codecByte = data[3] & 0xFF;
        String codecName;
        if (codecByte == 0x01) codecName = "h264";
        else if (codecByte == 0x02) codecName = "hevc";
        else if (codecByte == 0x03) codecName = "jpeg";
        else throw RemoteDesktopFailure.of("invalid_message");

        int flags = data[4] & 0xFF;
        int width = ((data[6] & 0xFF) << 8) | (data[7] & 0xFF);
        int height = ((data[8] & 0xFF) << 8) | (data[9] & 0xFF);
        long seq = ((data[10] & 0xFFL) << 24)
                | ((data[11] & 0xFFL) << 16)
                | ((data[12] & 0xFFL) << 8)
                | (data[13] & 0xFFL);
        if (width <= 0 || width > 7680 || height <= 0 || height > 4320 || data.length <= 16) {
            throw RemoteDesktopFailure.of("invalid_message");
        }
        boolean virtualDisplayActive = (flags & 0x04) != 0;
        boolean missingReference;
        boolean requestKey = false;
        synchronized (lock) {
            if (!current(value, attempt)) return;
            long step = value.lastVideoSeq < 0 ? 1 : (seq - value.lastVideoSeq) & 0xffff_ffffL;
            if (step == 0 || step >= 0x8000_0000L) return;
            value.lastVideoSeq = seq;
            missingReference = codecByte != 3 && (flags & 1) == 0 && (step != 1 || value.needVideoKey);
            if (missingReference && !value.needVideoKey) {
                value.live = false;
                requestKey = true;
            }
            value.needVideoKey = missingReference;
        }
        if (missingReference) {
            if (requestKey) recoverVideo(value, attempt);
            return;
        }
        boolean dimensionsChanged;
        boolean codecChanged;
        synchronized (lock) {
            dimensionsChanged = value.videoWidth != width || value.videoHeight != height;
            codecChanged = !codecName.equals(value.activeCodec);
            value.videoWidth = width;
            value.videoHeight = height;
            value.activeCodec = codecName;
            value.virtualDisplay = virtualDisplayActive;
        }

        SurfaceSink surface = activeSurface(value.owner);
        if (surface == null) return;
        boolean delivered = surface.deliverVideoFrame(codecByte, flags, width, height, seq, data, 16, data.length - 16);
        if (!current(value, attempt)) return;
        if (!delivered) {
            synchronized (lock) {
                if (!value.live) return;
                value.live = false;
                value.needVideoKey = true;
            }
            recoverVideo(value, attempt);
            return;
        }
        rearmFrameDeadline(value, attempt);
        enqueueVideoAck(seq, value, attempt);
        recordFrameMetrics(data.length, value);

        boolean becameLive = false;
        synchronized (lock) {
            value.lastVideoProgress = activityUptime();
            value.failures = 0;
            if (!value.live) {
                value.live = true;
                becameLive = true;
            }
        }
        if (becameLive) state(value, "live", null);
        emitVideoFrameEvent(value, width, height, codecName, becameLive || dimensionsChanged || codecChanged);
    }

    private void enqueueVideoAck(long seq, Session value, long attempt) {
        boolean startWorker = false;
        synchronized (lock) {
            if (!value.videoAckSupported || value.direct != null || !current(value, attempt)) return;
            value.pendingVideoAckSeq = seq;
            if (!value.videoAckInFlight) {
                value.videoAckInFlight = true;
                startWorker = true;
            }
        }
        if (!startWorker) return;
        io.execute(() -> {
            try {
                while (true) {
                    long nextSeq;
                    boolean allowSend;
                    synchronized (lock) {
                        if (!current(value, attempt) || !value.videoAckSupported || value.direct != null) {
                            value.pendingVideoAckSeq = 0;
                            value.videoAckInFlight = false;
                            return;
                        }
                        nextSeq = value.pendingVideoAckSeq;
                        if (nextSeq <= 0) {
                            value.videoAckInFlight = false;
                            return;
                        }
                        value.pendingVideoAckSeq = 0;
                        allowSend = value.queued < 8;
                    }
                    if (!allowSend) continue;
                    try {
                        send(Map.of("type", "videoAck", "seq", nextSeq), value, attempt);
                    } catch (RemoteDesktopFailure ignored) {
                        synchronized (lock) {
                            if (value.attempt == attempt) value.videoAckInFlight = false;
                        }
                        return;
                    }
                }
            } catch (RuntimeException ignored) {
                synchronized (lock) {
                    if (value.attempt == attempt) value.videoAckInFlight = false;
                }
            }
        });
    }

    private void recordFrameMetrics(int byteCount, Session value) {
        long now = activityUptime();
        Map<String, Object> statsEvent = null;
        synchronized (lock) {
            value.statsWindowFrames++;
            value.statsWindowBytes += byteCount;
            long elapsedMs = now - value.statsWindowStartMs;
            if (elapsedMs >= 1000L) {
                double elapsedSec = elapsedMs / 1000.0;
                value.measuredFps = Math.round((value.statsWindowFrames / elapsedSec) * 10.0) / 10.0;
                value.measuredBitrateKbps = (int) Math.round((value.statsWindowBytes * 8.0 / 1000.0) / elapsedSec);
                value.statsWindowStartMs = now;
                value.statsWindowFrames = 0;
                value.statsWindowBytes = 0;
                if (value.live && now - value.lastHostStatsAtMs >= 1500L) {
                    statsEvent = new LinkedHashMap<>();
                    statsEvent.put("owner", value.owner);
                    statsEvent.put("type", "stats");
                    statsEvent.put("fps", value.measuredFps);
                    statsEvent.put("bitrateKbps", (long) value.measuredBitrateKbps);
                    statsEvent.put("transport", value.transportKind);
                    if (value.rttMs != null) statsEvent.put("rttMs", value.rttMs.longValue());
                    if (value.activeCodec != null) statsEvent.put("codec", value.activeCodec);
                    if (value.virtualDisplay != null) statsEvent.put("virtualDisplay", value.virtualDisplay);
                }
            }
        }
        if (statsEvent != null) view.send("remoteDesktop.event", statsEvent);
    }

    private void emitVideoFrameEvent(Session value, int width, int height, String codec, boolean force) {
        long now = activityUptime();
        Map<String, Object> event;
        synchronized (lock) {
            if (!force && now - value.lastVideoEventAtMs < 500L) return;
            value.lastVideoEventAtMs = now;
            event = new LinkedHashMap<>();
            event.put("owner", value.owner);
            event.put("type", "videoFrame");
            event.put("width", (long) width);
            event.put("height", (long) height);
            event.put("codec", codec);
            event.put("transport", value.transportKind);
            if (value.measuredFps > 0) event.put("fps", value.measuredFps);
            if (value.rttMs != null) event.put("rttMs", value.rttMs.longValue());
            if (value.measuredBitrateKbps > 0) event.put("bitrateKbps", (long) value.measuredBitrateKbps);
            if (value.virtualDisplay != null) event.put("virtualDisplay", value.virtualDisplay);
        }
        view.send("remoteDesktop.event", event);
    }

    private void handleDirectOffer(Map<?, ?> signal, Session value, long attempt) {
        synchronized (lock) {
            if (value.direct != null || value.directOfferTask != null) return;
        }
        Object rawEndpoints = signal.get("endpoints");
        Object rawSessionId = signal.get("sessionId");
        Object rawKey = signal.get("key");
        if (!(rawEndpoints instanceof List) || !(rawSessionId instanceof String) || !(rawKey instanceof String)) {
            return;
        }
        List<String> endpoints = new ArrayList<>();
        for (Object item : (List<?>) rawEndpoints) {
            if (item instanceof String && !((String) item).isEmpty()) endpoints.add((String) item);
        }
        if (endpoints.isEmpty()) return;
        byte[] sessionId = decodeHex((String) rawSessionId);
        if (sessionId == null || sessionId.length != 16) return;
        byte[] keyBytes;
        try {
            keyBytes = Base64.getDecoder().decode((String) rawKey);
        } catch (IllegalArgumentException ignored) {
            return;
        }
        if (keyBytes.length != 32) return;

        Future<?> future = io.submit(() -> {
            DirectLanChannel channel = DirectLanChannel.raceConnect(endpoints, sessionId, keyBytes, io);
            boolean adopted = false;
            boolean isLive = false;
            synchronized (lock) {
                if (value.attempt == attempt) value.directOfferTask = null;
                if (channel != null && current(value, attempt) && value.direct == null) {
                    value.direct = channel;
                    value.transportKind = "direct";
                    isLive = value.live;
                    adopted = true;
                }
            }
            if (!adopted) {
                if (channel != null) channel.close();
                return;
            }
            state(value, isLive ? "live" : "connecting", null);
            Thread reader = new Thread(() -> {
                try {
                    while (!Thread.currentThread().isInterrupted() && current(value, attempt)) {
                        Object msg = channel.receive();
                        if (!current(value, attempt)) break;
                        receive(msg, value, attempt);
                    }
                } catch (RemoteDesktopFailure | InterruptedException ignored) {
                    boolean fellBack = false;
                    boolean liveNow = false;
                    synchronized (lock) {
                        if (current(value, attempt) && value.direct == channel) {
                            value.direct = null;
                            value.directReader = null;
                            value.transportKind = "tunnel";
                            liveNow = value.live;
                            fellBack = true;
                        }
                    }
                    channel.close();
                    if (fellBack) {
                        state(value, liveNow ? "live" : "connecting", null);
                        // Keep the authenticated session and its virtual display on the WS path.
                        requestKeyframe(value.owner);
                    }
                }
            }, "yuri-desktop-direct-" + value.owner);
            reader.setDaemon(true);
            synchronized (lock) {
                if (current(value, attempt) && value.direct == channel) {
                    value.directReader = reader;
                } else {
                    channel.close();
                    return;
                }
            }
            reader.start();
        });
        synchronized (lock) {
            if (value.attempt == attempt) value.directOfferTask = future;
            else future.cancel(true);
        }
    }

    private void syncZoom(Session value, long attempt) throws RemoteDesktopFailure {
        synchronized (lock) {
            if (!value.zoomSupported || value.socket == null || value.syncingZoom) return;
            value.syncingZoom = true;
        }
        try {
            while (current(value, attempt)) {
                boolean desired;
                boolean sent;
                synchronized (lock) {
                    desired = value.desiredZoom;
                    sent = value.sentZoom;
                }
                if (desired == sent) return;
                send(Map.of("type", "view", "zoomed", desired), value, attempt);
                synchronized (lock) {
                    if (value.attempt == attempt) value.sentZoom = desired;
                }
            }
        } finally {
            synchronized (lock) {
                if (value.attempt == attempt) value.syncingZoom = false;
            }
        }
    }

    private void send(Map<String, Object> message, Session value, long attempt) throws RemoteDesktopFailure {
        synchronized (value.writeLock) {
            RemoteDesktopTransport.Socket socket;
            DirectLanChannel direct;
            synchronized (lock) {
                if (!current(value, attempt) || (value.socket == null && value.direct == null)
                        || value.attemptError != null || value.queued >= 32) {
                    throw RemoteDesktopFailure.of("connection_failed");
                }
                socket = value.socket;
                direct = value.direct;
                value.queued++;
            }
            try {
                String text = TerminalJson.write(message);
                if (text.getBytes(StandardCharsets.UTF_8).length > 96 * 1024) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                if (direct != null) {
                    direct.sendText(text);
                    if (socket != null && "ping".equals(message.get("type"))) socket.send("{\"type\":\"ping\"}");
                }
                else if (socket != null) socket.send(text);
                else throw RemoteDesktopFailure.of("connection_failed");
                if (!current(value, attempt)) throw RemoteDesktopFailure.of("connection_failed");
            } catch (RemoteDesktopFailure failure) {
                failAttempt(value, attempt, "connection_failed");
                throw failure;
            } finally {
                synchronized (lock) {
                    if (value.attempt == attempt) value.queued--;
                }
            }
        }
    }

    private static Decoded decode(byte[] data) throws RemoteDesktopFailure {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
        if (!"image/jpeg".equals(bounds.outMimeType)) throw RemoteDesktopFailure.of("decode_failed");
        int width = bounds.outWidth;
        int height = bounds.outHeight;
        if (width <= 0 || height <= 0 || width > 2560 || height > 2560 || (long) width * height > 2560L * 1440) {
            throw RemoteDesktopFailure.of("decode_failed");
        }
        BitmapFactory.Options full = new BitmapFactory.Options();
        full.inPreferredConfig = Bitmap.Config.ARGB_8888;
        Bitmap bitmap = BitmapFactory.decodeByteArray(data, 0, data.length, full);
        if (bitmap == null) throw RemoteDesktopFailure.of("decode_failed");
        try {
            if (bitmap.getWidth() != width || bitmap.getHeight() != height) throw RemoteDesktopFailure.of("decode_failed");
        } finally {
            bitmap.recycle();
        }
        return new Decoded(width, height, "data:image/jpeg;base64," + android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP));
    }

    static Map<String, Object> projectInput(Object data) throws RemoteDesktopFailure {
        if (!(data instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
        Object inputValue = ((Map<?, ?>) data).get("input");
        if (!(inputValue instanceof Map)) throw RemoteDesktopFailure.of("invalid_message");
        Map<?, ?> input = (Map<?, ?>) inputValue;
        Object type = input.get("type");
        if (!(type instanceof String)) throw RemoteDesktopFailure.of("invalid_message");
        Map<String, Object> projected = new LinkedHashMap<>();
        projected.put("type", type);
        if (type.equals("release")) return projected;
        if (type.equals("pointer")) {
            Object action = input.get("action");
            Double x = number(input.get("x"));
            Double y = number(input.get("y"));
            if (!(action instanceof String) || !POINTER_ACTIONS.contains(action)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            if (x == null || y == null || x < 0 || x > 1 || y < 0 || y > 1) throw RemoteDesktopFailure.of("invalid_message");
            projected.put("action", action);
            projected.put("x", x);
            projected.put("y", y);
            if (input.containsKey("button") && input.get("button") != null) {
                Integer button = integerInRange(input.get("button"), 0, 2);
                if (button == null) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("button", button);
            }
            if (input.containsKey("buttons") && input.get("buttons") != null) {
                Integer buttons = integerInRange(input.get("buttons"), 0, 31);
                if (buttons == null) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("buttons", buttons);
            }
            if (input.containsKey("modifiers") && input.get("modifiers") != null) {
                Integer modifiers = integerInRange(input.get("modifiers"), 0, 31);
                if (modifiers == null) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("modifiers", modifiers);
            }
            return projected;
        }
        if (type.equals("scroll")) {
            Double dx = number(input.get("dx"));
            Double dy = number(input.get("dy"));
            if (dx == null || dy == null) throw RemoteDesktopFailure.of("invalid_message");
            projected.put("dx", Math.max(-1000d, Math.min(1000d, dx)));
            projected.put("dy", Math.max(-1000d, Math.min(1000d, dy)));
            if (input.containsKey("x") && input.get("x") != null) {
                Double x = number(input.get("x"));
                if (x == null || x < 0 || x > 1) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("x", x);
            }
            if (input.containsKey("y") && input.get("y") != null) {
                Double y = number(input.get("y"));
                if (y == null || y < 0 || y > 1) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("y", y);
            }
            if (input.containsKey("modifiers") && input.get("modifiers") != null) {
                Integer modifiers = integerInRange(input.get("modifiers"), 0, 31);
                if (modifiers == null) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("modifiers", modifiers);
            }
            return projected;
        }
        if (type.equals("text")) {
            Object text = input.get("text");
            if (!(text instanceof String) || ((String) text).isEmpty() || ((String) text).length() > 1024) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            projected.put("text", text);
            return projected;
        }
        if (type.equals("key")) {
            Object key = input.get("key");
            if (!(key instanceof String) || !V1_KEYS.contains(key)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            projected.put("key", key);
            return projected;
        }
        if (type.equals("keyEvent")) {
            Object action = input.get("action");
            Object code = input.get("code");
            if (!(action instanceof String) || (!"down".equals(action) && !"up".equals(action))) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            if (!(code instanceof String) || !W3C_KEY_CODES.contains(code)) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            projected.put("action", action);
            projected.put("code", code);
            if (input.containsKey("modifiers") && input.get("modifiers") != null) {
                Integer modifiers = integerInRange(input.get("modifiers"), 0, 31);
                if (modifiers == null) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("modifiers", modifiers);
            }
            if (input.containsKey("repeat") && input.get("repeat") != null) {
                Boolean repeat = booleanValue(input.get("repeat"));
                if (repeat == null) throw RemoteDesktopFailure.of("invalid_message");
                projected.put("repeat", repeat);
            }
            return projected;
        }
        if (type.equals("clipboard")) {
            Object action = input.get("action");
            if (!(action instanceof String) || (!"set".equals(action) && !"get".equals(action))) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            projected.put("action", action);
            if ("set".equals(action)) {
                Object text = input.get("text");
                if (!(text instanceof String)
                        || ((String) text).getBytes(StandardCharsets.UTF_8).length > MAX_CLIPBOARD_BYTES) {
                    throw RemoteDesktopFailure.of("invalid_message");
                }
                projected.put("text", text);
            } else if (input.containsKey("text") && input.get("text") != null) {
                throw RemoteDesktopFailure.of("invalid_message");
            }
            return projected;
        }
        throw RemoteDesktopFailure.of("invalid_message");
    }

    private Viewport defaultViewport() {
        if (activity != null && activity.getResources() != null) {
            DisplayMetrics dm = activity.getResources().getDisplayMetrics();
            double scale = Math.max(1.0, Math.min(4.0, dm.density > 0 ? dm.density : 2.0));
            int width = Math.max(200, Math.min(7680, (int) Math.round(dm.widthPixels / scale)));
            int height = Math.max(200, Math.min(4320, (int) Math.round(dm.heightPixels / scale)));
            return new Viewport(width, height, scale);
        }
        return new Viewport(390, 844, 2.0);
    }

    private String defaultDeviceKind() {
        if (activity != null && activity.getResources() != null && activity.getResources().getConfiguration() != null) {
            if (activity.getResources().getConfiguration().smallestScreenWidthDp >= 600) return "tablet";
        }
        return "phone";
    }

    private static Viewport parseViewport(Map<?, ?> map) {
        Double w = number(map.get("width"));
        Double h = number(map.get("height"));
        Double s = number(map.get("scale"));
        if (w == null || h == null || s == null) return null;
        if (w < 200 || w > 7680 || h < 200 || h > 4320 || s < 1 || s > 4) return null;
        return new Viewport((int) Math.round(w), (int) Math.round(h), s);
    }

    private static byte[] decodeHex(String hex) {
        if (hex == null || hex.isEmpty() || (hex.length() & 1) != 0) return null;
        int len = hex.length() / 2;
        byte[] out = new byte[len];
        for (int i = 0; i < len; i++) {
            int hi = Character.digit(hex.charAt(i * 2), 16);
            int lo = Character.digit(hex.charAt(i * 2 + 1), 16);
            if (hi < 0 || lo < 0) return null;
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    private static Boolean booleanValue(Object value) {
        return value instanceof Boolean ? (Boolean) value : null;
    }

    private static Double number(Object value) {
        if (!(value instanceof Number) || value instanceof Boolean) return null;
        double result = ((Number) value).doubleValue();
        if (Double.isNaN(result) || Double.isInfinite(result)) return null;
        return result;
    }

    private static Integer integerInRange(Object value, int min, int max) {
        Double n = number(value);
        if (n == null || Math.rint(n) != n) return null;
        int i = n.intValue();
        return (i >= min && i <= max) ? i : null;
    }

    private static long activityUptime() {
        return android.os.SystemClock.elapsedRealtime();
    }

    private void observeReachability() {
        try {
            ConnectivityManager manager = (ConnectivityManager) activity.getSystemService(Activity.CONNECTIVITY_SERVICE);
            if (manager == null) return;
            ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) {
                    boolean recovered = !online;
                    online = true;
                    if (recovered) {
                        // The run loop owns the retry; wake it by clearing the socket attempt.
                        Session value;
                        synchronized (lock) {
                            value = session;
                        }
                        if (value != null) {
                            Thread task;
                            synchronized (lock) {
                                task = value.task;
                            }
                            if (task != null) task.interrupt();
                            foreground();
                        }
                    }
                }

                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
                    publishDefaultNetwork(capabilities);
                }

                @Override public void onLost(Network network) {
                    online = false;
                    publishDefaultNetwork(null);
                }
            };
            manager.registerDefaultNetworkCallback(callback);
            network = callback;
            online = manager.getActiveNetwork() != null;
        } catch (RuntimeException error) {
            // Without ACCESS_NETWORK_STATE the bridge stays optimistic; retries still back off.
            online = true;
        }
    }

    private void dispatch(Call call, NshHostReply reply) {
        try {
            io.execute(() -> {
                try {
                    reply.resolve(call.run());
                } catch (RemoteDesktopFailure failure) {
                    reply.reject(failure.code);
                } catch (RuntimeException error) {
                    reply.reject("connection_failed");
                }
            });
        } catch (java.util.concurrent.RejectedExecutionException error) {
            reply.reject("connection_failed");
        }
    }

    private interface Call {
        Object run() throws RemoteDesktopFailure;
    }
}
