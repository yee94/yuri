package com.longbridge.nsh;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

public class NshView {
    public interface HostHandler { void handle(Object data, NshHostReply reply); }

    public final Map<String, HostHandler> handlers = new LinkedHashMap<>();
    public final List<Map.Entry<String, Object>> events = new ArrayList<>();

    public synchronized boolean send(String name, Object data) {
        events.add(Map.entry(name, data));
        notifyAll();
        return true;
    }

    public synchronized void awaitEvent(String name, String key, Object value) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (events.stream().noneMatch(e -> name.equals(e.getKey()) && e.getValue() instanceof Map<?, ?> m && value.equals(m.get(key)))) {
            long left = deadline - System.nanoTime();
            if (left <= 0) throw new AssertionError("Missing expected event " + name);
            TimeUnit.NANOSECONDS.timedWait(this, left);
        }
    }

    public synchronized void handle(String name, HostHandler handler) {
        handlers.put(name, handler);
    }
}
