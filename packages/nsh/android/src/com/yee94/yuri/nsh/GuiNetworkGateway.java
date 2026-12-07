package com.yee94.yuri.nsh;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

/**
 * Loopback SOCKS5 front end for the Host's gui-network v1 channel (`/api/gui-network/ws`).
 * Mirrors ios/GuiNetworkGateway.swift and the Capacitor YuriGuiNetworkPlugin: plugin WebViews see the
 * network of the Host (localhost, intranet, public), while Yuri's own endpoints connect directly.
 * The authenticated channel opens with the first non-direct stream and closes after an idle period;
 * website bytes stay opaque and no credential ever reaches the WebView.
 */
final class GuiNetworkGateway implements AutoCloseable {
    static final String PATH = "/api/gui-network/ws";
    private static final int CHUNK = 16 * 1024;
    private static final int WINDOW = 128 * 1024;
    private static final int STREAMS = 32;
    private static final byte[] SUCCESS = {5, 0, 0, 1, 0, 0, 0, 0, 0, 0};
    private static final byte[] FAILURE = {5, 1, 0, 1, 0, 0, 0, 0, 0, 0};

    /** Opens one authenticated channel to the Host; the listener sees ready/control/data frames. */
    interface Opener {
        HostLease.Socket open(HostLease.SocketListener listener, Consumer<Runnable> cancel) throws Exception;
    }

    private final Set<String> direct;
    private final Opener opener;
    private final Runnable lost;
    private final long idleSeconds;
    private final ExecutorService io = Executors.newCachedThreadPool(task -> thread(task, "io"));
    private final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(task -> thread(task, "timer"));
    private final Set<Socket> sockets = new HashSet<>();
    private final Map<Integer, Stream> streams = new HashMap<>();
    private ServerSocket server;
    private Channel channel;
    private int remoteCount;
    private int nextId;
    private int failures;
    private long retryUntilNanos;
    private boolean closed;

    GuiNetworkGateway(Set<String> direct, Opener opener, Runnable lost) { this(direct, opener, lost, 60); }

    GuiNetworkGateway(Set<String> direct, Opener opener, Runnable lost, long idleSeconds) {
        Set<String> normalized = new HashSet<>();
        for (String target : direct) normalized.add(target.toLowerCase(Locale.ROOT));
        this.direct = normalized;
        this.opener = opener;
        this.lost = lost;
        this.idleSeconds = idleSeconds;
    }

    /** Canonical `host:port` form shared by direct-target matching and callers building the direct set. */
    static String targetKey(String host, int port) {
        String normalized = host.toLowerCase(Locale.ROOT);
        if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.substring(1, normalized.length() - 1);
        if (normalized.indexOf(':') >= 0) {
            try { normalized = InetAddress.getByName(normalized).getHostAddress().toLowerCase(Locale.ROOT); }
            catch (Exception ignored) { }
        }
        return normalized + ":" + port;
    }

    int start() throws IOException {
        ServerSocket created = new ServerSocket(0, 32, InetAddress.getByAddress(new byte[] {127, 0, 0, 1}));
        synchronized (this) {
            if (closed) { quiet(created); throw new IOException("closed"); }
            server = created;
        }
        io.execute(() -> accept(created));
        return created.getLocalPort();
    }

    private void accept(ServerSocket listener) {
        try {
            while (true) {
                Socket socket = listener.accept();
                boolean admitted;
                synchronized (this) {
                    admitted = !closed && sockets.size() < STREAMS;
                    if (admitted) sockets.add(socket);
                }
                if (!admitted) { quiet(socket); continue; }
                try { io.execute(() -> serve(socket)); }
                catch (RejectedExecutionException rejected) { forget(socket); }
            }
        } catch (IOException failure) {
            boolean unexpected;
            synchronized (this) { unexpected = !closed; }
            if (unexpected) lost.run();
        }
    }

    // ------------------------------------------------------------------ SOCKS5

