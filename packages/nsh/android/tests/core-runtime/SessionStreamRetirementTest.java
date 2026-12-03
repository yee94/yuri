package com.yee94.yuri.nsh;

import java.net.InetAddress;
import java.net.ServerSocket;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

public final class SessionStreamRetirementTest {
    public static void main(String[] args) throws Exception {
        cancelledAttemptInterruptsAndClosesLateHook();
        oldCallbacksCannotAffectReplacementAttempt();
        cancelledDirectAttemptClosesIncompleteUpgrade();
        System.out.println("SessionStreamRetirementTest: 3 passed");
    }

    private static void cancelledAttemptInterruptsAndClosesLateHook() throws Exception {
        CountDownLatch entered = new CountDownLatch(1);
        CountDownLatch interrupted = new CountDownLatch(1);
        CountDownLatch aborted = new CountDownLatch(1);
        AtomicReference<SessionMessageStream.Ready> readyCallback = new AtomicReference<>();
        AtomicReference<SessionMessageStream.Event> eventCallback = new AtomicReference<>();
        List<SessionMessageStream.OutputKind> output = new CopyOnWriteArrayList<>();
        SessionMessageStream stream = new SessionMessageStream(new SessionMessageStream.Transport() {
            @Override public boolean relay() { return true; }
            @Override public boolean current() { return true; }
            @Override public SessionMessageStream.Socket open(String cursor) { throw new AssertionError(); }

            @Override public void sse(String cursor, SessionMessageStream.Ready ready, SessionMessageStream.Event event,
                                      Consumer<Runnable> register) {
                readyCallback.set(ready);
                eventCallback.set(event);
                entered.countDown();
                try {
                    new CountDownLatch(1).await();
                } catch (InterruptedException expected) {
                    // Models a transport that obtains the abort hook just as cancellation starts.
                    register.accept(aborted::countDown);
                    interrupted.countDown();
                }
            }
        }, (kind, data) -> output.add(kind));
        Thread controller = new Thread(() -> stream.run(SessionMessageStream.Mode.AUTO));
        controller.setDaemon(true);
        controller.start();
        check(entered.await(2, TimeUnit.SECONDS), "SSE attempt did not enter");
        stream.cancel();
        check(interrupted.await(2, TimeUnit.SECONDS), "retired SSE attempt is still waiting");
        check(aborted.getCount() == 0, "late abort hook did not run");
        readyCallback.get().ready();
        try {
            eventCallback.get().event("{\"type\":\"late\"}", "retired-cursor");
        } catch (RelayTunnelFailure expected) {
            check(expected.kind == RelayTunnelFailure.Kind.CLOSED, "wrong late-event failure");
        }
        controller.join(2000);
        check(!controller.isAlive(), "cancelled controller did not stop");
        check(output.isEmpty() && stream.cursor() == null, "retired callback published output or a cursor");
    }

    private static void oldCallbacksCannotAffectReplacementAttempt() throws Exception {
        CountDownLatch newAttemptReady = new CountDownLatch(1);
        AtomicInteger attempts = new AtomicInteger();
        AtomicReference<SessionMessageStream.Ready> oldReady = new AtomicReference<>();
        AtomicReference<SessionMessageStream.Event> oldEvent = new AtomicReference<>();
        List<SessionMessageStream.OutputKind> output = new CopyOnWriteArrayList<>();
        SessionMessageStream stream = new SessionMessageStream(new SessionMessageStream.Transport() {
            @Override public boolean relay() { return true; }
            @Override public boolean current() { return true; }
            @Override public SessionMessageStream.Socket open(String cursor) { throw new AssertionError(); }

            @Override public void sse(String cursor, SessionMessageStream.Ready ready, SessionMessageStream.Event event,
                                      Consumer<Runnable> register) throws Exception {
                if (attempts.incrementAndGet() == 1) {
                    oldReady.set(ready);
                    oldEvent.set(event);
                    return;
                }
                ready.ready();
                ready.ready();
                event.event("{\"type\":\"new\"}", "new-cursor");
                newAttemptReady.countDown();
                new CountDownLatch(1).await();
            }
        }, (kind, data) -> output.add(kind));
        Thread controller = new Thread(() -> stream.run(SessionMessageStream.Mode.SSE));
        controller.setDaemon(true);
        controller.start();
        try {
            check(newAttemptReady.await(4, TimeUnit.SECONDS), "replacement SSE attempt did not start");
            oldReady.get().ready();
            try {
                oldEvent.get().event("{\"type\":\"old\"}", "old-cursor");
                throw new AssertionError("retired attempt accepted a late event");
            } catch (RelayTunnelFailure expected) {
                check(expected.kind == RelayTunnelFailure.Kind.CLOSED, "wrong old-attempt failure");
            }
            check("new-cursor".equals(stream.cursor()), "retired attempt overwrote the cursor");
            check(output.equals(List.of(SessionMessageStream.OutputKind.DISCONNECTED,
                SessionMessageStream.OutputKind.READY, SessionMessageStream.OutputKind.EVENT)), "unexpected output " + output);
        } finally {
            stream.cancel();
            controller.join(2000);
        }
        check(!controller.isAlive(), "replacement attempt did not stop");
    }

    private static void cancelledDirectAttemptClosesIncompleteUpgrade() throws Exception {
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(3000);
            SessionMessageStream stream = new SessionMessageStream(new SessionMessageStream.Transport() {
                @Override public boolean relay() { return false; }
                @Override public boolean current() { return true; }
                @Override public SessionMessageStream.Socket open(String cursor) { throw new AssertionError(); }

                @Override public SessionMessageStream.Socket open(String cursor, Consumer<Runnable> register)
                        throws Exception {
                    return SessionMessageStreamDirect.open("ws://127.0.0.1:" + server.getLocalPort(), Map.of(),
                        20_000, register);
                }

                @Override public void sse(String cursor, SessionMessageStream.Ready ready, SessionMessageStream.Event event,
                                          Consumer<Runnable> register) { throw new AssertionError(); }
            }, (kind, data) -> { throw new AssertionError("incomplete upgrade emitted " + kind); });
            Thread controller = new Thread(() -> stream.run(SessionMessageStream.Mode.WS));
            controller.setDaemon(true);
            controller.start();
            try (var socket = server.accept()) {
                socket.setSoTimeout(2000);
                var input = socket.getInputStream();
                check(input.read() == 'G', "direct attempt did not send its GET upgrade");
                stream.cancel();
                while (input.read() != -1) { /* Consume the rest of the already-sent request. */ }
            } finally {
                stream.cancel();
                controller.join(2000);
            }
            check(!controller.isAlive(), "incomplete upgrade retained its controller");
        }
    }

    private static void check(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }
}
