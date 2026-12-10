use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::os::{app_data_dir, random_uuid, write_atomic_private};
use crate::ssh::legacy_settings_paths;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RelayConfiguration {
    pub relay_url: String,
    pub server_id: String,
    pub host_enc_pub_jwk: HashMap<String, String>,
}

impl RelayConfiguration {
    pub fn canonical_address(value: &str) -> Result<String, String> {
        if value.contains('\\') || value.chars().any(|c| c.is_control()) {
            return Err("invalid_relay_url".to_owned());
        }
        let mut parsed = Url::parse(value).map_err(|_| "invalid_relay_url".to_owned())?;
        let scheme = parsed.scheme().to_ascii_lowercase();
        if scheme != "ws" && scheme != "wss" {
            return Err("invalid_relay_url".to_owned());
        }
        if parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err("invalid_relay_url".to_owned());
        }
        if (scheme == "wss" && parsed.port() == Some(443))
            || (scheme == "ws" && parsed.port() == Some(80))
        {
            let _ = parsed.set_port(None);
        }
        Ok(parsed.to_string().trim_end_matches('/').to_owned())
    }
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
    pub fn validate_security(&self) -> Result<(), String> {
        if self.ssh_host_id.is_some() && self.relay.is_some() {
            return Err("ssh_relay_forbidden".to_owned());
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
    #[serde(default)]
    legacy_hosts_imported: bool,
}

/// Maps an Electron `desktopHosts` entry to a Relay or direct connection.
/// Loopback URLs without a Relay descriptor are dead local forwards, not machines.
fn parse_legacy_host(entry: &Value) -> Option<SavedConnection> {
    let text = |key: &str| {
        entry
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let token = text("clientToken").unwrap_or_default().to_owned();
    let relay = entry
        .get("relay")
        .and_then(|raw| serde_json::from_value::<RelayConfiguration>(raw.clone()).ok())
        .and_then(|mut relay| {
            relay.relay_url = RelayConfiguration::canonical_address(&relay.relay_url).ok()?;
            Some(relay)
        });
    let url = match &relay {
        Some(_) if token.is_empty() => return None,
        Some(_) => "https://relay.invalid".to_owned(),
        None => {
            let parsed = Url::parse(text("apiUrl").or_else(|| text("url"))?).ok()?;
            let loopback = matches!(
                parsed.host_str()?,
                "localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0"
            );
            if loopback || !matches!(parsed.scheme(), "http" | "https") {
                return None;
            }
            parsed.origin().ascii_serialization()
        }
    };
    let label = text("label")
        .map(str::to_owned)
        .or_else(|| relay.as_ref().map(|r| r.server_id.clone()))
        .unwrap_or_else(|| url.clone());
    Some(SavedConnection {
        id: random_uuid(),
        label,
        url,
        token,
        last_used_at: 0.0,
        relay,
        ssh_host_id: None,
        editor_version: Some(random_uuid()),
        authorization_id: Some(random_uuid()),
        transport_id: None,
    })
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
        let data_dir = app_data_dir();
        let mut store = Self::load_from_path(data_dir.join("connections.json"));
        if let Err(error) = store.import_legacy_hosts(&legacy_settings_paths(&data_dir)) {
            eprintln!("[connections] legacy host import failed: {error}");
        }
        store
    }

    /// One-time additive import of Electron's non-SSH remote machines. SSH hosts
    /// belong to `SshManager`, and existing connections are never overwritten.
    pub fn import_legacy_hosts(&mut self, sources: &[PathBuf]) -> Result<(), String> {
        if self.state.legacy_hosts_imported {
            return Ok(());
        }
        let mut documents: Vec<(SystemTime, Value)> = sources
            .iter()
            .filter_map(|path| {
                let raw = std::fs::read_to_string(path).ok()?;
                let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok()?;
                Some((modified, serde_json::from_str(&raw).ok()?))
            })
            .collect();
        if documents.is_empty() {
            return Ok(());
        }
        documents.sort_by_key(|doc| std::cmp::Reverse(doc.0));
        let entries = |key: &'static str| {
            documents
                .iter()
                .filter_map(move |(_, doc)| doc.get(key).and_then(Value::as_array))
                .flatten()
        };
        let id_of = |entry: &Value| entry.get("id").and_then(Value::as_str).map(str::to_owned);

        let mut seen: HashSet<String> = entries("desktopSshInstances").filter_map(id_of).collect();
        for entry in entries("desktopHosts") {
            let Some(legacy_id) = id_of(entry) else {
                continue;
            };
            if seen.contains(&legacy_id) {
                continue;
            }
            let Some(mut connection) = parse_legacy_host(entry) else {
                continue;
            };
            seen.insert(legacy_id);
            let key = connection.transport_key();
            if self
                .state
                .connections
                .iter()
                .any(|c| c.transport_key() == key)
            {
                continue;
            }
            connection.transport_id = Some(
                self.state
                    .transport_ids
                    .entry(key)
                    .or_insert_with(random_uuid)
                    .clone(),
            );
            self.state.connections.push(connection);
        }
        self.state.legacy_hosts_imported = true;
        self.persist()
    }

    pub fn load_from_path(path: PathBuf) -> Self {
        let state = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StoreFile>(&raw).ok())
            .unwrap_or_default();
        let mut leases = HashMap::new();
        if let Some(selected_id) = state.selected.as_deref()
            && selected_id != LOCAL_CONNECTION_ID
            && state
                .connections
                .iter()
                .any(|c| c.id == selected_id && c.validate_security().is_ok())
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
        self.state.connections.iter().find(|c| c.id == id)
    }

    pub fn selected(&self) -> Option<&SavedConnection> {
        let id = self.state.selected.as_deref()?;
        self.state.connections.iter().find(|c| c.id == id)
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
        sorted.retain(|conn| self.is_registered(&conn.id));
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

    pub fn upsert_ssh(
        &mut self,
        ssh_host_id: &str,
        label: String,
        local_url: String,
        token: String,
        select: bool,
    ) -> Result<(SavedConnection, Value, bool), String> {
        let trimmed_id = ssh_host_id.trim();
        if trimmed_id.is_empty() {
            return Err("invalid_ssh_host".to_owned());
        }
        let conn_id = format!("ssh:{trimmed_id}");
        let now_ms = now_millis();

        let existing = self
            .state
            .connections
            .iter()
            .find(|c| c.id == conn_id)
            .cloned();

        let token_changed = existing
            .as_ref()
            .map(|e| e.token != token)
            .unwrap_or(true);
        let url_changed = existing
            .as_ref()
            .map(|e| e.url != local_url)
            .unwrap_or(true);

        if token_changed
            && let Some(old_auth) = existing.as_ref().and_then(|e| e.authorization_id.clone())
        {
            self.state
                .pending_retirements
                .push(AuthorizationRetirement {
                    ticket: random_uuid(),
                    connection_id: conn_id.clone(),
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

        let resolved_label = if label.trim().is_empty() {
            existing
                .as_ref()
                .map(|e| e.label.clone())
                .filter(|l| !l.trim().is_empty())
                .unwrap_or_else(|| trimmed_id.to_owned())
        } else {
            label.trim().to_owned()
        };

        let tid = self
            .state
            .transport_ids
            .entry(format!("ssh:{trimmed_id}"))
            .or_insert_with(random_uuid)
            .clone();

        let entry = SavedConnection {
            id: conn_id.clone(),
            label: resolved_label,
            url: local_url,
            token,
            last_used_at: now_ms,
            relay: None,
            ssh_host_id: Some(trimmed_id.to_owned()),
            editor_version: Some(random_uuid()),
            authorization_id: Some(auth_id),
            transport_id: Some(tid),
        };
        entry.validate_security()?;

        self.state.connections.retain(|c| c.id != conn_id);
        self.state.connections.push(entry.clone());

        if select {
            self.state.selected = Some(conn_id.clone());
        }

        let credentials_changed = url_changed || token_changed;
        let lease = if credentials_changed || !self.leases.contains_key(&conn_id) {
            self.rotate_lease_for(&conn_id)
        } else {
            self.ensure_lease_for(&conn_id)
        };
        self.persist()?;
        let scope = json!({
            "hostID": conn_id,
            "lease": lease,
        });
        Ok((entry, scope, credentials_changed))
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
        let old = self.state.connections.iter().find(|c| c.id == id).cloned();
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
    fn legacy_import_keeps_relay_and_direct_machines_once() {
        let (mut store, dir) = temp_store();
        std::fs::create_dir_all(&dir).unwrap();
        let settings = dir.join("settings.json");
        let relay = json!({
            "relayUrl": "wss://relay.example.com/ws",
            "serverId": "srv-1",
            "hostEncPubJwk": { "kty": "EC", "crv": "P-256", "x": "x", "y": "y" }
        });
        std::fs::write(
            &settings,
            json!({
                "desktopSshInstances": [{ "id": "ssh-1" }],
                "desktopHosts": [
                    { "id": "ssh-1", "label": "SSH", "url": "http://127.0.0.1:5000", "relay": relay },
                    { "id": "relay-1", "label": "Relay", "clientToken": "relay-token", "relay": relay },
                    { "id": "lan-1", "label": "LAN", "url": "http://192.0.2.10:3000/app", "clientToken": "lan-token" },
                    { "id": "dead-1", "label": "Forward", "url": "http://127.0.0.1:6000" }
                ]
            })
            .to_string(),
        )
        .unwrap();

        store
            .import_legacy_hosts(std::slice::from_ref(&settings))
            .unwrap();
        let labels = |store: &ConnectionStore| {
            store
                .state
                .connections
                .iter()
                .map(|c| c.label.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(labels(&store), ["Relay", "LAN"]);
        assert_eq!(store.state.connections[0].token, "relay-token");
        assert_eq!(store.state.connections[1].url, "http://192.0.2.10:3000");
        assert!(store.selected().is_none());

        let removed = store.state.connections[0].id.clone();
        store.state.connections.retain(|c| c.id != removed);
        store.persist().unwrap();
        let mut restarted = ConnectionStore::load_from_path(dir.join("connections.json"));
        restarted.import_legacy_hosts(&[settings]).unwrap();
        assert_eq!(labels(&restarted), ["LAN"]);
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
    fn ssh_connection_rejects_relay_and_formats_public_value() {
        let (mut store, dir) = temp_store();
        let (ssh_conn, ssh_scope, _) = store
            .upsert_ssh(
                "prod-box",
                "Prod SSH".to_owned(),
                "http://127.0.0.1:45123".to_owned(),
                "tok-ssh".to_owned(),
                false,
            )
            .expect("upsert ssh");

        assert_eq!(ssh_conn.id, "ssh:prod-box");
        let pub_val = ssh_conn.public_value();
        assert_eq!(pub_val["transport"], json!("ssh"));
        assert_eq!(pub_val["sshHostId"], json!("prod-box"));
        assert_eq!(pub_val["url"], json!("http://127.0.0.1:45123"));
        assert_eq!(
            store.verify_scope(Some(&ssh_scope), true).expect("verify ssh").id,
            "ssh:prod-box"
        );

        // Attempting to attach relay to an SSH connection via replace MUST fail with ssh_relay_forbidden.
        let err = store
            .replace(
                "ssh:prod-box",
                "https://relay.invalid".to_owned(),
                "tok".to_owned(),
                "Prod SSH".to_owned(),
                Some(dummy_relay()),
            )
            .unwrap_err();
        assert_eq!(err, "ssh_relay_forbidden");

        // Direct SavedConnection security check also rejects ssh_host_id + relay.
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

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn removing_non_selected_host_preserves_selected_and_tracks_active_relays() {
        let (mut store, dir) = temp_store();
        let r1 = RelayConfiguration {
            relay_url: "wss://relay1.example.com".to_owned(),
            server_id: "srv-1".to_owned(),
            host_enc_pub_jwk: HashMap::new(),
        };
        let r2 = RelayConfiguration {
            relay_url: "wss://relay2.example.com".to_owned(),
            server_id: "srv-2".to_owned(),
            host_enc_pub_jwk: HashMap::new(),
        };
        let c1 = store
            .save("https://relay.invalid".to_owned(), "t1".to_owned(), "R1".to_owned(), Some(r1))
            .expect("save R1");
        let c2 = store
            .save("https://relay.invalid".to_owned(), "t2".to_owned(), "R2".to_owned(), Some(r2))
            .expect("save R2");
        let (_, scope1) = store.activate(&c1.id).expect("activate R1");
        let scope2 = store.runtime_scope_for(&c2.id).expect("scope R2");

        let still_active = store.active_relay_keys(Some(&c1.id));
        assert!(still_active.contains("wss://relay2.example.com|srv-2"));
        assert!(!still_active.contains("wss://relay1.example.com|srv-1"));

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