    private void serve(Socket socket) {
        boolean established = false, handedOff = false;
        Stream stream = null;
        try {
            socket.setTcpNoDelay(true);
            socket.setSoTimeout(20_000);
            DataInputStream input = new DataInputStream(socket.getInputStream());
            OutputStream output = socket.getOutputStream();
            if (input.readUnsignedByte() != 5) throw new IOException();
            int methods = input.readUnsignedByte();
            boolean plain = false;
            for (int i = 0; i < methods; i++) if (input.readUnsignedByte() == 0) plain = true;
            if (!plain) { output.write(new byte[] {5, (byte) 255}); throw new IOException(); }
            output.write(new byte[] {5, 0});
            if (input.readUnsignedByte() != 5 || input.readUnsignedByte() != 1 || input.readUnsignedByte() != 0) throw new IOException();
            int kind = input.readUnsignedByte();
            int length = kind == 1 ? 4 : kind == 4 ? 16 : kind == 3 ? input.readUnsignedByte() : 0;
            if (length == 0) throw new IOException();
            byte[] address = new byte[length];
            input.readFully(address);
            String host = kind == 3 ? new String(address, StandardCharsets.UTF_8) : InetAddress.getByAddress(address).getHostAddress();
            int port = input.readUnsignedShort();
            if (port == 0 || host.length() > 253 || host.matches("(?s).*[\\s/\\\\@\\x00].*")) throw new IOException();
            if (direct.contains(targetKey(host, port))) {
                handedOff = serveDirect(socket, output, host, port);
                established = handedOff;
                return;
            }
            Channel active = channel();
            stream = register(active, socket);
            stream.sentOpen = true;
            active.sendText(control("open", stream.id, "hostname", host, "port", port));
            try { stream.opened.get(15, TimeUnit.SECONDS); }
            catch (ExecutionException | TimeoutException failure) { throw new IOException(); }
            output.write(SUCCESS);
            established = true;
            socket.setSoTimeout(0);
            stream.activate();
            handedOff = true;
            upload(active, stream, input);
        } catch (Exception failure) {
            if (!established) {
                try { socket.getOutputStream().write(FAILURE); socket.getOutputStream().flush(); } catch (IOException ignored) { }
            }
            handedOff = false;
            if (stream != null) closeStream(stream, !stream.remoteClosed);
        } finally {
            if (!handedOff) forget(socket);
        }
    }

    private boolean serveDirect(Socket client, OutputStream output, String host, int port) throws IOException {
        Socket target = new Socket();
        synchronized (this) {
            if (closed) { quiet(target); throw new IOException("closed"); }
            sockets.add(target);
        }
        try {
            target.connect(new InetSocketAddress(host, port), 15_000);
            target.setTcpNoDelay(true);
            client.setSoTimeout(0);
            output.write(SUCCESS);
        } catch (IOException failure) {
            forget(target);
            throw failure;
        }
        AtomicInteger open = new AtomicInteger(2);
        Runnable finished = () -> {
            if (open.decrementAndGet() == 0) { forget(client); forget(target); }
        };
        try { io.execute(() -> pipe(target, client, finished)); }
        catch (RejectedExecutionException rejected) { forget(client); forget(target); throw new IOException(rejected); }
        pipe(client, target, finished);
        return true;
    }

    private void pipe(Socket source, Socket destination, Runnable finished) {
        try {
            InputStream input = source.getInputStream();
            OutputStream output = destination.getOutputStream();
            byte[] bytes = new byte[CHUNK];
            for (int count; (count = input.read(bytes)) != -1;) {
                output.write(bytes, 0, count);
                output.flush();
            }
            try { destination.shutdownOutput(); } catch (IOException ignored) { }
            finished.run();
        } catch (IOException failure) {
            forget(source);
            forget(destination);
            finished.run();
        }
    }

    // ------------------------------------------------------------------ remote streams

    private Stream register(Channel active, Socket socket) throws IOException {
        synchronized (this) {
            if (closed || channel != active || streams.size() >= STREAMS) throw new IOException();
            int id;
            do { nextId = nextId >= Integer.MAX_VALUE ? 1 : nextId + 1; id = nextId; } while (streams.containsKey(id));
            Stream stream = new Stream(id, active, socket);
            streams.put(id, stream);
            remoteCount++;
            active.cancelIdle();
            return stream;
        }
    }

    /** Browser to Host: bounded by the Host-granted credit window. */
    private void upload(Channel active, Stream stream, InputStream input) {
        try {
            byte[] buffer = new byte[CHUNK + 4];
            while (true) {
                int allowed = stream.awaitCredit();
                if (allowed == 0) return;
                int count = input.read(buffer, 4, Math.min(allowed, CHUNK));
                if (count < 0) {
                    stream.endInput();
                    active.sendText(control("fin", stream.id));
                    settle(stream);
                    return;
                }
                stream.spend(count);
                ByteBuffer.wrap(buffer).putInt(0, stream.id);
                active.sendBinary(Arrays.copyOf(buffer, count + 4));
            }
        } catch (Exception failure) {
            closeStream(stream, true);
        }
    }

