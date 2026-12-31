use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(test)]
use url::Url;

use crate::os::{app_data_dir, random_uuid, write_atomic_private};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayConfiguration {
    pub relay_url: String,
    pub server_id: String,
    pub host_enc_pub_jwk: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedConnection {
    pub id: String,
    pub label: String,
    pub url: String,
    pub token: String,
    pub last_used_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<RelayConfiguration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport_id: Option<String>,
}

impl SavedConnection {
    pub fn is_legacy_peer(&self) -> bool {
        self.id != LOCAL_CONNECTION_ID || self.ssh_host_id.is_some() || self.relay.is_some()
    }

    pub fn validate_security(&self) -> Result<(), String> {
        if self.ssh_host_id.is_some() && self.relay.is_some() {
            return Err("ssh_relay_forbidden".to_owned());
        }
        if self.relay.is_some() {
            return Err("private_relay_retired".to_owned());
        }
        Ok(())
    }

    pub fn public_value(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("id".into(), json!(self.id));
        obj.insert("label".into(), json!(self.label));
        obj.insert(
            "url".into(),
            json!(
                self.relay
                    .as_ref()
                    .map(|r| r.relay_url.as_str())
                    .unwrap_or(self.url.as_str())
            ),
        );
        obj.insert(
            "transport".into(),
            json!(if self.ssh_host_id.is_some() {
                "ssh"
            } else if self.relay.is_some() {
                "relay"
            } else {
                "direct"
            }),
        );
        if let Some(ssh_host_id) = &self.ssh_host_id {
            obj.insert("sshHostId".into(), json!(ssh_host_id));
        }
        obj.insert("lastUsedAt".into(), json!(self.last_used_at));
        if let Some(auth_id) = &self.authorization_id {
            obj.insert("authorizationID".into(), json!(auth_id));
        }
        if let Some(transport_id) = &self.transport_id {
            obj.insert("transportID".into(), json!(transport_id));
        }
        Value::Object(obj)
    }

    pub fn editor_value(&self) -> Value {
        let mut val = self.public_value();
        if let Some(obj) = val.as_object_mut() {
            obj.insert(
                "version".into(),
                json!(self.editor_version.as_deref().unwrap_or("legacy")),
            );
        }
        val
    }

    #[cfg(test)]
    fn transport_key(&self) -> String {
        if let Some(ssh_id) = &self.ssh_host_id {
            return format!("ssh:{ssh_id}");
        }
        match &self.relay {
            Some(r) => format!("relay:{}:{}", r.relay_url, r.server_id),
            None => format!("direct:{}", self.url.trim_end_matches('/')),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationRetirement {
    #[serde(default = "random_uuid")]
    pub ticket: String,
    pub connection_id: String,
    pub authorization_id: String,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreFile {
    #[serde(default)]
    connections: Vec<SavedConnection>,
    #[serde(default)]
    selected: Option<String>,
    #[serde(default)]
    pending_retirements: Vec<AuthorizationRetirement>,
    #[serde(default)]
    transport_ids: HashMap<String, String>,
}

pub struct ConnectionStore {
    path: PathBuf,
    state: StoreFile,
    leases: HashMap<String, String>,
    local_registered: bool,
}

pub const LOCAL_CONNECTION_ID: &str = "local";

fn now_millis() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

impl ConnectionStore {
    pub fn load() -> Self {
        Self::load_from_data_dir(&app_data_dir())
    }

    pub fn load_from_data_dir(data_dir: &std::path::Path) -> Self {
        Self::load_from_path(data_dir.join("connections.json"))
    }

    pub fn load_from_path(path: PathBuf) -> Self {
        let mut state = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StoreFile>(&raw).ok())
            .unwrap_or_default();
        // Keep legacy connection files intact when the local runtime next persists its lease.
        let path = if state.connections.iter().any(SavedConnection::is_legacy_peer) {
            let local = path.with_extension("local.json");
            if local.exists() {
                state = std::fs::read_to_string(&local).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
            }
            local
        } else { path };
        state.connections.retain(|c| !c.is_legacy_peer());
        if let Some(selected_id) = state.selected.as_deref()
            && !state.connections.iter().any(|c| c.id == selected_id)
        {
            state.selected = state
                .connections
                .iter()
                .find(|c| c.id == LOCAL_CONNECTION_ID)
                .map(|c| c.id.clone());
        }
        let mut leases = HashMap::new();
        if let Some(selected_id) = state.selected.as_deref()
            && selected_id != LOCAL_CONNECTION_ID
            && state
                .connections
                .iter()
                .any(|c| c.id == selected_id && c.ssh_host_id.is_none() && c.validate_security().is_ok())
        {
            leases.insert(selected_id.to_owned(), random_uuid());
        }
        Self {
            path,
            state,
            leases,
            local_registered: false,
        }
    }

    fn persist(&self) -> Result<(), String> {
        let bytes =
            serde_json::to_vec_pretty(&self.state).map_err(|e| format!("serialize_failed: {e}"))?;
        write_atomic_private(&self.path, &bytes)
    }

    fn ensure_lease_for(&mut self, id: &str) -> String {
        self.leases
            .entry(id.to_owned())
            .or_insert_with(random_uuid)
            .clone()
    }

    pub fn rotate_lease_for(&mut self, id: &str) -> String {
        let next = random_uuid();
        self.leases.insert(id.to_owned(), next.clone());
        next
    }

    pub fn revoke_lease_for(&mut self, id: &str) {
        self.leases.remove(id);
    }

    pub fn get(&self, id: &str) -> Option<&SavedConnection> {
        self.state.connections.iter().find(|c| c.id == id && c.ssh_host_id.is_none())
    }

    pub fn selected(&self) -> Option<&SavedConnection> {
        let id = self.state.selected.as_deref()?;
        self.state.connections.iter().find(|c| c.id == id && c.ssh_host_id.is_none())
    }

    pub fn active_relay_keys(&self, exclude_host_id: Option<&str>) -> HashSet<String> {
        self.state
            .connections
            .iter()
            .filter(|c| exclude_host_id != Some(c.id.as_str()))
            .filter(|c| self.leases.contains_key(&c.id))
            .filter(|c| c.ssh_host_id.is_none())
            .filter_map(|c| c.relay.as_ref())
            .map(|r| format!("{}|{}", r.relay_url, r.server_id))
            .collect()
    }

    pub fn runtime_scope_for(&self, id: &str) -> Option<Value> {
        if !self.is_registered(id) {
            return None;
        }
        let conn = self.get(id)?;
        conn.validate_security().ok()?;
        let lease = self.leases.get(id)?;
        Some(json!({
            "hostID": conn.id,
            "lease": lease,
        }))
    }

    pub fn runtime_scope(&self) -> Option<Value> {
        let selected = self.selected()?;
        self.runtime_scope_for(&selected.id)
    }

    pub fn verify_scope(
        &self,
        expected: Option<&Value>,
        required: bool,
    ) -> Result<SavedConnection, String> {
        if let Some(exp) = expected.filter(|v| !v.is_null()) {
            let host_id = exp.get("hostID").and_then(Value::as_str).unwrap_or("");
            let lease = exp.get("lease").and_then(Value::as_str).unwrap_or("");
            if host_id.is_empty() || lease.is_empty() {
                return Err("host_scope_stale".to_owned());
            }
            let Some(conn) = self.get(host_id) else {
                return Err("host_scope_stale".to_owned());
            };
            conn.validate_security()?;
            if !self.is_registered(host_id)
                || self.leases.get(host_id).map(String::as_str) != Some(lease)
            {
                return Err("host_scope_stale".to_owned());
            }
            return Ok(conn.clone());
        }
        if required {
            return Err("host_scope_required".to_owned());
        }
        let selected = self
            .selected()
            .filter(|conn| self.is_registered(&conn.id))
            .cloned()
            .ok_or_else(|| "host_unavailable".to_owned())?;
        selected.validate_security()?;
        Ok(selected)
    }

    pub fn snapshot(&self) -> Value {
        let mut sorted = self.state.connections.clone();
        sorted.retain(|conn| conn.ssh_host_id.is_none() && self.is_registered(&conn.id));
        sorted.sort_by(|a, b| {
            b.last_used_at
                .partial_cmp(&a.last_used_at)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let mut leases_map = serde_json::Map::new();
        for conn in &sorted {
            if let Some(scope) = self.runtime_scope_for(&conn.id) {
                leases_map.insert(conn.id.clone(), scope);
            }
        }
        json!({
            "connections": sorted.iter().map(SavedConnection::public_value).collect::<Vec<_>>(),
            "selected": self.state.selected.as_deref().filter(|id| self.is_registered(id)),
            "runtimeScope": self.runtime_scope(),
            "leases": leases_map,
            "authorizationCleanup": {
                "pending": self.state.pending_retirements.len(),
                "failed": 0,
            }
        })
    }

    // The saved Local record retains its identity across launches. Only the
    // current process's managed server can register it for requests.
    fn is_registered(&self, id: &str) -> bool {
        id != LOCAL_CONNECTION_ID || self.local_registered
    }

    pub fn editor(&self, id: &str) -> Result<Value, String> {
        self.state
            .connections
            .iter()
            .find(|c| c.id == id)
            .map(SavedConnection::editor_value)
            .ok_or_else(|| "connection_not_found".to_owned())
    }

    #[cfg(test)]
    pub fn save(
        &mut self,
        url: String,
        token: String,
        label: String,
        relay: Option<RelayConfiguration>,
    ) -> Result<SavedConnection, String> {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);

        let fallback_label = relay
            .as_ref()
            .map(|r| r.server_id.clone())
            .or_else(|| {
                Url::parse(&url)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_owned))
            })
            .unwrap_or_else(|| "Yuri".to_owned());

        let mut candidate = SavedConnection {
            id: random_uuid(),
            label: if label.trim().is_empty() {
                fallback_label
            } else {
                label.trim().to_owned()
            },
            url,
            token,
            last_used_at: now_ms,
            relay,
            ssh_host_id: None,
            editor_version: Some(random_uuid()),
            authorization_id: Some(random_uuid()),
            transport_id: None,
        };
        candidate.validate_security()?;
        let tkey = candidate.transport_key();
        let tid = self
            .state
            .transport_ids
            .entry(tkey.clone())
            .or_insert_with(random_uuid)
            .clone();
        candidate.transport_id = Some(tid);

        if let Some(existing) = self
            .state
            .connections
            .iter()
            .find(|c| c.transport_key() == tkey)
            .cloned()
        {
            candidate.id = existing.id.clone();
            if let Some(old_auth) = existing.authorization_id {
                self.state
                    .pending_retirements
                    .push(AuthorizationRetirement {
                        ticket: random_uuid(),
                        connection_id: existing.id,
                        authorization_id: old_auth,
                    });
            }
            self.state.connections.retain(|c| c.id != candidate.id);
        }

        self.state.selected = Some(candidate.id.clone());
        self.state.connections.push(candidate.clone());
        self.rotate_lease_for(&candidate.id);
        self.persist()?;
        Ok(candidate)
    }

    pub fn upsert_local(
        &mut self,
        url: String,
        token: String,
        force_select: bool,
    ) -> Result<bool, String> {
        let now_ms = now_millis();

        let existing = self
            .state
            .connections
            .iter()
            .find(|c| c.id == LOCAL_CONNECTION_ID)
            .cloned();

        let should_select = force_select
            || self.state.selected.is_none()
            || self.state.selected.as_deref() == Some(LOCAL_CONNECTION_ID);

        let token_changed = existing
            .as_ref()
            .map(|e| e.token != token)
            .unwrap_or(true);
        let url_changed = existing
            .as_ref()
            .map(|e| e.url != url)
            .unwrap_or(true);

        if token_changed
            && let Some(old_auth) = existing.as_ref().and_then(|e| e.authorization_id.clone())
        {
            self.state
                .pending_retirements
                .push(AuthorizationRetirement {
                    ticket: random_uuid(),
                    connection_id: LOCAL_CONNECTION_ID.to_owned(),
                    authorization_id: old_auth,
                });
        }

        let auth_id = if token_changed {
            random_uuid()
        } else {
            existing
                .as_ref()
                .and_then(|e| e.authorization_id.clone())
                .unwrap_or_else(random_uuid)
        };

        let label = existing
            .as_ref()
            .map(|e| e.label.clone())
            .filter(|l| !l.trim().is_empty())
            .unwrap_or_else(|| "This Computer".to_owned());

        let tid = self
            .state
            .transport_ids
            .entry("local:desktop".to_owned())
            .or_insert_with(random_uuid)
            .clone();

        let entry = SavedConnection {
            id: LOCAL_CONNECTION_ID.to_owned(),
            label,
            url,
            token,
            last_used_at: if should_select {
                now_ms
            } else {
                existing.as_ref().map(|e| e.last_used_at).unwrap_or(now_ms)
            },
            relay: None,
            ssh_host_id: None,
            editor_version: Some(random_uuid()),
            authorization_id: Some(auth_id),
            transport_id: Some(tid),
        };
        entry.validate_security()?;

        self.state
            .connections
            .retain(|c| c.id != LOCAL_CONNECTION_ID);
        self.state.connections.push(entry);

        if should_select {
            self.state.selected = Some(LOCAL_CONNECTION_ID.to_owned());
        }

        let credentials_changed = url_changed || token_changed;
        if credentials_changed {
            self.rotate_lease_for(LOCAL_CONNECTION_ID);
        } else {
            self.ensure_lease_for(LOCAL_CONNECTION_ID);
        }
        self.persist()?;
        self.local_registered = true;
        Ok(credentials_changed)
    }

    pub fn rename(&mut self, id: &str, label: &str) -> Result<(), String> {
        let trimmed = label.trim();
        if trimmed.is_empty() {
            return Err("invalid_label".to_owned());
        }
        let item = self
            .state
            .connections
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or_else(|| "connection_not_found".to_owned())?;
        item.label = trimmed.to_owned();
        item.editor_version = Some(random_uuid());
        self.persist()
    }

    #[cfg(test)]
    pub fn replace(
        &mut self,
        id: &str,
        url: String,
        token: String,
        label: String,
        relay: Option<RelayConfiguration>,
    ) -> Result<(), String> {
        let old = self
            .state
            .connections
            .iter()
            .find(|c| c.id == id)
            .cloned()
            .ok_or_else(|| "connection_not_found".to_owned())?;

        if old.ssh_host_id.is_some() && relay.is_some() {
            return Err("ssh_relay_forbidden".to_owned());
        }

        let mut next = SavedConnection {
            id: old.id.clone(),
            label: if label.trim().is_empty() {
                old.label
            } else {
                label.trim().to_owned()
            },
            url,
            token,
            last_used_at: old.last_used_at,
            relay,
            ssh_host_id: old.ssh_host_id,
            editor_version: Some(random_uuid()),
            authorization_id: Some(random_uuid()),
            transport_id: None,
        };
        next.validate_security()?;

        if let Some(old_auth) = old.authorization_id {
            self.state
                .pending_retirements
                .push(AuthorizationRetirement {
                    ticket: random_uuid(),
                    connection_id: old.id.clone(),
                    authorization_id: old_auth,
                });
        }

        let tkey = next.transport_key();
        let tid = self
            .state
            .transport_ids
            .entry(tkey)
            .or_insert_with(random_uuid)
            .clone();
        next.transport_id = Some(tid);

        self.state.connections.retain(|c| c.id != id);
        self.state.connections.push(next);
        self.rotate_lease_for(id);
        self.persist()
    }

    pub fn activate(&mut self, id: &str) -> Result<(SavedConnection, Value), String> {
        if !self.is_registered(id) {
            return Err("host_unavailable".to_owned());
        }
        let now_ms = now_millis();
        let item = self
            .state
            .connections
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or_else(|| "connection_not_found".to_owned())?;
        item.validate_security()?;
        item.last_used_at = now_ms;
        let conn = item.clone();
        let lease = self.ensure_lease_for(id);
        self.persist()?;
        let scope = json!({
            "hostID": conn.id,
            "lease": lease,
        });
        Ok((conn, scope))
    }

    pub fn select(&mut self, id: &str) -> Result<bool, String> {
        if !self.is_registered(id) {
            return Err("host_unavailable".to_owned());
        }
        let now_ms = now_millis();
        let item = self
            .state
            .connections
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or_else(|| "connection_not_found".to_owned())?;
        item.validate_security()?;
        item.last_used_at = now_ms;
        let changed = self.state.selected.as_deref() != Some(id);
        self.state.selected = Some(id.to_owned());
        self.ensure_lease_for(id);
        self.persist()?;
        Ok(changed)
    }

    pub fn disconnect(&mut self, id: Option<&str>) -> Result<Option<String>, String> {
        let target_id = id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| self.state.selected.clone());
        if let Some(ref tid) = target_id {
            self.revoke_lease_for(tid);
            if self.state.selected.as_deref() == Some(tid.as_str()) {
                self.state.selected = None;
            }
            self.persist()?;
        }
        Ok(target_id)
    }

    pub fn remove(&mut self, id: &str) -> Result<bool, String> {
        let old = self.state.connections.iter().find(|c| c.id == id && c.ssh_host_id.is_none()).cloned();
        if let Some(removed) = old
            && let Some(old_auth) = removed.authorization_id
        {
            self.state
                .pending_retirements
                .push(AuthorizationRetirement {
                    ticket: random_uuid(),
                    connection_id: removed.id,
                    authorization_id: old_auth,
                });
        }
        self.state.connections.retain(|c| c.id != id);
        self.revoke_lease_for(id);
        let was_selected = self.state.selected.as_deref() == Some(id);
        if was_selected {
            self.state.selected = None;
        }
        self.persist()?;
        Ok(was_selected)
    }

    pub fn pending_retirements(&self) -> &[AuthorizationRetirement] {
        &self.state.pending_retirements
    }

    pub fn claim_retirement(&self, ticket: &str) -> Option<(String, String)> {
        self.state
            .pending_retirements
            .iter()
            .find(|r| r.ticket == ticket)
            .map(|r| (r.connection_id.clone(), r.authorization_id.clone()))
    }

    pub fn ack_retirement_ticket(&mut self, ticket: &str) -> Result<(), String> {
        let before = self.state.pending_retirements.len();
        self.state.pending_retirements.retain(|r| r.ticket != ticket);
        if self.state.pending_retirements.len() != before {
            self.persist()?;
        }
        Ok(())
    }

    pub fn edit(&mut self, id: &str, label: Option<&str>, url: Option<&str>) -> Result<(), String> {
        let mut url_changed = false;
        let item = self
            .state
            .connections
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or_else(|| "connection_not_found".to_owned())?;
        if let Some(l) = label {
            let trimmed = l.trim();
            if !trimmed.is_empty() {
                item.label = trimmed.to_owned();
            }
        }
        if let Some(u) = url {
            let trimmed = u.trim();
            if !trimmed.is_empty() && item.url != trimmed {
                item.url = trimmed.to_owned();
                url_changed = true;
            }
        }
        item.editor_version = Some(random_uuid());
        if url_changed {
            self.rotate_lease_for(id);
        }
        self.persist()
    }
}

#[derive(Clone)]
pub struct DraftFileStore {
    dir: PathBuf,
}

impl DraftFileStore {
    pub fn new() -> Self {
        Self {
            dir: app_data_dir().join("drafts"),
        }
    }

    fn key_path(&self, key: &str) -> PathBuf {
        use ring::digest::{SHA256, digest};
        let hash = digest(&SHA256, key.as_bytes());
        let hex: String = hash.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        self.dir.join(format!("{hex}.json"))
    }

    pub fn read(&self, key: &str) -> Option<String> {
        std::fs::read_to_string(self.key_path(key)).ok()
    }

    pub fn write(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        let path = self.key_path(key);
        match value {
            Some(content) => write_atomic_private(&path, content.as_bytes()),
            None => {
                if path.exists() {
                    let _ = std::fs::remove_file(&path);
                }
                Ok(())
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedAttachment {
    pub path: PathBuf,
    pub mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temp_dir: Option<PathBuf>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedStagedAttachments {
    version: u32,
    entries: HashMap<String, StagedAttachment>,
}

pub fn staged_attachments_dir() -> PathBuf {
    app_data_dir().join("staged-attachments")
}

/// Persists `local-attachment:<uuid>` mappings across desktop restarts so draft attachments remain uploadable.
pub struct StagedAttachmentStore {
    index_path: PathBuf,
    entries: HashMap<String, StagedAttachment>,
}

impl StagedAttachmentStore {
    pub fn load() -> Self {
        Self::load_from_dir(staged_attachments_dir())
    }

    pub fn load_from_dir(dir: PathBuf) -> Self {
        let index_path = dir.join("index.json");
        let mut entries = HashMap::new();
        let mut pruned = false;
        if let Ok(raw) = std::fs::read_to_string(&index_path)
            && let Ok(parsed) = serde_json::from_str::<PersistedStagedAttachments>(&raw)
            && parsed.version == 1
        {
            for (uri, entry) in parsed.entries {
                if entry.path.is_file() {
                    entries.insert(uri, entry);
                } else {
                    pruned = true;
                    if let Some(ref temp_dir) = entry.temp_dir {
                        let _ = std::fs::remove_dir_all(temp_dir);
                    }
                }
            }
        }
        let store = Self {
            index_path,
            entries,
        };
        if pruned {
            let _ = store.persist();
        }
        store
    }

    fn persist(&self) -> Result<(), String> {
        let payload = PersistedStagedAttachments {
            version: 1,
            entries: self.entries.clone(),
        };
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| format!("staged_attachments_serialize: {e}"))?;
        write_atomic_private(&self.index_path, &bytes)
    }

    pub fn insert(&mut self, uri: String, entry: StagedAttachment) {
        self.entries.insert(uri, entry);
        let _ = self.persist();
    }

    pub fn get(&self, uri: &str) -> Option<&StagedAttachment> {
        self.entries.get(uri)
    }

    pub fn remove(&mut self, uri: &str) -> Option<StagedAttachment> {
        let removed = self.entries.remove(uri);
        if removed.is_some() {
            let _ = self.persist();
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (ConnectionStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("yuri-nsh-store-test-{}", random_uuid()));
        let path = dir.join("connections.json");
        (ConnectionStore::load_from_path(path), dir)
    }

    fn dummy_relay() -> RelayConfiguration {
        RelayConfiguration {
            relay_url: "wss://relay.example.com".to_owned(),
            server_id: "srv-1".to_owned(),
            host_enc_pub_jwk: HashMap::new(),
        }
    }

    #[test]
    fn load_from_data_dir_ignores_adjacent_legacy_settings_and_reads_only_saved_connections() {
        let dir = std::env::temp_dir().join(format!("yuri-nsh-store-clean-{}", random_uuid()));
        std::fs::create_dir_all(dir.join("yuri")).unwrap();
        let legacy_payload = json!({
            "desktopSshInstances": [{ "id": "ssh-old-1" }],
            "desktopHosts": [
                {
                    "id": "relay-old-1",
                    "label": "Old Relay",
                    "clientToken": "old-relay-token",
                    "relay": {
                        "relayUrl": "wss://relay.example.com/ws",
                        "serverId": "srv-old",
                        "hostEncPubJwk": { "kty": "EC", "crv": "P-256", "x": "x", "y": "y" }
                    }
                },
                {
                    "id": "lan-old-1",
                    "label": "Old LAN",
                    "url": "http://192.0.2.10:3000/app",
                    "clientToken": "old-lan-token"
                }
            ]
        })
        .to_string();
        let root_settings = dir.join("settings.json");
        let nested_settings = dir.join("yuri").join("settings.json");
        std::fs::write(&root_settings, &legacy_payload).unwrap();
        std::fs::write(&nested_settings, &legacy_payload).unwrap();

        let mut store = ConnectionStore::load_from_data_dir(&dir);
        assert!(store.state.connections.is_empty());
        assert!(store.selected().is_none());
        assert!(!dir.join("connections.json").exists());
        // Legacy settings files must remain completely untouched on disk.
        assert_eq!(std::fs::read_to_string(&root_settings).unwrap(), legacy_payload);
        assert_eq!(std::fs::read_to_string(&nested_settings).unwrap(), legacy_payload);

        // Explicit local NSH connection persists and reloads without importing adjacent legacy settings.
        store
            .upsert_local(
                "http://127.0.0.1:3456".to_owned(),
                "explicit-token".to_owned(),
                true,
            )
            .expect("upsert local host");
        let reloaded = ConnectionStore::load_from_data_dir(&dir);
        assert_eq!(reloaded.state.connections.len(), 1);
        assert_eq!(reloaded.state.connections[0].id, LOCAL_CONNECTION_ID);
        assert_eq!(reloaded.state.connections[0].label, "This Computer");

        // Existing connections.json containing historical legacyHostsImported key remains readable.
        let mut raw_val: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("connections.json")).unwrap())
                .unwrap();
        raw_val["legacyHostsImported"] = json!(true);
        std::fs::write(
            dir.join("connections.json"),
            serde_json::to_vec_pretty(&raw_val).unwrap(),
        )
        .unwrap();
        let compat = ConnectionStore::load_from_data_dir(&dir);
        assert_eq!(compat.state.connections.len(), 1);
        assert_eq!(compat.state.connections[0].id, LOCAL_CONNECTION_ID);

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn load_from_path_ignores_legacy_paired_relay_and_direct_connections_preserving_only_local() {
        let dir = std::env::temp_dir().join(format!("yuri-nsh-store-legacy-peer-{}", random_uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("connections.json");
        let persisted = json!({
            "selected": "paired-relay",
            "connections": [
                {
                    "id": "local",
                    "label": "This Computer",
                    "url": "http://127.0.0.1:3456",
                    "token": "local-tok",
                    "lastUsedAt": 100.0
                },
                {
                    "id": "ssh:prod",
                    "label": "Prod",
                    "url": "http://127.0.0.1:45123",
                    "token": "ssh-tok",
                    "lastUsedAt": 200.0,
                    "sshHostId": "prod"
                },
                {
                    "id": "paired-relay",
                    "label": "Legacy Relay",
                    "url": "https://relay.invalid",
                    "token": "relay-tok",
                    "lastUsedAt": 300.0,
                    "relay": {
                        "relayUrl": "wss://relay.example.com",
                        "serverId": "srv-1",
                        "hostEncPubJwk": {}
                    }
                },
                {
                    "id": "paired-direct",
                    "label": "Legacy Direct",
                    "url": "https://peer.example.invalid",
                    "token": "direct-tok",
                    "lastUsedAt": 250.0
                }
            ]
        });
        std::fs::write(&path, serde_json::to_vec_pretty(&persisted).unwrap()).unwrap();

        let store = ConnectionStore::load_from_path(path);
        assert!(store.get("paired-relay").is_none());
        assert!(store.get("paired-direct").is_none());
        assert!(store.get(LOCAL_CONNECTION_ID).is_some());
        assert!(store.get("ssh:prod").is_none());
        assert_eq!(store.state.selected.as_deref(), Some(LOCAL_CONNECTION_ID));
        assert!(store.runtime_scope_for("paired-relay").is_none());
        assert!(store.runtime_scope_for("paired-direct").is_none());

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn saved_local_connection_waits_for_managed_server_registration() {
        let (mut store, dir) = temp_store();
        let url = "http://127.0.0.1:3456";
        store
            .upsert_local(url.to_owned(), "test-token".to_owned(), true)
            .unwrap();
        let identity = store
            .get(LOCAL_CONNECTION_ID)
            .unwrap()
            .authorization_id
            .clone();
        let mut restarted = ConnectionStore::load_from_path(dir.join("connections.json"));

        assert_eq!(restarted.snapshot()["connections"], json!([]));
        assert!(restarted.snapshot()["selected"].is_null());
        assert!(restarted.activate(LOCAL_CONNECTION_ID).is_err());
        assert!(restarted.select(LOCAL_CONNECTION_ID).is_err());
        assert!(restarted.verify_scope(None, false).is_err());

        restarted
            .upsert_local(url.to_owned(), "test-token".to_owned(), false)
            .unwrap();
        assert_eq!(restarted.snapshot()["selected"], LOCAL_CONNECTION_ID);
        assert_eq!(
            restarted.verify_scope(None, false).unwrap().authorization_id,
            identity,
        );
        assert!(restarted.runtime_scope().is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn multi_active_leases_verify_concurrently_without_interfering() {
        let (mut store, dir) = temp_store();
        let conn_a = store
            .save(
                "http://127.0.0.1:3456".to_owned(),
                "tok-a".to_owned(),
                "Host A".to_owned(),
                None,
            )
            .expect("save A");
        let conn_b = store
            .save(
                "http://127.0.0.1:3457".to_owned(),
                "tok-b".to_owned(),
                "Host B".to_owned(),
                None,
            )
            .expect("save B");

        // Selected is now B, activate A without changing selected.
        assert_eq!(store.selected().map(|c| c.id.as_str()), Some(conn_b.id.as_str()));
        let (_, scope_a) = store.activate(&conn_a.id).expect("activate A");
        let scope_b = store.runtime_scope_for(&conn_b.id).expect("scope B");
        assert_eq!(store.selected().map(|c| c.id.as_str()), Some(conn_b.id.as_str()));

        // Re-activating A returns the same lease (no unnecessary rotation).
        let (_, scope_a_again) = store.activate(&conn_a.id).expect("re-activate A");
        assert_eq!(scope_a, scope_a_again);

        // Both A (non-selected) and B (selected) verify concurrently.
        let verified_a = store.verify_scope(Some(&scope_a), true).expect("verify A");
        let verified_b = store.verify_scope(Some(&scope_b), true).expect("verify B");
        assert_eq!(verified_a.id, conn_a.id);
        assert_eq!(verified_b.id, conn_b.id);

        // Snapshot exposes both leases and matches selected runtimeScope.
        let snap = store.snapshot();
        assert_eq!(snap.get("runtimeScope"), Some(&scope_b));
        assert_eq!(snap["leases"][&conn_a.id], scope_a);
        assert_eq!(snap["leases"][&conn_b.id], scope_b);

        // Read-only fallback without expectedHost resolves selected (B); required rejects.
        assert_eq!(
            store.verify_scope(None, false).expect("fallback selected").id,
            conn_b.id
        );
        assert_eq!(
            store.verify_scope(None, true).unwrap_err(),
            "host_scope_required"
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn single_connection_invalidation_and_disconnect_preserve_other_leases() {
        let (mut store, dir) = temp_store();
        let conn_a = store
            .save(
                "http://127.0.0.1:3456".to_owned(),
                "tok-a".to_owned(),
                "Host A".to_owned(),
                None,
            )
            .expect("save A");
        let conn_b = store
            .save(
                "http://127.0.0.1:3457".to_owned(),
                "tok-b".to_owned(),
                "Host B".to_owned(),
                None,
            )
            .expect("save B");
        let (_, scope_a) = store.activate(&conn_a.id).expect("activate A");
        let scope_b = store.runtime_scope_for(&conn_b.id).expect("scope B");

        // Rotating/replacing B invalidates B's lease, NOT A's lease.
        store
            .replace(
                &conn_b.id,
                "http://127.0.0.1:3458".to_owned(),
                "tok-b2".to_owned(),
                "Host B".to_owned(),
                None,
            )
            .expect("replace B");
        assert_eq!(
            store.verify_scope(Some(&scope_b), true).unwrap_err(),
            "host_scope_stale"
        );
        assert_eq!(
            store.verify_scope(Some(&scope_a), true).expect("A still valid").id,
            conn_a.id
        );

        // Selecting A does not invalidate B's new lease.
        let scope_b_new = store.runtime_scope_for(&conn_b.id).expect("new scope B");
        store.select(&conn_a.id).expect("select A");
        assert_eq!(
            store.verify_scope(Some(&scope_b_new), true).expect("B still valid after select A").id,
            conn_b.id
        );

        // Disconnecting B only revokes B, leaving A active and selected.
        let disconnected = store.disconnect(Some(&conn_b.id)).expect("disconnect B");
        assert_eq!(disconnected.as_deref(), Some(conn_b.id.as_str()));
        assert_eq!(
            store.verify_scope(Some(&scope_b_new), true).unwrap_err(),
            "host_scope_stale"
        );
        assert_eq!(
            store.verify_scope(Some(&scope_a), true).expect("A still valid").id,
            conn_a.id
        );
        assert_eq!(store.selected().map(|c| c.id.as_str()), Some(conn_a.id.as_str()));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn historical_ssh_records_cannot_be_selected_or_listed() {
        let (mut store, dir) = temp_store();
        let invalid = SavedConnection {
            id: "ssh:bad".to_owned(),
            label: "Bad".to_owned(),
            url: "http://127.0.0.1:1234".to_owned(),
            token: String::new(),
            last_used_at: 0.0,
            relay: Some(dummy_relay()),
            ssh_host_id: Some("bad".to_owned()),
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        assert_eq!(invalid.validate_security().unwrap_err(), "ssh_relay_forbidden");
        store.state.connections.push(SavedConnection { relay: None, ..invalid });
        store.state.selected = Some("ssh:bad".into());
        assert!(store.get("ssh:bad").is_none());
        assert!(store.selected().is_none());
        assert_eq!(store.snapshot()["connections"],json!([]));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn retired_relay_cannot_be_saved_or_disguise_itself_as_local() {
        let (mut store, dir) = temp_store();
        assert!(matches!(store.save(String::new(), String::new(), String::new(), Some(dummy_relay())),
            Err(reason) if reason == "private_relay_retired"));
        assert!(store.state.connections.is_empty());
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("connections.json");
        let raw = json!({"selected": LOCAL_CONNECTION_ID, "connections": [{
            "id": LOCAL_CONNECTION_ID, "label": "legacy", "url": "http://127.0.0.1:1234",
            "token": "", "lastUsedAt": 0, "relay": dummy_relay()
        }]}).to_string();
        std::fs::write(&path, &raw).unwrap();
        let loaded = ConnectionStore::load_from_path(path.clone());
        assert!(loaded.state.connections.is_empty());
        assert_eq!(std::fs::read_to_string(path).unwrap(), raw);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn removing_non_selected_host_preserves_selected() {
        let (mut store, dir) = temp_store();
        let c1 = store.save("https://one.example".into(), "t1".into(), "First".into(), None).unwrap();
        let c2 = store.save("https://two.example".into(), "t2".into(), "Second".into(), None).unwrap();
        let (_, scope1) = store.activate(&c1.id).expect("activate R1");
        let scope2 = store.runtime_scope_for(&c2.id).expect("scope R2");

        // Removing c1 does not affect c2's selection or lease.
        let was_selected = store.remove(&c1.id).expect("remove c1");
        assert!(!was_selected);
        assert_eq!(store.verify_scope(Some(&scope1), true).unwrap_err(), "host_scope_stale");
        assert_eq!(store.verify_scope(Some(&scope2), true).expect("c2 still valid").id, c2.id);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn staged_attachments_survive_restart_and_prune_missing_files() {
        let dir = std::env::temp_dir().join(format!("yuri-nsh-staged-test-{}", random_uuid()));
        let pasted_dir = dir.join("pasted-1");
        std::fs::create_dir_all(&pasted_dir).expect("mkdir pasted");
        let existing_file = pasted_dir.join("screenshot.png");
        std::fs::write(&existing_file, b"png-bytes").expect("write png");

        let missing_file = dir.join("missing.txt");
        {
            let mut store = StagedAttachmentStore::load_from_dir(dir.clone());
            store.insert(
                "local-attachment:11111111-1111-1111-1111-111111111111".to_owned(),
                StagedAttachment {
                    path: existing_file.clone(),
                    mime: "image/png".to_owned(),
                    temp_dir: Some(pasted_dir.clone()),
                },
            );
            store.insert(
                "local-attachment:22222222-2222-2222-2222-222222222222".to_owned(),
                StagedAttachment {
                    path: missing_file,
                    mime: "text/plain".to_owned(),
                    temp_dir: None,
                },
            );
        }

        let mut reloaded = StagedAttachmentStore::load_from_dir(dir.clone());
        let restored = reloaded
            .get("local-attachment:11111111-1111-1111-1111-111111111111")
            .expect("existing attachment survives restart");
        assert_eq!(restored.path, existing_file);
        assert_eq!(restored.mime, "image/png");
        assert!(
            reloaded
                .get("local-attachment:22222222-2222-2222-2222-222222222222")
                .is_none(),
            "missing file should be pruned on reload"
        );

        let removed = reloaded.remove("local-attachment:11111111-1111-1111-1111-111111111111");
        assert!(removed.is_some());
        let reloaded_after_remove = StagedAttachmentStore::load_from_dir(dir.clone());
        assert!(
            reloaded_after_remove
                .get("local-attachment:11111111-1111-1111-1111-111111111111")
                .is_none()
        );

        let _ = std::fs::remove_dir_all(dir);
    }
}
