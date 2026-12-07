package com.yee94.yuri.nsh;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/**
 * Reference-counted loopback SOCKS5 gateway leases coordinated with Android's
 * process-global WebView proxy override. Mirrors ios/GuiNetworkLease.swift.
 *
 * At most one gateway (for either the local Host or one selected remote Host)
 * owns the proxy override at a time. {@link #acquire} waits until the WebView
 * proxy override is confirmed active before returning, so plugin WebViews never
 * race ahead of proxy installation. Releasing the last lease, losing the
 * listener, switching target keys, or revoking on Host/lifecycle invalidation
 * closes the gateway and clears the proxy override.
 */
final class GuiNetworkLeases {
    static final class UnsupportedException extends Exception {
        UnsupportedException() { super("proxy_override_unsupported"); }
    }

    /** Injectable WebView proxy adapter; pure Java tests supply a fake, Android uses {@link GuiNetworkProxy}. */
    interface ProxyHook {
        boolean isSupported();
        void apply(int port, Runnable onApplied, Consumer<Throwable> onFailed);
        void clear(Runnable onCleared);
    }

    /** One-shot acquirer bound to a captured Host (and optional remote target). */
    interface Acquirer {
        Lease acquire() throws Exception;
    }

    final class Lease {
        private final UUID id;
        private final int port;
        private Runnable onLost;
        private boolean released;

        private Lease(UUID id, int port) {
            this.id = id;
            this.port = port;
        }

        int port() { return port; }

        synchronized boolean isActive() { return !released; }

        void onLost(Runnable listener) {
            boolean alreadyLost;
            synchronized (this) {
                if (released) {
                    alreadyLost = true;
                } else {
                    onLost = listener;
                    alreadyLost = false;
                }
            }
            if (alreadyLost && listener != null) listener.run();
        }

        void release() {
            synchronized (this) {
                if (released) return;
                released = true;
                onLost = null;
            }
            releaseOwner(id);
        }

        private void notifyLost() {
            Runnable listener;
            synchronized (this) {
                if (released) return;
                released = true;
                listener = onLost;
                onLost = null;
            }
            if (listener != null) listener.run();
        }
    }

    private final ProxyHook proxy;
    private final long idleSeconds;
    private final Object startLock = new Object();
    private String activeKey;
    private GuiNetworkGateway gateway;
    private int port;
    private long generation;
    private long revokeGeneration;
    private final Map<UUID, Lease> owners = new HashMap<>();

    GuiNetworkLeases(ProxyHook proxy) { this(proxy, 60); }

    GuiNetworkLeases(ProxyHook proxy, long idleSeconds) {
        this.proxy = proxy;
        this.idleSeconds = idleSeconds;
    }

    /**
     * Acquires a lease for {@code key}. Must be called off the UI thread.
     * Blocks until the loopback SOCKS5 listener is bound and the WebView proxy
     * override is confirmed applied.
     */
    Lease acquire(String key, Set<String> direct, BooleanSupplier current, GuiNetworkGateway.Opener opener) throws Exception {
        if (!proxy.isSupported()) throw new UnsupportedException();
        if (key == null || !current.getAsBoolean()) throw ResourceFailure.stale();

        synchronized (startLock) {
            GuiNetworkGateway oldGateway = null;
            List<Lease> revokedOwners = null;
            long startRevokeGen;
            UUID id = UUID.randomUUID();

            synchronized (this) {
                if (!current.getAsBoolean()) throw ResourceFailure.stale();
                if (gateway != null && key.equals(activeKey) && port > 0) {
                    Lease lease = new Lease(id, port);
                    owners.put(id, lease);
                    return lease;
                }
                startRevokeGen = revokeGeneration;
                if (gateway != null) {
                    oldGateway = gateway;
                    gateway = null;
                    activeKey = null;
                    port = 0;
                    generation++;
                    revokedOwners = new ArrayList<>(owners.values());
                    owners.clear();
                }
            }

            if (oldGateway != null) oldGateway.close();
            if (revokedOwners != null) {
                for (Lease lease : revokedOwners) lease.notifyLost();
            }

            if (!current.getAsBoolean()) {
                clearIfEmpty();
                throw ResourceFailure.stale();
            }

            final long[] genBox = new long[1];
            GuiNetworkGateway created = new GuiNetworkGateway(direct, opener, () -> onGatewayLost(genBox[0]), idleSeconds);
            int boundPort;
            try {
                boundPort = created.start();
                CompletableFuture<Void> applied = new CompletableFuture<>();
                proxy.apply(boundPort, () -> applied.complete(null), applied::completeExceptionally);
                applied.get(5, TimeUnit.SECONDS);
            } catch (Exception failure) {
                created.close();
                clearIfEmpty();
                if (failure instanceof InterruptedException) Thread.currentThread().interrupt();
                throw failure;
            }

            synchronized (this) {
                if (!current.getAsBoolean() || revokeGeneration != startRevokeGen) {
                    created.close();
                    if (gateway == null) proxy.clear(() -> {});
                    throw ResourceFailure.stale();
                }
                long createdGen = ++generation;
                genBox[0] = createdGen;
                activeKey = key;
                gateway = created;
                port = boundPort;
                Lease lease = new Lease(id, boundPort);
                owners.put(id, lease);
                return lease;
            }
        }
    }

    private void clearIfEmpty() {
        boolean empty;
        synchronized (this) { empty = gateway == null; }
        if (empty) proxy.clear(() -> {});
    }

    private void releaseOwner(UUID id) {
        GuiNetworkGateway closing = null;
        boolean clearProxy = false;
        synchronized (this) {
            if (owners.remove(id) == null) return;
            if (owners.isEmpty() && gateway != null) {
                closing = gateway;
                gateway = null;
                activeKey = null;
                port = 0;
                generation++;
                clearProxy = true;
            }
        }
        if (closing != null) closing.close();
        if (clearProxy) proxy.clear(() -> {});
    }

    private void onGatewayLost(long lostGeneration) {
        GuiNetworkGateway closing;
        List<Lease> lostOwners;
        synchronized (this) {
            if (gateway == null || generation != lostGeneration) return;
            closing = gateway;
            gateway = null;
            activeKey = null;
            port = 0;
            generation++;
            lostOwners = new ArrayList<>(owners.values());
            owners.clear();
        }
        closing.close();
        proxy.clear(() -> {});
        for (Lease lease : lostOwners) lease.notifyLost();
    }

    void revoke() {
        GuiNetworkGateway closing;
        List<Lease> lostOwners;
        boolean clearProxy;
        synchronized (this) {
            revokeGeneration++;
            closing = gateway;
            gateway = null;
            activeKey = null;
            port = 0;
            generation++;
            lostOwners = new ArrayList<>(owners.values());
            owners.clear();
            clearProxy = closing != null;
        }
        if (closing != null) closing.close();
        if (clearProxy) proxy.clear(() -> {});
        for (Lease lease : lostOwners) lease.notifyLost();
    }
}
