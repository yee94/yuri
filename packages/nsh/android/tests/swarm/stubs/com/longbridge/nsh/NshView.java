package com.longbridge.nsh;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public class NshView {
    public interface HostHandler { void handle(Object data, NshHostReply reply); }

    public final Map<String, HostHandler> handlers = new LinkedHashMap<>();
    public final List<Map.Entry<String, Object>> events = new ArrayList<>();

    public synchronized boolean send(String name, Object data) {
        events.add(Map.entry(name, data));
        return true;
    }

    public synchronized void handle(String name, HostHandler handler) {
        handlers.put(name, handler);
    }
}
