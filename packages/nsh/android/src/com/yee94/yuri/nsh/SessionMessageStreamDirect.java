package com.yee94.yuri.nsh;

import java.util.Map;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * Session-only authenticated socket. RuntimeBridge supplies the admitted same-origin
 * request; no credential construction or persistence lives here. Text frames only, so a
 * binary frame is a protocol failure rather than a silently ignored message.
 */
public final class SessionMessageStreamDirect {
    private static final Object INVALID = new Object();
    private static final Object CLOSED = new Object();

    private SessionMessageStreamDirect() {}

    public static SessionMessageStream.Socket open(String url, Map<String, String> headers, int connectTimeoutMs)
            throws Exception {
        return open(url, headers, connectTimeoutMs, ignored -> {});
    }

    static SessionMessageStream.Socket open(String url, Map<String, String> headers, int connectTimeoutMs,
                                            Consumer<Runnable> register)
            throws Exception {
        final LinkedBlockingQueue<Object> queue = new LinkedBlockingQueue<>(2);
        final AtomicBoolean closed = new AtomicBoolean();
        RuntimeBridgeWebSocket client = RuntimeBridgeWebSocket.connect(url, headers, connectTimeoutMs, 1024 * 1024,
            new RuntimeBridgeWebSocket.Listener() {
                @Override public void onOpen() { /* frames follow */ }

                @Override public void onText(String text) {
                    enqueue(text);
                }

                @Override public void onBinary(byte[] data) {
                    enqueue(INVALID);
                }

                @Override public void onClosed(int code, String reason, Throwable failure) {
                    enqueue(failure == null ? CLOSED : failure);
                }
                private void enqueue(Object value) {
                    if (closed.get()) return;
                    try { queue.put(value); } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
                }
            }, false, socket -> register.accept(() -> {
                closed.set(true);
                queue.clear();
                queue.offer(CLOSED);
                try { socket.close(); } catch (java.io.IOException ignored) { /* closed */ }
            }));
        return new SessionMessageStream.Socket() {
            @Override public String receive() throws Exception {
                if (closed.get()) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.CLOSED);
                Object value = queue.take();
                if (value == INVALID) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.INVALID_FRAME);
                if (value == CLOSED) throw new RelayTunnelFailure(RelayTunnelFailure.Kind.WEB_SOCKET_CLOSED);
                if (value instanceof Throwable) throw (Exception) value;
                return (String) value;
            }

            @Override public void close() {
                closed.set(true);
                queue.clear();
                queue.offer(CLOSED);
                client.abort();
            }
        };
    }
}
