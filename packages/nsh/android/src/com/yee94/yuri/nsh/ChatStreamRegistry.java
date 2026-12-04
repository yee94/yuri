package com.yee94.yuri.nsh;

/** Pending and installed Chat streams share RuntimeBridge's state lock. */
final class ChatStreamRegistry<T> {
    record Start(HostLease.Scope scope, String owner, long generation) {
        boolean matches(HostLease.Scope expected, String ownerID) {
            return scope.equals(expected) && owner.equals(ownerID);
        }
    }

    private long generation;
    private Start pending;
    private Start active;
    private T stream;

    Start reserve(HostLease.Scope scope, String owner) {
        pending = new Start(scope, owner, ++generation);
        return pending;
    }

    boolean isPending(Start start) { return pending != null && pending.generation() == start.generation(); }

    void abandon(Start start) {
        if (isPending(start)) pending = null;
    }

    T install(Start start, T value) {
        if (!isPending(start)) throw new IllegalStateException("Chat stream start retired");
        T previous = stream;
        pending = null;
        active = start;
        stream = value;
        return previous;
    }

    boolean isCurrent(Start start) { return active != null && active.generation() == start.generation(); }

    void finished(Start start) {
        if (isCurrent(start)) detach();
    }

    T stop(HostLease.Scope scope, String owner) {
        if (pending != null && pending.matches(scope, owner)) pending = null;
        return active != null && active.matches(scope, owner) ? detach() : null;
    }

    T retire() {
        pending = null;
        return detach();
    }

    private T detach() {
        T previous = stream;
        active = null;
        stream = null;
        return previous;
    }
}
