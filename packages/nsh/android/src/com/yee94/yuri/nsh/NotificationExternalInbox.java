package com.yee94.yuri.nsh;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

/**
 * In-memory tap store for Android background notification stream alerts.
 * Mirrors iOS NativeIOSPush's `notification.external.peek` / `take` contract:
 * Intent extras carry only an opaque receipt UUID; routing requires matching the
 * currently selected Host connectionID + authorizationID.
 */
public final class NotificationExternalInbox {
    private static final int LIMIT = 256;

    public static final class Entry {
        public final String receipt;
        public final String connectionID;
        public final String authorizationID;
        public final String kind;
        public final String id;
        public final String projectID;

        Entry(String receipt, String connectionID, String authorizationID, String kind, String id, String projectID) {
            this.receipt = receipt;
            this.connectionID = connectionID;
            this.authorizationID = authorizationID;
            this.kind = kind;
            this.id = id;
            this.projectID = projectID;
        }

        public Map<String, Object> publicValue() {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("receipt", receipt);
            out.put("kind", kind);
            out.put("id", id);
            if (projectID != null) out.put("projectID", projectID);
            return out;
        }
    }

    private final Map<String, Entry> entries = new LinkedHashMap<>();
    private String pendingReceipt;
    private Runnable onAvailable;

    public synchronized void setOnAvailable(Runnable listener) {
        this.onAvailable = listener;
    }

    /** Records an alert destination and returns its opaque receipt UUID for the OS PendingIntent. */
    public synchronized String record(String connectionID, String authorizationID,
                                      NotificationStreamConfig.Destination destination) {
        if (destination == null || !NotificationPolicy.identifier(connectionID)
                || !NotificationPolicy.identifier(authorizationID) || "legacy".equals(authorizationID)) {
            return null;
        }
        if (!NotificationPolicy.TARGETS.contains(destination.kind)
                || !NotificationPolicy.identifier(destination.id) || "live".equals(destination.id)) {
            return null;
        }
        if (destination.projectID != null && !NotificationPolicy.identifier(destination.projectID)) {
            return null;
        }
        String receipt = UUID.randomUUID().toString();
        entries.put(receipt, new Entry(receipt, connectionID, authorizationID,
                destination.kind, destination.id, destination.projectID));
        while (entries.size() > LIMIT) {
            Iterator<String> it = entries.keySet().iterator();
            if (!it.hasNext()) break;
            String oldest = it.next();
            if (oldest.equals(pendingReceipt)) {
                if (!it.hasNext()) break;
                oldest = it.next();
            }
            entries.remove(oldest);
        }
        return receipt;
    }

    /** Records a user tap carrying an opaque receipt UUID from an Android notification Intent. */
    public boolean receiveTap(String receipt) {
        Runnable listener;
        synchronized (this) {
            if (!NotificationPolicy.uuid(receipt) || !entries.containsKey(receipt)) return false;
            pendingReceipt = receipt;
            listener = onAvailable;
        }
        if (listener != null) listener.run();
        return true;
    }

    public synchronized Map<String, Object> peek(String connectionID, String authorizationID) {
        if (pendingReceipt == null) return null;
        Entry entry = entries.get(pendingReceipt);
        if (entry == null) {
            pendingReceipt = null;
            return null;
        }
        if (!Objects.equals(entry.connectionID, connectionID)
                || !Objects.equals(entry.authorizationID, authorizationID)) {
            return null;
        }
        return entry.publicValue();
    }

    public synchronized boolean take(String receipt, String connectionID, String authorizationID) {
        if (pendingReceipt == null || !pendingReceipt.equals(receipt)) return false;
        Entry entry = entries.get(receipt);
        if (entry == null || !Objects.equals(entry.connectionID, connectionID)
                || !Objects.equals(entry.authorizationID, authorizationID)) {
            return false;
        }
        pendingReceipt = null;
        entries.remove(receipt);
        return true;
    }

    public synchronized void clearForAuthorization(String connectionID, String authorizationID) {
        Iterator<Map.Entry<String, Entry>> it = entries.entrySet().iterator();
        while (it.hasNext()) {
            Entry entry = it.next().getValue();
            if (Objects.equals(entry.connectionID, connectionID)
                    && Objects.equals(entry.authorizationID, authorizationID)) {
                if (entry.receipt.equals(pendingReceipt)) pendingReceipt = null;
                it.remove();
            }
        }
    }

    public synchronized void clearAll() {
        entries.clear();
        pendingReceipt = null;
    }
}
