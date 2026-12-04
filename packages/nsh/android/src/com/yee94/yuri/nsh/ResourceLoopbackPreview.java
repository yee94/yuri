package com.yee94.yuri.nsh;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/** One native resource owner, one browser origin and one remote TCP destination. */
final class ResourceLoopbackPreview implements AutoCloseable, HostLease.SocketListener {
    private static final int CLIENTS = 6, CHUNK = 16 * 1024, WINDOW = 128 * 1024, HEADER_LIMIT = 16 * 1024;
    private static final int UPLOAD_LIMIT = 1024 * 1024;
    private static final long LEASE_SECONDS = 300;
    private static final Set<String> REQUEST_HEADERS = Set.of("accept", "content-type", "range", "if-none-match",
            "if-modified-since", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol");
    private static final Set<String> RESPONSE_HEADERS = Set.of("content-type", "content-encoding", "content-range",
            "accept-ranges", "etag", "last-modified", "content-security-policy");
    private static final String COOKIE = "YuriResourceAdmission";
    private static final String TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";

    private final ResourceWebPreviewScope.Loopback target;
    private final ResourceWebPreviewView.Current current;
    private final Runnable retired;
    private final ServerSocket server;
    private final String authority;
    private final String origin;
    private final String upstreamAuthority;
    private final String destination;
    private final int port;
    private final String admission = COOKIE + "=" + UUID.randomUUID() + UUID.randomUUID();
    private final Set<Socket> clients = new HashSet<>();
    private final Map<Integer, Stream> streams = new HashMap<>();
    private final CompletableFuture<Void> ready = new CompletableFuture<>();
    private final ExecutorService workers = Executors.newFixedThreadPool(2 * CLIENTS, task -> thread(task, "request"));
    private final ScheduledExecutorService lifetime = Executors.newSingleThreadScheduledExecutor(task -> thread(task, "lease"));
    private HostLease.Socket wire;
    private Runnable cancel;
    private boolean closed;
    private int next = 1;
    private int remaining = ResourceWebPreviewScope.TOTAL_LIMIT;

    ResourceLoopbackPreview(ResourceWebPreviewScope.Loopback target, ResourceWebPreviewView.Current current, Runnable retired) throws IOException {
        this.target = target;
        this.current = current;
        this.retired = retired;
        port = target.parts.port == -1 ? 80 : target.parts.port;
        String host = target.parts.host.toLowerCase(Locale.ROOT);
        destination = host.equals("[::1]") ? "::1" : "127.0.0.1";
        upstreamAuthority = (host.equals("0.0.0.0") ? destination : host) + (port == 80 ? "" : ":" + port);
        server = new ServerSocket();
        try { server.bind(new InetSocketAddress("127.0.0.1", 0), CLIENTS); }
        catch (IOException failure) { close(server); throw failure; }
        authority = UUID.randomUUID() + ".localhost:" + server.getLocalPort();
        origin = "http://" + authority;
    }

    String origin() { return origin; }

    String entry() {
        return origin + (target.parts.path.isEmpty() ? "/" : target.parts.path)
                + (target.parts.query == null ? "" : "?" + target.parts.query)
                + (target.parts.fragment == null ? "" : "#" + target.parts.fragment);
    }

    String cookie() { return admission + "; Path=/; HttpOnly; SameSite=Strict"; }

    String expiredCookie() { return COOKIE + "=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"; }

    boolean matches(String url) {
        try {
            URI uri = URI.create(url);
            return "http".equals(uri.getScheme()) && authority.equals(uri.getRawAuthority());
        } catch (IllegalArgumentException failure) { return false; }
    }

    void start(HostLease lease, Object remote) throws Exception {
        lifetime.schedule(() -> { close(); }, LEASE_SECONDS, TimeUnit.SECONDS);
        HostLease.Socket opened = lease.openRemotePreviewNetwork(remote, this, this::registerCancel);
        synchronized (this) {
            if (!closed) wire = opened;
        }
        ready.get(15, TimeUnit.SECONDS);
        if (!active()) throw ResourceFailure.stale();
        lifetime.scheduleWithFixedDelay(() -> {
            try { control(Map.of("type", "ping")); }
            catch (Exception failure) { close(); }
        }, 15, 15, TimeUnit.SECONDS);
        thread(this::accept, "accept").start();
    }

    private void registerCancel(Runnable action) {
        synchronized (this) {
            if (!closed) { cancel = action; return; }
        }
        action.run();
    }

    synchronized boolean active() { return !closed && current.current(); }

    private void accept() {
        try {
            while (active()) {
                Socket socket = server.accept();
                synchronized (this) {
                    if (closed || clients.size() >= CLIENTS) { close(socket); continue; }
                    clients.add(socket);
                    workers.execute(() -> handle(socket));
                }
            }
        } catch (IOException failure) { close(); }
    }

    private void handle(Socket socket) {
        boolean responseStarted = false;
        try {
            socket.setSoTimeout(5000);
            InputStream input = new BufferedInputStream(socket.getInputStream());
            OutputStream output = socket.getOutputStream();
            Head request = Head.read(input);
            String[] line = request.line.split(" ", -1);
            if (line.length != 3 || !"HTTP/1.1".equals(line[2]) || !safePath(line[1]) || !allowed(request)) {
                status(output, 403); return;
            }
            String method = line[0];
            boolean ws = request.headers.containsKey("upgrade");
            if (!Set.of("GET", "HEAD", "POST").contains(method)) { status(output, 405); return; }
            if ((ws || method.equals("POST")) && !origin.equals(request.get("origin"))) { status(output, 403); return; }
            if (request.headers.containsKey("transfer-encoding") || request.headers.containsKey("expect")) {
                status(output, 400); return;
            }
            long length = request.length();
            if (length > UPLOAD_LIMIT || length > 0 && !method.equals("POST")) { status(output, 413); return; }
            if (ws && (!method.equals("GET") || !validUpgrade(request))) { status(output, 400); return; }
            byte[] body = readExactly(input, (int) Math.max(0, length));
            try (Stream stream = open(socket)) {
                StringBuilder encoded = new StringBuilder(method).append(' ').append(line[1]).append(" HTTP/1.1\r\n");
                append(encoded, "Host", upstreamAuthority);
                append(encoded, "Connection", ws ? "Upgrade" : "close");
                if (ws) append(encoded, "Upgrade", "websocket");
                if (request.get("origin") != null) append(encoded, "Origin", "http://" + upstreamAuthority);
                for (String header : REQUEST_HEADERS) {
                    String value = request.get(header);
                    if (value != null && (ws || !header.startsWith("sec-websocket-"))) append(encoded, header, value);
                }
                if (method.equals("POST")) append(encoded, "Content-Length", Integer.toString(body.length));
                stream.write(encoded.append("\r\n").toString().getBytes(StandardCharsets.ISO_8859_1));
                stream.write(body);
                InputStream upstream = new BufferedInputStream(stream.input());
                Head response = Head.read(upstream);
                int code = response.status();
                if (code == 101) {
                    if (!ws || !validAccept(request, response)) throw new IOException();
                    StringBuilder upgrade = new StringBuilder("HTTP/1.1 101 Switching Protocols\r\n");
                    append(upgrade, "Connection", "Upgrade");
                    append(upgrade, "Upgrade", "websocket");
                    append(upgrade, "Sec-WebSocket-Accept", response.get("sec-websocket-accept"));
                    if (response.get("sec-websocket-protocol") != null) {
                        append(upgrade, "Sec-WebSocket-Protocol", response.get("sec-websocket-protocol"));
                    }
                    responseStarted = true;
                    output.write(upgrade.append("\r\n").toString().getBytes(StandardCharsets.ISO_8859_1));
                    socket.setSoTimeout(0);
                    workers.execute(() -> uploadWebSocket(input, stream));
                    copy(upstream, output, -1, false);
                } else {
                    String headers = responseHeaders(response, code, line[1]);
                    responseStarted = true;
                    output.write(headers.getBytes(StandardCharsets.ISO_8859_1));
                    if (!method.equals("HEAD") && code != 204 && code != 205 && code != 304) responseBody(response, upstream, output);
                }
                output.flush();
            }
        } catch (Exception failure) {
            if (!responseStarted) {
                try { status(socket.getOutputStream(), 502); } catch (IOException ignored) { }
            }
        } finally {
            close(socket);
            synchronized (this) { clients.remove(socket); }
        }
    }

    private boolean allowed(Head req) {
        String site = req.get("sec-fetch-site");
        String source = req.get("origin");
        if (!active() || !authority.equals(req.get("host")) || req.get("cookie") == null
                || source != null && !origin.equals(source) || site != null && !Set.of("none", "same-origin").contains(site)) return false;
        int matches = 0;
        for (String crumb : req.get("cookie").split(";")) {
            String value = crumb.trim();
            if (value.startsWith(COOKIE + "=")) {
                if (!MessageDigest.isEqual(admission.getBytes(StandardCharsets.US_ASCII), value.getBytes(StandardCharsets.US_ASCII))) return false;
                matches++;
            }
        }
        return matches == 1;
    }

    private static boolean safePath(String path) {
        if (!path.startsWith("/") || path.startsWith("//") || path.indexOf('#') >= 0 || path.indexOf('\\') >= 0) return false;
        try {
            URI uri = URI.create(path);
            if (uri.isAbsolute() || uri.getRawAuthority() != null) return false;
            ResourceWebPreviewScope.loopback("http://localhost" + path);
            return true;
        } catch (IllegalArgumentException | ResourceFailure invalid) { return false; }
    }

    private String responseHeaders(Head response, int status, String requestPath) throws IOException {
        if (status < 200 || status > 599 || response.length() > ResourceWebPreviewScope.RESPONSE_LIMIT) throw new IOException();
        String transfer = response.get("transfer-encoding");
        if (transfer != null && (!"chunked".equalsIgnoreCase(transfer) || response.get("content-length") != null)) throw new IOException();
        StringBuilder out = new StringBuilder("HTTP/1.1 ").append(status).append(" Preview\r\n");
        append(out, "Connection", "close");
        append(out, "Cache-Control", "no-store");
        append(out, "Referrer-Policy", "no-referrer");
        append(out, "X-Content-Type-Options", "nosniff");
        append(out, "Content-Security-Policy", "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; "
                + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; "
                + "connect-src 'self' ws://" + authority + "; form-action 'self'; frame-src 'none'; frame-ancestors 'none'; "
                + "worker-src 'none'; object-src 'none'; base-uri 'self'; sandbox allow-same-origin allow-scripts allow-forms");
        for (String header : RESPONSE_HEADERS) {
            String value = response.get(header);
            if (value != null) append(out, header, value);
        }
        if (status >= 300 && status < 400 && response.get("location") != null) {
            // Redirects are browser-owned after this origin check. Never ask it to dial the remote Host directly.
            URI original = URI.create("http://" + upstreamAuthority);
            URI redirect;
            try { redirect = URI.create(original + requestPath).resolve(response.get("location")); }
            catch (IllegalArgumentException failure) { throw new IOException(); }
            if (!original.getScheme().equals(redirect.getScheme()) || !upstreamAuthority.equals(redirect.getRawAuthority())) throw new IOException();
            String path = redirect.getRawPath().isEmpty() ? "/" : redirect.getRawPath();
            if (redirect.getRawQuery() != null) path += "?" + redirect.getRawQuery();
            if (!safePath(path)) throw new IOException();
            append(out, "Location", origin + path + (redirect.getRawFragment() == null ? "" : "#" + redirect.getRawFragment()));
        }
        if (response.length() >= 0) append(out, "Content-Length", Long.toString(response.length()));
        return out.append("\r\n").toString();
    }

    private void responseBody(Head response, InputStream input, OutputStream output) throws IOException {
        if (response.get("transfer-encoding") == null) {
            copy(input, output, response.length(), true);
            return;
        }
        int received = 0;
        while (true) {
            String size = new Lines(input).line().split(";", 2)[0];
            if (!size.matches("[0-9A-Fa-f]{1,8}")) throw new IOException();
            long count = Long.parseLong(size, 16);
            if (count == 0) return;
            if (count > ResourceWebPreviewScope.RESPONSE_LIMIT - received) throw new IOException();
            received += (int) count;
            copy(input, output, count, true);
            if (input.read() != '\r' || input.read() != '\n') throw new IOException();
        }
    }

    private void uploadWebSocket(InputStream input, Stream stream) {
        try {
            byte[] buffer = new byte[CHUNK];
            for (int count; (count = input.read(buffer)) != -1;) {
                charge(count);
                stream.write(java.util.Arrays.copyOf(buffer, count));
            }
            control(Map.of("type", "fin", "id", stream.id));
        } catch (Exception failure) { close(stream.client); }
    }

    private void copy(InputStream input, OutputStream output, long count, boolean http) throws IOException {
        byte[] buffer = new byte[CHUNK];
        int total = 0;
        while (count != 0) {
            int size = input.read(buffer, 0, count < 0 ? buffer.length : (int) Math.min(count, buffer.length));
            if (size < 0) {
                if (count > 0) throw new EOFException();
                return;
            }
            if (http && (total += size) > ResourceWebPreviewScope.RESPONSE_LIMIT) throw new IOException();
            charge(size);
            output.write(buffer, 0, size);
            if (count > 0) count -= size;
        }
    }

    private synchronized void charge(int bytes) throws IOException {
        if (!active() || bytes > remaining) throw new IOException();
        remaining -= bytes;
    }

    private static boolean validUpgrade(Head req) {
        try {
            return "websocket".equalsIgnoreCase(req.get("upgrade")) && hasToken(req.get("connection"), "upgrade")
                    && "13".equals(req.get("sec-websocket-version"))
                    && Base64.getDecoder().decode(req.get("sec-websocket-key")).length == 16;
        } catch (IllegalArgumentException | NullPointerException failure) { return false; }
    }

    private static boolean validAccept(Head request, Head response) throws Exception {
        String key = request.get("sec-websocket-key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        String accept = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest(key.getBytes(StandardCharsets.US_ASCII)));
        String protocol = response.get("sec-websocket-protocol");
        return accept.equals(response.get("sec-websocket-accept")) && "websocket".equalsIgnoreCase(response.get("upgrade"))
                && hasToken(response.get("connection"), "upgrade") && response.get("sec-websocket-extensions") == null
                && (protocol == null || protocol.matches(TOKEN) && hasToken(request.get("sec-websocket-protocol"), protocol, false));
    }

    private static boolean hasToken(String value, String token) { return hasToken(value, token, true); }

    private static boolean hasToken(String value, String token, boolean ignoreCase) {
        if (value == null) return false;
        for (String part : value.split(",")) {
            if (ignoreCase ? token.equalsIgnoreCase(part.trim()) : token.equals(part.trim())) return true;
        }
        return false;
    }

    private static void append(StringBuilder value, String name, String header) { value.append(name).append(": ").append(header).append("\r\n"); }

    private static void status(OutputStream out, int code) throws IOException {
        out.write(("HTTP/1.1 " + code + " Rejected\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n")
                .getBytes(StandardCharsets.US_ASCII));
    }

    private static byte[] readExactly(InputStream input, int count) throws IOException {
        byte[] buffer = new byte[count];
        for (int offset = 0; offset < count;) {
            int read = input.read(buffer, offset, count - offset);
            if (read < 0) throw new EOFException();
            offset += read;
        }
        return buffer;
    }

    private static final class Lines {
        private final InputStream input;
        private final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        private int budget = HEADER_LIMIT;

        Lines(InputStream input) { this.input = input; }

        String line() throws IOException {
            ByteArrayOutputStream line = new ByteArrayOutputStream();
            while (--budget >= 0 && System.nanoTime() < deadline) {
                int value = input.read();
                if (value == '\r' && input.read() == '\n') return line.toString("ISO-8859-1");
                if (value < 32 && value != '\t' || value == 127) throw new IOException();
                line.write(value);
            }
            throw new IOException();
        }
    }

    private static final class Head {
        final String line;
        final Map<String, String> headers = new LinkedHashMap<>();

        Head(String line) { this.line = line; }

        static Head read(InputStream input) throws IOException {
            Lines lines = new Lines(input);
            Head head = new Head(lines.line());
            for (String line; !(line = lines.line()).isEmpty();) {
                int colon = line.indexOf(':');
                if (colon <= 0 || !line.substring(0, colon).matches(TOKEN)) throw new IOException();
                String key = line.substring(0, colon).toLowerCase(Locale.ROOT);
                String value = line.substring(colon + 1).trim();
                if (head.headers.putIfAbsent(key, value) != null) {
                    if ("set-cookie".equals(key)) continue;
                    if (!"content-security-policy".equals(key)) throw new IOException();
                    head.headers.merge(key, value, (first, second) -> first + ", " + second);
                }
            }
            return head;
        }

        String get(String key) { return headers.get(key); }

        long length() throws IOException {
            String value = get("content-length");
            if (value == null) return -1;
            if (!value.matches("[0-9]{1,10}")) throw new IOException();
            return Long.parseLong(value);
        }

        int status() throws IOException {
            String[] parts = line.split(" ", 3);
            if (parts.length < 2 || !parts[0].matches("HTTP/1\\.[01]") || !parts[1].matches("[1-5][0-9]{2}")) throw new IOException();
            return Integer.parseInt(parts[1]);
        }
    }

    private Stream open(Socket client) throws Exception {
        Stream stream;
        synchronized (this) {
            if (!active() || next > 256 || streams.size() >= CLIENTS) throw new IOException();
            stream = new Stream(next++, client);
            streams.put(stream.id, stream);
        }
        try {
            control(Map.of("type", "open", "id", stream.id, "hostname", destination, "port", port));
            stream.opened.get(15, TimeUnit.SECONDS);
            return stream;
        } catch (Exception failure) { stream.close(); throw failure; }
    }

    private void control(Map<String, Object> message) throws Exception { socket().sendText(ResourceJson.stringify(message, false)).get(); }

    private synchronized HostLease.Socket socket() throws IOException {
        if (!active() || wire == null) throw new IOException();
        return wire;
    }

    @Override public void onText(String text) {
        try {
            Map<String, Object> message = ResourceJson.object(ResourceJson.parse(text));
            if (message == null) throw new IOException();
            String type = ResourceJson.text(message.get("type"));
            if ("ready".equals(type)) {
                Long version = ResourceJson.integer(message.get("version"), 1, 1);
                if (version == null || ready.isDone()) throw new IOException();
                String peerOrigin = ResourceJson.text(message.get("httpOrigin"));
                if (peerOrigin == null || ResourceWebPreviewScope.loopback(peerOrigin).parts.port == port) throw new IOException();
                ready.complete(null);
                return;
            }
            if ("pong".equals(type)) return;
            Long id = ResourceJson.integer(message.get("id"), 1, 256);
            if (id == null) throw new IOException();
            Stream stream;
            synchronized (this) { stream = streams.get(id.intValue()); }
            if (stream == null) return;
            if ("opened".equals(type)) stream.grant(message.get("credit"), true);
            else if ("credit".equals(type)) stream.grant(message.get("bytes"), false);
            else if ("fin".equals(type) || "close".equals(type)) stream.finish();
            else throw new IOException();
        } catch (Exception failure) { close(); }
    }

    @Override public void onBinary(byte[] data) {
        if (data.length <= 4 || data.length > CHUNK + 4) { close(); return; }
        Stream stream;
        synchronized (this) { stream = streams.get(ByteBuffer.wrap(data).getInt()); }
        if (stream != null && !stream.receive(data)) close();
    }

    @Override public void onClosed(Throwable failure) { close(); }

    @Override public void close() {
        Runnable cleanup;
        Set<Socket> closing;
        Stream[] pending;
        synchronized (this) {
            if (closed) return;
            closed = true;
            cleanup = cancel;
            cancel = null;
            wire = null;
            closing = new HashSet<>(clients);
            pending = streams.values().toArray(new Stream[0]);
            streams.clear();
        }
        ready.completeExceptionally(new IOException());
        close(server);
        for (Socket client : closing) close(client);
        for (Stream stream : pending) stream.finish();
        lifetime.shutdownNow();
        workers.shutdownNow();
        try { if (cleanup != null) cleanup.run(); }
        finally { retired.run(); }
    }

    private final class Stream implements AutoCloseable {
        final int id;
        final Socket client;
        final CompletableFuture<Void> opened = new CompletableFuture<>();
        final ArrayDeque<byte[]> inbox = new ArrayDeque<>();
        int inbound;
        int credit;
        boolean ended;

        Stream(int id, Socket client) { this.id = id; this.client = client; }

        synchronized void grant(Object value, boolean first) throws IOException {
            Long count = ResourceJson.integer(value, 1, WINDOW);
            if (count == null || (credit + count) > WINDOW || first && opened.isDone()) throw new IOException();
            credit += count.intValue();
            if (first) opened.complete(null);
            notifyAll();
        }

        synchronized boolean receive(byte[] data) {
            if (ended || inbound + data.length - 4 > WINDOW || inbox.size() >= 256) return false;
            inbound += data.length - 4;
            inbox.add(data);
            notifyAll();
            return true;
        }

        synchronized void finish() {
            ended = true;
            opened.completeExceptionally(new IOException());
            notifyAll();
        }

        void write(byte[] bytes) throws Exception {
            for (int offset = 0; offset < bytes.length;) {
                int count;
                synchronized (this) {
                    await(() -> credit > 0 || ended);
                    if (ended) throw new EOFException();
                    count = Math.min(Math.min(CHUNK, credit), bytes.length - offset);
                    credit -= count;
                }
                byte[] frame = ByteBuffer.allocate(count + 4).putInt(id).put(bytes, offset, count).array();
                socket().sendBinary(frame).get();
                offset += count;
            }
        }

        InputStream input() {
            return new InputStream() {
                private byte[] next;
                private int offset;

                @Override public int read() throws IOException {
                    byte[] one = new byte[1];
                    return read(one, 0, 1) < 0 ? -1 : one[0] & 255;
                }

                @Override public int read(byte[] bytes, int start, int length) throws IOException {
                    if (length == 0) return 0;
                    if (next == null || offset == next.length) {
                        try { next = packet(); } catch (Exception failure) { throw new IOException(); }
                        offset = 4;
                        if (next == null) return -1;
                    }
                    int count = Math.min(length, next.length - offset);
                    System.arraycopy(next, offset, bytes, start, count);
                    offset += count;
                    return count;
                }
            };
        }

        private byte[] packet() throws Exception {
            byte[] bytes;
            boolean replenish;
            synchronized (this) {
                await(() -> ended || !inbox.isEmpty());
                bytes = inbox.poll();
                if (bytes == null) return null;
                inbound -= bytes.length - 4;
                replenish = !ended;
            }
            if (replenish) control(Map.of("type", "credit", "id", id, "bytes", bytes.length - 4));
            return bytes;
        }

        private void await(java.util.function.BooleanSupplier ready) throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(120);
            while (!ready.getAsBoolean()) {
                long remaining = deadline - System.nanoTime();
                if (remaining <= 0) throw new IOException();
                TimeUnit.NANOSECONDS.timedWait(this, remaining);
            }
        }

        @Override public void close() {
            finish();
            synchronized (ResourceLoopbackPreview.this) { streams.remove(id); }
            try { control(Map.of("type", "close", "id", id)); } catch (Exception ignored) { }
        }
    }

    private static Thread thread(Runnable action, String purpose) {
        Thread thread = new Thread(action, "yuri-preview-" + purpose);
        thread.setDaemon(true);
        return thread;
    }

    private static void close(AutoCloseable resource) {
        try { resource.close(); } catch (Exception ignored) { }
    }
}
