use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

use crate::os::{app_data_dir, random_uuid, write_atomic_private};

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
    pub editor_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport_id: Option<String>,
}

impl SavedConnection {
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
            json!(if self.relay.is_some() {
                "relay"
            } else {
                "direct"
            }),
        );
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
    lease: String,
}

pub const LOCAL_CONNECTION_ID: &str = "local";

impl ConnectionStore {
    pub fn load() -> Self {
        let path = app_data_dir().join("connections.json");
        let state = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<StoreFile>(&raw).ok())
            .unwrap_or_default();
        Self {
            path,
            state,
            lease: random_uuid(),
        }
    }

    fn persist(&self) -> Result<(), String> {
        let bytes =
            serde_json::to_vec_pretty(&self.state).map_err(|e| format!("serialize_failed: {e}"))?;
        write_atomic_private(&self.path, &bytes)
    }

    pub fn rotate_lease(&mut self) {
        self.lease = random_uuid();
    }

    pub fn selected(&self) -> Option<&SavedConnection> {
        let id = self.state.selected.as_deref()?;
        self.state.connections.iter().find(|c| c.id == id)
    }

    pub fn runtime_scope(&self) -> Option<Value> {
        let selected = self.selected()?;
        Some(json!({
            "hostID": selected.id,
            "lease": self.lease,
        }))
    }

    pub fn verify_scope(&self, expected: Option<&Value>, required: bool) -> Result<SavedConnection, String> {
        let selected = self.selected().cloned().ok_or_else(|| "host_unavailable".to_owned())?;
        if let Some(exp) = expected {
            let host_id = exp.get("hostID").and_then(Value::as_str).unwrap_or("");
            let lease = exp.get("lease").and_then(Value::as_str).unwrap_or("");
            if host_id != selected.id || lease != self.lease {
                return Err("host_scope_stale".to_owned());
            }
        } else if required {
            return Err("host_scope_required".to_owned());
        }
        Ok(selected)
    }

    pub fn snapshot(&self) -> Value {
        let mut sorted = self.state.connections.clone();
        sorted.sort_by(|a, b| {
            b.last_used_at
                .partial_cmp(&a.last_used_at)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        json!({
            "connections": sorted.iter().map(SavedConnection::public_value).collect::<Vec<_>>(),
            "selected": self.state.selected,
            "runtimeScope": self.runtime_scope(),
            "authorizationCleanup": {
                "pending": self.state.pending_retirements.len(),
                "failed": 0,
            }
        })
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
            editor_version: Some(random_uuid()),
            authorization_id: Some(random_uuid()),
            transport_id: None,
        };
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
        self.rotate_lease();
        self.persist()?;
        Ok(candidate)
    }

    pub fn upsert_local(
        &mut self,
        url: String,
        token: String,
        force_select: bool,
    ) -> Result<bool, String> {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);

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
        let selection_changed =
            should_select && self.state.selected.as_deref() != Some(LOCAL_CONNECTION_ID);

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
            editor_version: Some(random_uuid()),
            authorization_id: Some(auth_id),
            transport_id: Some(tid),
        };

        self.state
            .connections
            .retain(|c| c.id != LOCAL_CONNECTION_ID);
        self.state.connections.push(entry);

        if should_select {
            self.state.selected = Some(LOCAL_CONNECTION_ID.to_owned());
        }

        let invalidated = selection_changed || (should_select && (url_changed || token_changed));
        if invalidated {
            self.rotate_lease();
        }
        self.persist()?;
        Ok(invalidated)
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

        if let Some(old_auth) = old.authorization_id {
            self.state
                .pending_retirements
                .push(AuthorizationRetirement {
                    ticket: random_uuid(),
                    connection_id: old.id.clone(),
                    authorization_id: old_auth,
                });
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
            editor_version: Some(random_uuid()),
            authorization_id: Some(random_uuid()),
            transport_id: None,
        };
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
        if self.state.selected.as_deref() == Some(id) {
            self.rotate_lease();
        }
        self.persist()
    }

    pub fn select(&mut self, id: &str) -> Result<bool, String> {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        let item = self
            .state
            .connections
            .iter_mut()
            .find(|c| c.id == id)
            .ok_or_else(|| "connection_not_found".to_owned())?;
        item.last_used_at = now_ms;
        let changed = self.state.selected.as_deref() != Some(id);
        self.state.selected = Some(id.to_owned());
        if changed {
            self.rotate_lease();
        }
        self.persist()?;
        Ok(changed)
    }

    pub fn unselect(&mut self) -> Result<(), String> {
        self.state.selected = None;
        self.rotate_lease();
        self.persist()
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
        let was_selected = self.state.selected.as_deref() == Some(id);
        if was_selected {
            self.state.selected = None;
            self.rotate_lease();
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
            if !trimmed.is_empty() {
                item.url = trimmed.to_owned();
            }
        }
        item.editor_version = Some(random_uuid());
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