    /** Host to browser: queued per stream so one slow reader never stalls the shared channel. */
    private void drain(Stream stream) {
        while (true) {
            byte[] data;
            synchronized (stream) {
                data = stream.outbox.poll();
                if (data == null) { stream.writing = false; break; }
            }
            int count = data.length - 4;
            try {
                OutputStream output = stream.socket.getOutputStream();
                output.write(data, 4, count);
                output.flush();
            } catch (IOException failure) {
                closeStream(stream, true);
                return;
            }
            synchronized (stream) { stream.pending -= count; }
            try { stream.channel.sendText(control("credit", stream.id, "bytes", count)); }
            catch (Exception failure) { lose(stream.channel); return; }
        }
        settle(stream);
    }

    private void scheduleDrain(Stream stream) {
        try { io.execute(() -> drain(stream)); }
        catch (RejectedExecutionException rejected) { closeStream(stream, false); }
    }

    /** Applies the Host's half-close/close once everything queued for the browser has been written. */
    private void settle(Stream stream) {
        boolean shutdown, close;
        synchronized (stream) {
            if (stream.closed || stream.writing || !stream.activated) return;
            shutdown = stream.remoteFin && !stream.shutdown;
            if (shutdown) stream.shutdown = true;
            close = stream.remoteClosed || stream.remoteFin && stream.inputEnded;
        }
        if (shutdown) {
            try { stream.socket.shutdownOutput(); } catch (IOException ignored) { }
        }
        if (close) closeStream(stream, false);
    }

    private void closeStream(Stream stream, boolean notify) {
        if (!stream.closing.compareAndSet(false, true)) return;
        synchronized (this) {
            streams.remove(stream.id);
            remoteCount--;
        }
        synchronized (stream) {
            stream.closed = true;
            stream.outbox.clear();
            stream.notifyAll();
        }
        stream.opened.completeExceptionally(new IOException("closed"));
        forget(stream.socket);
        Channel active = stream.channel;
        if (notify && stream.sentOpen) {
            try { io.execute(() -> { try { active.sendText(control("close", stream.id)); } catch (Exception ignored) { } }); }
            catch (RejectedExecutionException ignored) { }
        }
        scheduleIdle(active);
    }

    // ------------------------------------------------------------------ channel

    private Channel channel() throws Exception {
        Channel active;
        boolean create = false;
        long delayNanos = 0;
        synchronized (this) {
            if (closed) throw new IOException("closed");
            if (channel == null) {
                channel = new Channel();
                create = true;
                delayNanos = Math.max(0L, retryUntilNanos - System.nanoTime());
            }
            active = channel;
            active.cancelIdle();
        }
        if (create) {
            Channel opening = active;
            long waitMs = TimeUnit.NANOSECONDS.toMillis(delayNanos);
            try { io.execute(() -> connect(opening, waitMs)); }
            catch (RejectedExecutionException rejected) { lose(opening); throw new IOException(rejected); }
        }
        long timeoutMs = 20_000L + TimeUnit.NANOSECONDS.toMillis(delayNanos);
        try { active.ready.get(timeoutMs, TimeUnit.MILLISECONDS); }
        catch (TimeoutException | ExecutionException failure) { lose(active); throw new IOException(failure); }
        return active;
    }

    private void connect(Channel active, long delayMs) {
        try {
            if (delayMs > 0) Thread.sleep(delayMs);
            synchronized (this) {
                if (closed || channel != active) return;
            }
            HostLease.Socket wire = opener.open(active, active::registerCancel);
            synchronized (this) {
                if (closed || channel != active) { quiet(wire); return; }
            }
            active.attach(wire);
        } catch (Exception failure) {
            lose(active);
        }
    }

    private void lose(Channel dead) {
        List<Stream> doomed;
        synchronized (this) {
            if (channel != dead) return;
            channel = null;
            if (!closed && !dead.idleExpired) {
                failures = Math.min(failures + 1, 6);
                long backoffSeconds = Math.min(30L, 1L << (failures - 1));
                retryUntilNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(backoffSeconds);
            }
            doomed = new ArrayList<>(streams.values());
        }
        dead.fail();
        for (Stream stream : doomed) if (stream.channel == dead) closeStream(stream, false);
    }

