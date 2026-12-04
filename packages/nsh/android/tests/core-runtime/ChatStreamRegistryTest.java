package com.yee94.yuri.nsh;

public final class ChatStreamRegistryTest {
    private static final HostLease.Scope LEASE = new HostLease.Scope("host", "lease");
    private static final HostLease.Scope NEW_LEASE = new HostLease.Scope("host", "new-lease");

    public static void main(String[] args) {
        stopBeforeWorkerStarts();
        workersFinishOutOfOrder();
        oldStopAndFinishAfterReplacement();
        stopOldWhileReplacementIsPending();
        hostRetirementClearsBothSlots();
        System.out.println("ChatStreamRegistryTest: 5 passed");
    }

    private static void stopBeforeWorkerStarts() {
        ChatStreamRegistry<String> registry = new ChatStreamRegistry<>();
        var queued = registry.reserve(LEASE, "old");
        check(registry.stop(LEASE, "old") == null && !registry.isPending(queued));
        rejectsInstall(registry, queued);
    }

    private static void workersFinishOutOfOrder() {
        ChatStreamRegistry<String> registry = new ChatStreamRegistry<>();
        var first = registry.reserve(LEASE, "old");
        var second = registry.reserve(LEASE, "new");
        check(second.generation() > first.generation());
        registry.abandon(first);
        check(registry.install(second, "new socket") == null);
        rejectsInstall(registry, first);
        check(registry.isCurrent(second));
    }

    private static void oldStopAndFinishAfterReplacement() {
        ChatStreamRegistry<String> registry = new ChatStreamRegistry<>();
        var first = registry.reserve(LEASE, "old");
        registry.install(first, "old socket");
        var second = registry.reserve(LEASE, "new");
        check("old socket".equals(registry.install(second, "new socket")));
        check(registry.stop(LEASE, "old") == null);
        check(registry.stop(NEW_LEASE, "new") == null);
        registry.finished(first);
        check(registry.isCurrent(second));
        check("new socket".equals(registry.stop(LEASE, "new")) && !registry.isCurrent(second));
    }

    private static void stopOldWhileReplacementIsPending() {
        ChatStreamRegistry<String> registry = new ChatStreamRegistry<>();
        var first = registry.reserve(LEASE, "old");
        registry.install(first, "old socket");
        var second = registry.reserve(NEW_LEASE, "new");
        check(registry.stop(LEASE, "new") == null);
        check("old socket".equals(registry.stop(LEASE, "old")));
        check(registry.isPending(second) && !registry.isCurrent(first));
        check(registry.install(second, "new socket") == null && registry.isCurrent(second));
    }

    private static void hostRetirementClearsBothSlots() {
        ChatStreamRegistry<String> registry = new ChatStreamRegistry<>();
        var first = registry.reserve(LEASE, "old");
        registry.install(first, "old socket");
        var second = registry.reserve(LEASE, "new");
        check("old socket".equals(registry.retire()));
        check(!registry.isCurrent(first) && !registry.isPending(second));
        rejectsInstall(registry, second);
    }

    private static void rejectsInstall(ChatStreamRegistry<String> registry, ChatStreamRegistry.Start start) {
        try {
            registry.install(start, "stale socket");
            throw new AssertionError("Installed a retired start");
        } catch (IllegalStateException expected) { /* retired */ }
    }

    private static void check(boolean condition) {
        if (!condition) throw new AssertionError("Unexpected chat stream registry state");
    }
}
