package com.longbridge.nsh;

import java.util.concurrent.CompletableFuture;

public final class NshHostReply {
    public final CompletableFuture<Object> future = new CompletableFuture<>();

    public boolean isPost() { return false; }

    public void resolve(Object value) { future.complete(value); }

    public void reject(String message) { future.completeExceptionally(new RuntimeException(message)); }
}