    private void scheduleIdle(Channel active) {
        synchronized (this) {
            if (closed || channel != active || remoteCount != 0) return;
            active.cancelIdle();
            try {
                active.idle = timer.schedule(() -> {
                    synchronized (GuiNetworkGateway.this) {
                        if (channel != active || remoteCount != 0) return;
                        active.idleExpired = true;
                    }
                    lose(active);
                }, idleSeconds, TimeUnit.SECONDS);
            } catch (RejectedExecutionException ignored) { }
        }
    }

    private void heartbeat(Channel active) {
        try {
            synchronized (active) {
                if (active.pingOutstanding) { lose(active); return; }
                active.pingOutstanding = true;
            }
            active.sendText(control("ping", 0));
        } catch (Exception failure) {
            lose(active);
        }
    }

    private synchronized Stream stream(int id) { return streams.get(id); }

    private final class Channel implements HostLease.SocketListener {
        final CompletableFuture<Void> ready = new CompletableFuture<>();
        final Object sendLock = new Object();
        volatile HostLease.Socket wire;
        private Runnable cancel;
        private boolean failed;
        volatile boolean idleExpired;
        boolean receivedReady;
        boolean pingOutstanding;
        volatile ScheduledFuture<?> idle;
        ScheduledFuture<?> beat;

        void registerCancel(Runnable action) {
            if (action == null) return;
            boolean runNow;
            synchronized (this) {
                runNow = failed;
                if (!runNow) cancel = action;
            }
            if (runNow) { try { action.run(); } catch (RuntimeException ignored) { } }
        }

        void attach(HostLease.Socket opened) {
            boolean complete;
            synchronized (this) {
                if (failed) { quiet(opened); return; }
                wire = opened;
                complete = receivedReady;
            }
            if (complete) markReady();
        }

        private void markReady() {
            synchronized (GuiNetworkGateway.this) {
                failures = 0;
                retryUntilNanos = 0;
            }
            try {
                synchronized (this) {
                    if (failed) return;
                    beat = timer.scheduleWithFixedDelay(() -> {
                        try { io.execute(() -> heartbeat(this)); } catch (RejectedExecutionException ignored) { }
                    }, 20, 20, TimeUnit.SECONDS);
                }
            } catch (RejectedExecutionException ignored) { }
            ready.complete(null);
        }

        void cancelIdle() {
            if (idle != null) { idle.cancel(false); idle = null; }
        }

        void fail() {
            cancelIdle();
            Runnable action;
            HostLease.Socket target;
            synchronized (this) {
                failed = true;
                if (beat != null) { beat.cancel(false); beat = null; }
                action = cancel;
                cancel = null;
                target = wire;
                wire = null;
            }
            ready.completeExceptionally(new IOException("channel lost"));
            if (action != null) { try { action.run(); } catch (RuntimeException ignored) { } }
            quiet(target);
        }

        void sendText(String text) throws Exception {
            HostLease.Socket target = wire;
            if (target == null) throw new IOException();
            synchronized (sendLock) { target.sendText(text).get(30, TimeUnit.SECONDS); }
        }

        void sendBinary(byte[] frame) throws Exception {
            HostLease.Socket target = wire;
            if (target == null) throw new IOException();
            synchronized (sendLock) { target.sendBinary(frame).get(30, TimeUnit.SECONDS); }
        }

        @Override public void onText(String text) {
            try {
                Map<String, Object> message = ResourceJson.object(ResourceJson.parse(text));
                if (message == null) throw new IOException();
                String type = ResourceJson.text(message.get("type"));
                if ("ready".equals(type)) {
                    Long version = ResourceJson.integer(message.get("version"), 1, 1);
                    boolean complete;
                    synchronized (this) {
                        if (version == null || receivedReady) throw new IOException();
                        receivedReady = true;
                        complete = wire != null;
                    }
                    if (complete) markReady();
                    return;
                }
                if ("pong".equals(type)) {
                    synchronized (this) { pingOutstanding = false; }
                    return;
                }
                Long id = ResourceJson.integer(message.get("id"), 1, Integer.MAX_VALUE);
                if (id == null || type == null) throw new IOException();
                Stream stream = stream(id.intValue());
                if (stream == null || stream.channel != this) return;
                switch (type) {
                    case "opened": stream.grant(message.get("credit"), true); break;
                    case "credit": stream.grant(message.get("bytes"), false); break;
                    case "fin":
                        synchronized (stream) { stream.remoteFin = true; }
                        settle(stream);
                        break;
                    case "close": {
                        boolean opened, defer;
                        synchronized (stream) {
                            stream.remoteClosed = true;
                            opened = stream.open;
                            defer = opened && (!stream.activated || stream.writing || !stream.outbox.isEmpty());
                        }
                        if (!opened) stream.opened.completeExceptionally(new IOException("rejected"));
                        else if (defer) settle(stream);
                        else closeStream(stream, false);
                        break;
                    }
                    default: throw new IOException();
                }
            } catch (Exception failure) {
                lose(this);
            }
        }

