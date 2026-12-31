package com.yee94.yuri.nsh;

import android.content.Context;
import java.util.List;
import java.util.Map;

/** The runtime has no saved Hosts. Tandem owns mobile identity. */
public final class ConnectionStore {
    private ConnectionEditorRecords state = new ConnectionEditorRecords();

    public ConnectionStore(Context context) {}

    public synchronized ConnectionEditorConnection selected() { return state.selectedConnection(); }

    /**
     * Reconstitute only the exact original attachment authorization. Selection and
     * metadata edits do not grant a replacement credential this authority.
     */
    public synchronized ConnectionEditorConnection attachmentConnection(String connectionID, String transportID,
                                                                         String authorizationID, String version)
            throws RuntimeBridgeFailure {
        for (ConnectionEditorConnection connection : state.connections) {
            if (connection.id.equals(connectionID) && transportID.equals(connection.transportID)
                    && authorizationID.equals(connection.authorizationID) && version.equals(connection.editorVersion)) {
                return connection;
            }
        }
        throw new RuntimeBridgeFailure("attachment_original_authorization_unavailable");
    }

    public synchronized Map<String, Object> snapshot() { return state.snapshot(); }

    public synchronized List<ConnectionEditorRetirement> pendingAuthorizationRetirements() {
        return new java.util.ArrayList<>(state.pending);
    }

    public synchronized void remove(String id) throws ConnectionEditorFailure {
        ConnectionEditorRecords next = state.copy();
        if (!next.connections.removeIf(item -> item.id.equals(id))) return;
        if (id.equals(next.selected)) next.selected = null;
        state = state.commit(next, null, ignored -> {});
    }

    public synchronized void acknowledgeAuthorizationRetirement(String connectionID, String authorizationID) throws Exception {
        ConnectionEditorRetirement retired = new ConnectionEditorRetirement(connectionID, authorizationID);
        if (state.pending.contains(retired)) state = state.commit(state.copy(), retired, ignored -> {});
    }
}