        @Override public void onBinary(byte[] data) {
            if (data.length <= 4 || data.length > CHUNK + 4) { lose(this); return; }
            Stream stream = stream(ByteBuffer.wrap(data).getInt());
            if (stream == null || stream.channel != this) return;
            int result = stream.receive(data);
            if (result < 0) lose(this);
            else if (result > 0) scheduleDrain(stream);
        }

        @Override public void onClosed(Throwable failure) { lose(this); }
    }

    private final class Stream {
        final int id;
        final Channel channel;
        final Socket socket;
        final CompletableFuture<Void> opened = new CompletableFuture<>();
        final ArrayDeque<byte[]> outbox = new ArrayDeque<>();
        final AtomicBoolean closing = new AtomicBoolean();
        boolean sentOpen, open, activated, writing = true, closed, inputEnded, remoteFin, remoteClosed, shutdown;
        int credit, pending;

        Stream(int id, Channel channel, Socket socket) { this.id = id; this.channel = channel; this.socket = socket; }

        /** -1 protocol violation, 0 queued or ignored, 1 queued and a drain must start. */
        synchronized int receive(byte[] data) {
            if (closed) return 0;
            int length = data.length - 4;
            if (!open || remoteFin || pending + length > WINDOW) return -1;
            pending += length;
            outbox.add(data);
            if (!activated || writing) return 0;
            writing = true;
            return 1;
        }

        synchronized void grant(Object value, boolean first) throws IOException {
            Long count = ResourceJson.integer(value, 1, WINDOW);
            if (count == null || credit + count > WINDOW || first && (open || count != WINDOW) || !first && !open) throw new IOException();
            credit += count.intValue();
            if (first) { open = true; opened.complete(null); }
            notifyAll();
        }

        /** Data may reach the browser only after the SOCKS success reply was written. */
        void activate() {
            boolean schedule;
            synchronized (this) {
                activated = true;
                writing = !outbox.isEmpty();
                schedule = writing;
            }
            if (schedule) scheduleDrain(this);
            else settle(this);
        }

        synchronized int awaitCredit() throws InterruptedException {
            while (!closed && credit == 0) wait();
            return closed ? 0 : credit;
        }

        synchronized void spend(int count) { credit -= count; }

        synchronized void endInput() { inputEnded = true; }
    }

    // ------------------------------------------------------------------ lifecycle

    @Override public void close() {
        ServerSocket listener;
        List<Socket> open;
        Channel active;
        synchronized (this) {
            if (closed) return;
            closed = true;
            listener = server;
            server = null;
            open = new ArrayList<>(sockets);
            sockets.clear();
            active = channel;
        }
        quiet(listener);
        for (Socket socket : open) quiet(socket);
        if (active != null) lose(active);
        timer.shutdownNow();
        io.shutdownNow();
    }

    private void forget(Socket socket) {
        synchronized (this) { sockets.remove(socket); }
        quiet(socket);
    }

    private static String control(String type, int id, Object... fields) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("type", type);
        if (id > 0) value.put("id", id);
        for (int i = 0; i + 1 < fields.length; i += 2) value.put((String) fields[i], fields[i + 1]);
        return ResourceJson.stringify(value, false);
    }

    private static Thread thread(Runnable action, String purpose) {
        Thread thread = new Thread(action, "yuri-gui-network-" + purpose);
        thread.setDaemon(true);
        return thread;
    }

    private static void quiet(AutoCloseable resource) {
        if (resource == null) return;
        try { resource.close(); } catch (Exception ignored) { }
    }

    private static void quiet(HostLease.Socket wire) {
        if (wire == null) return;
        try { wire.close(); } catch (RuntimeException ignored) { }
    }
}
