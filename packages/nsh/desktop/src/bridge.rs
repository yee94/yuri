use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use chrono::{Datelike, Timelike};
use nsh_engine::{HostCall, HostChannel};
use serde_json::{Value, json};
use tokio::runtime::Handle;
use url::Url;

use crate::local_server::LocalServerManager;
use crate::os::{
    app_data_dir, choose_save_file_path, get_installed_apps, guess_mime, local_timezone_name,
    open_in_external_app, pick_local_directory, pick_local_files, platform_name, random_uuid,
    reveal_in_file_manager, save_bytes_file, save_text_file, write_atomic_private,
};
use crate::relay::RelayTunnel;
use crate::remote_desktop::RemoteDesktopHost;
use crate::resources::{
    CachedDesktopImage, DesktopImageCache, MAX_LEASES, RESOURCE_BINARY_LIMIT, RESOURCE_TEXT_LIMIT,
    ResourceLease, attach_desktop_media_url, build_resource_content, classify_resource_kind,
    encode_uri_component, file_uri_from_host_path, is_immutable_prompt_attachment,
    materialize_lease, new_resource_lease, remote_headers_and_prefix, remove_lease_files, resource_leases_root,
    sanitize_file_name, sha256_hex, validate_resource_path,
};
use crate::ssh::{SshManager, discover_ssh_config, lookup_legacy_ssh_tokens};
use crate::store::{
    ConnectionStore, DraftFileStore, RelayConfiguration, SavedConnection, StagedAttachment,
    StagedAttachmentStore, staged_attachments_dir,
};
use crate::stream::{
    TerminalSession, open_terminal_socket, reset_shared_sse_agent, spawn_event_stream,
};

struct ActiveStream {
    owner_id: Option<String>,
    host_id: String,
    relay_key: Option<String>,
    path: String,
    key: String,
    expected_host: Value,
    handle: tokio::task::JoinHandle<()>,
}

struct TerminalEntry {
    host_id: String,
    relay_key: Option<String>,
    session: TerminalSession,
}

pub(crate) struct BridgeState {
    store: ConnectionStore,
    drafts: DraftFileStore,
    tunnels: HashMap<String, RelayTunnel>,
    streams: HashMap<(String, String), ActiveStream>,
    ssh_reconnect_tasks: HashMap<String, tokio::task::JoinHandle<()>>,
    terminals: HashMap<String, TerminalEntry>,
    staged_attachments: StagedAttachmentStore,
    resource_leases: HashMap<String, ResourceLease>,
    resource_reads: HashMap<String, tokio::task::AbortHandle>,
    image_cache: DesktopImageCache,
    cleanup_owner: String,
    diagnostics_enabled: bool,
    diagnostics_events: VecDeque<Value>,
    voice_invalidator: Option<crate::voice::VoiceInvalidator>,
    pub(crate) gui_plugin_server: Option<crate::gui_plugin_server::GuiPluginServerInfo>,
    pub(crate) gui_peers: HashMap<String, crate::gui_plugin_server::GuiPeer>,
    #[cfg(any(windows, test))]
    gui_networks: HashMap<(String, String, Option<crate::browser_proxy::RemoteTarget>), crate::browser_proxy::GuiSocks>,
    browser_proxy: Arc<crate::browser_proxy::BrowserProxyManager>,
    remote_desktop_client: Option<Arc<crate::remote_desktop_client::RemoteDesktopClientManager>>,
    rt: Handle,
}

fn build_http_agent() -> Arc<ureq::Agent> {
    Arc::new(
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_global(Some(Duration::from_secs(60)))
            .build()
            .into(),
    )
}

fn http_agent_slot() -> &'static RwLock<Arc<ureq::Agent>> {
    static AGENT: OnceLock<RwLock<Arc<ureq::Agent>>> = OnceLock::new();
    AGENT.get_or_init(|| RwLock::new(build_http_agent()))
}

fn shared_http_agent() -> Arc<ureq::Agent> {
    http_agent_slot()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn reset_shared_http_agent() {
    let mut guard = http_agent_slot()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    *guard = build_http_agent();
}

fn is_non_retryable_ssh_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("password_required")
        || lower.contains("ssh_auth_failed")
        || lower.contains("ssh_host_not_found")
        || lower.contains("invalid_ssh_host")
        || lower.contains("permission denied")
        || lower.contains("host key verification failed")
        || lower.contains("authentication failed")
}

impl BridgeState {
    fn new(rt: Handle) -> Self {
        Self {
            store: ConnectionStore::load(),
            drafts: DraftFileStore::new(),
            tunnels: HashMap::new(),
            streams: HashMap::new(),
            ssh_reconnect_tasks: HashMap::new(),
            terminals: HashMap::new(),
            staged_attachments: StagedAttachmentStore::load(),
            resource_leases: HashMap::new(),
            resource_reads: HashMap::new(),
            image_cache: DesktopImageCache::new(),
            cleanup_owner: format!("desktop_cache_{}", random_uuid().replace('-', "")),
            diagnostics_enabled: false,
            diagnostics_events: VecDeque::new(),
            voice_invalidator: None,
            gui_plugin_server: None,
            gui_peers: HashMap::new(),
            #[cfg(any(windows, test))]
            gui_networks: HashMap::new(),
            browser_proxy: Arc::new(crate::browser_proxy::BrowserProxyManager::new()),
            remote_desktop_client: None,
            rt,
        }
    }

    pub(crate) fn verify_scope_and_tunnel(
        &mut self,
        expected: Option<&Value>,
        required: bool,
    ) -> Result<(SavedConnection, Option<RelayTunnel>), String> {
        let conn = self.store.verify_scope(expected, required)?;
        conn.validate_security()?;
        let tunnel = if conn.ssh_host_id.is_some() {
            None
        } else {
            conn.relay.as_ref().map(|r| self.tunnel_for(r))
        };
        Ok((conn, tunnel))
    }

    fn gui_network(&mut self, args: &Value) -> Result<Value, String> {
        if let Some(owner) = args.get("release").and_then(Value::as_str) {
            self.gui_peers.remove(owner);
            #[cfg(any(windows, test))]
            self.gui_networks.retain(|_, network| {
                network.owners.remove(owner);
                !network.owners.is_empty()
            });
            return Ok(Value::Null);
        }
        let expected = args.get("expectedHost");
        let (conn, _tunnel) = self.verify_scope_and_tunnel(expected, true)?;
        let remote = crate::browser_proxy::RemoteTarget::from_value(args.get("remote"))?;
        if remote.as_ref().is_some_and(|target| target.scope_generation.is_none()) {
            return Err("invalid_remote_target".to_owned());
        }
        if crate::browser_proxy::is_local_machine_connection(&conn, remote.as_ref()) {
            return Ok(json!({"direct": true}));
        }
        let owner = random_uuid();
        let peer = remote.as_ref().map(|_| crate::gui_plugin_server::GuiPeer {
            hub: args["expectedHost"].clone(),
            target: args["remote"].clone(),
            proxy: Arc::clone(&self.browser_proxy),
        });
        #[cfg(any(windows, test))]
        let port = self.gui_socks_port(conn, _tunnel, remote, args, &owner)?;
        #[cfg(not(any(windows, test)))]
        let port = Value::Null;
        let scoped = peer.is_some();
        if let Some(peer) = peer { self.gui_peers.insert(owner.clone(), peer); }
        Ok(json!({"owner": owner, "port": port, "remote": scoped}))
    }

    #[cfg(any(windows, test))]
    fn gui_socks_port(&mut self, conn: SavedConnection, tunnel: Option<RelayTunnel>, remote: Option<crate::browser_proxy::RemoteTarget>, args: &Value, owner: &str) -> Result<u16, String> {
        let lease = args["expectedHost"]["lease"].as_str().ok_or("host_scope_stale")?;
        let key = (conn.id.clone(), lease.to_owned(), remote.clone());
        let network = match self.gui_networks.entry(key) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => entry.insert(
                crate::browser_proxy::GuiSocks::bind(&self.rt, conn, tunnel, remote)
                    .map_err(|_| "gui_network_bind_failed")?,
            ),
        };
        network.owners.insert(owner.to_owned());
        Ok(network.port)
    }

    pub(crate) fn selected_scope(&self) -> Option<Value> {
        self.store.runtime_scope()
    }

    pub(crate) fn selected_and_tunnel(
        &mut self,
    ) -> Result<(SavedConnection, Option<RelayTunnel>), String> {
        let conn = self
            .store
            .selected()
            .cloned()
            .ok_or_else(|| "host_unavailable".to_owned())?;
        conn.validate_security()?;
        let tunnel = if conn.ssh_host_id.is_some() {
            None
        } else {
            conn.relay.as_ref().map(|r| self.tunnel_for(r))
        };
        Ok((conn, tunnel))
    }

    pub(crate) fn resolve_connection_by_id(
        &mut self,
        host_id: &str,
    ) -> Result<(SavedConnection, Option<RelayTunnel>), String> {
        let trimmed = host_id.trim();
        let conn = self
            .store
            .get(trimmed)
            .or_else(|| {
                if !trimmed.starts_with("ssh:") {
                    self.store.get(&format!("ssh:{trimmed}"))
                } else {
                    None
                }
            })
            .cloned()
            .ok_or_else(|| "host_unavailable".to_owned())?;
        conn.validate_security()?;
        let tunnel = if conn.ssh_host_id.is_some() {
            None
        } else {
            conn.relay.as_ref().map(|r| self.tunnel_for(r))
        };
        Ok((conn, tunnel))
    }

    pub(crate) fn drafts_clone(&self) -> DraftFileStore {
        self.drafts.clone()
    }

    fn relay_key(relay: &RelayConfiguration) -> String {
        format!("{}|{}", relay.relay_url, relay.server_id)
    }

    fn tunnel_for(&mut self, relay: &RelayConfiguration) -> RelayTunnel {
        let key = Self::relay_key(relay);
        self.tunnels
            .entry(key)
            .or_insert_with(|| RelayTunnel::new(relay.clone()))
            .clone()
    }

    fn insert_resource_lease(&mut self, lease_id: String, lease: ResourceLease) {
        if self.resource_leases.len() >= MAX_LEASES
            && let Some(oldest_key) = self
                .resource_leases
                .iter()
                .min_by_key(|(_, l)| l.created_ms)
                .map(|(k, _)| k.clone())
            && let Some(evicted) = self.resource_leases.remove(&oldest_key)
        {
            remove_lease_files(&evicted);
        }
        self.resource_leases.insert(lease_id, lease);
    }

    fn stop_streams_for_host(&mut self, host_id: &str) -> Vec<RelayTunnel> {
        let stream_keys: Vec<(String, String)> = self
            .streams
            .iter()
            .filter(|((hid, _), active)| hid == host_id || active.host_id == host_id)
            .map(|(k, _)| k.clone())
            .collect();
        for key in stream_keys {
            if let Some(active) = self.streams.remove(&key) {
                active.handle.abort();
            }
        }
        self.terminals.retain(|_, entry| entry.host_id != host_id);
        let stale_leases: Vec<String> = self
            .resource_leases
            .iter()
            .filter(|(_, lease)| lease.host_id == host_id)
            .map(|(k, _)| k.clone())
            .collect();
        for key in stale_leases {
            if let Some(lease) = self.resource_leases.remove(&key) {
                remove_lease_files(&lease);
            }
        }
        self.image_cache.remove_host(host_id);
        self.gui_peers.retain(|_, peer| peer.hub["hostID"] != host_id);
        #[cfg(any(windows, test))]
        self.gui_networks.retain(|(id, _, _), _| id != host_id);
        self.browser_proxy
            .spawn_remove_host(&self.rt, host_id.to_owned());
        if let Some(ref rd_client) = self.remote_desktop_client {
            rd_client.stop_for_host(host_id);
        }

        let mut referenced_relays: HashSet<String> = self.store.active_relay_keys(Some(host_id));
        for active in self.streams.values() {
            if let Some(ref rk) = active.relay_key {
                referenced_relays.insert(rk.clone());
            }
        }
        for entry in self.terminals.values() {
            if let Some(ref rk) = entry.relay_key {
                referenced_relays.insert(rk.clone());
            }
        }

        let unused_keys: Vec<String> = self
            .tunnels
            .keys()
            .filter(|k| !referenced_relays.contains(*k))
            .cloned()
            .collect();
        let mut closed = Vec::new();
        for key in unused_keys {
            if let Some(tunnel) = self.tunnels.remove(&key) {
                closed.push(tunnel);
            }
        }
        closed
    }

    #[allow(dead_code)]
    fn stop_all_streams(&mut self) -> Vec<RelayTunnel> {
        for (_, active) in self.streams.drain() {
            active.handle.abort();
        }
        self.terminals.clear();
        self.image_cache.clear();
        self.gui_peers.clear();
        #[cfg(any(windows, test))]
        self.gui_networks.clear();
        self.browser_proxy.spawn_clear_all(&self.rt);
        if let Some(ref rd_client) = self.remote_desktop_client {
            rd_client.stop_all();
        }
        self.tunnels.drain().map(|(_, t)| t).collect()
    }

    fn cancel_ssh_reconnect(&mut self, host_id: &str) {
        if let Some(handle) = self.ssh_reconnect_tasks.remove(host_id) {
            handle.abort();
        }
    }
}

fn spawn_ssh_auto_reconnect(
    ssh: Arc<SshManager>,
    st: Arc<Mutex<BridgeState>>,
    rt: Handle,
    srv: Arc<LocalServerManager>,
    host_notify: HostChannel,
    host_id: String,
    immediate: bool,
) {
    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = guard.ssh_reconnect_tasks.get(&host_id)
        && !existing.is_finished()
    {
        return;
    }
    let st_task = Arc::clone(&st);
    let rt_task = rt.clone();
    let id_key = host_id.clone();
    let handle = rt.spawn(async move {
        const BACKOFF_SECS: &[u64] = &[1, 2, 4, 8, 15, 15, 30, 30];
        let conn_id = format!("ssh:{host_id}");
        for (attempt, &delay_secs) in BACKOFF_SECS.iter().enumerate() {
            if attempt > 0 || !immediate {
                tokio::time::sleep(Duration::from_secs(delay_secs)).await;
            }
            if ssh.is_disconnected(&host_id) || ssh.get_host(&host_id).is_none() {
                break;
            }
            if ssh.healthy_active_tunnel(&host_id).await.is_some() {
                break;
            }
            let mut candidate_tokens: Vec<String> = Vec::new();
            if let Some(stored) = {
                let guard = st_task.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .store
                    .get(&conn_id)
                    .map(|c| c.token.clone())
                    .filter(|t| !t.is_empty())
            } {
                candidate_tokens.push(stored);
            }
            for legacy in lookup_legacy_ssh_tokens(&host_id) {
                if !candidate_tokens.contains(&legacy) {
                    candidate_tokens.push(legacy);
                }
            }
            match ssh.establish_tunnel(&host_id, None, &candidate_tokens).await {
                Ok((cfg, local_url, token, remote_version)) => {
                    let store_res = {
                        let mut guard = st_task.lock().unwrap_or_else(|e| e.into_inner());
                        guard.store.upsert_ssh(
                            &cfg.id,
                            cfg.label.clone(),
                            local_url.clone(),
                            token.clone(),
                            false,
                        ).map(|(conn, _, credentials_changed)| {
                            let old = if credentials_changed {
                                guard.stop_streams_for_host(&conn.id)
                            } else {
                                Vec::new()
                            };
                            let has_pending = !guard.store.pending_retirements().is_empty();
                            (conn, old, has_pending)
                        })
                    };
                    if let Ok((conn, old_tunnels, has_pending)) = store_res {
                        if !old_tunnels.is_empty() {
                            close_tunnels(&rt_task, old_tunnels);
                        }
                        if has_pending {
                            let _ = host_notify.send("authorization.cache.pending", json!({}));
                        }
                        let _ = ssh.mark_connected(&host_id, &local_url, &conn.id, remote_version);
                        ssh.spawn_auto_check_if_enabled(host_id.clone(), token, rt_task.clone());
                        srv.notify_hosts_changed();
                    }
                    break;
                }
                Err(err) => {
                    if is_non_retryable_ssh_error(&err) {
                        break;
                    }
                }
            }
        }
        let mut guard = st_task.lock().unwrap_or_else(|e| e.into_inner());
        guard.ssh_reconnect_tasks.remove(&host_id);
    });
    guard.ssh_reconnect_tasks.insert(id_key, handle);
}

fn handle_system_resume(
    reason: &'static str,
    ssh: &Arc<SshManager>,
    st: &Arc<Mutex<BridgeState>>,
    rt: &Handle,
    srv: &Arc<LocalServerManager>,
    host: &HostChannel,
) {
    // Drop pooled idle keep-alive sockets so subsequent HTTP/SSE calls never hit half-open TCP.
    reset_shared_http_agent();
    reset_shared_sse_agent();

    let (tunnels_to_reset, streams_to_restart, active_ssh_ids) = {
        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
        let tunnels: Vec<RelayTunnel> = guard.tunnels.values().cloned().collect();
        let mut restart = Vec::new();
        let remote_keys: Vec<(String, String)> = guard
            .streams
            .keys()
            .filter(|(host_id, _)| host_id != "local")
            .cloned()
            .collect();
        for composite in remote_keys {
            if let Some(old) = guard.streams.remove(&composite) {
                old.handle.abort();
                if let Some(conn) = guard.store.get(&old.host_id).cloned() {
                    let tunnel = if conn.ssh_host_id.is_some() {
                        None
                    } else {
                        conn.relay.as_ref().map(|r| guard.tunnel_for(r))
                    };
                    restart.push((composite, old.host_id, old.relay_key, old.owner_id, old.path, old.key, old.expected_host, conn, tunnel));
                }
            }
        }
        for (composite, host_id, relay_key, owner_id, path, key, expected_host, conn, tunnel) in &restart {
            let handle = spawn_event_stream(
                rt.clone(),
                host.clone(),
                conn.clone(),
                tunnel.clone(),
                path.clone(),
                key.clone(),
                expected_host.clone(),
                owner_id.clone(),
            );
            guard.streams.insert(
                composite.clone(),
                ActiveStream {
                    owner_id: owner_id.clone(),
                    host_id: host_id.clone(),
                    relay_key: relay_key.clone(),
                    path: path.clone(),
                    key: key.clone(),
                    expected_host: expected_host.clone(),
                    handle,
                },
            );
        }
        let mut ssh_ids: HashSet<String> = ssh.active_or_errored_host_ids().into_iter().collect();
        for active in guard.streams.values() {
            if let Some(ssh_id) = active.host_id.strip_prefix("ssh:")
                && !ssh.is_disconnected(ssh_id)
            {
                ssh_ids.insert(ssh_id.to_owned());
            }
        }
        (tunnels, restart.len(), ssh_ids)
    };
    let _ = streams_to_restart;

    // Tear down stale half-open Relay WebSockets immediately and warm up fresh tunnels.
    for tunnel in tunnels_to_reset {
        tunnel.reset_and_warmup(rt);
    }

    // Verify every active/errored SSH tunnel and auto-reconnect any dead tunnel immediately.
    for ssh_id in active_ssh_ids {
        let ssh = Arc::clone(ssh);
        let st = Arc::clone(st);
        let rt_clone = rt.clone();
        let srv = Arc::clone(srv);
        let host_notify = host.clone();
        rt.spawn(async move {
            if ssh.is_disconnected(&ssh_id) {
                return;
            }
            if ssh.healthy_active_tunnel(&ssh_id).await.is_none() {
                spawn_ssh_auto_reconnect(ssh, st, rt_clone, srv, host_notify, ssh_id, true);
            }
        });
    }

    let _ = host.send("desktop.system.resume", json!({ "reason": reason }));
}

async fn lookup_desktop_image_cache(
    st: &Arc<Mutex<BridgeState>>,
    host_id: &str,
    auth_id: Option<&str>,
    key: &str,
    expected_stat: Option<(u64, f64, bool)>,
) -> (Option<CachedDesktopImage>, u64) {
    let (mem_hit, epoch, disk_root) = {
        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
        let hit = guard.image_cache.get(key, expected_stat);
        let epoch = guard.image_cache.current_epoch();
        let disk_root = guard.image_cache.disk_config().0;
        (hit, epoch, disk_root)
    };
    if mem_hit.is_some() {
        return (mem_hit, epoch);
    }
    let Some(auth_owned) = auth_id.map(str::to_owned) else {
        return (None, epoch);
    };
    let host_owned = host_id.to_owned();
    let key_owned = key.to_owned();
    let disk_hit = tokio::task::spawn_blocking(move || {
        DesktopImageCache::read_from_disk(
            &disk_root,
            &host_owned,
            Some(&auth_owned),
            &key_owned,
            expected_stat,
        )
    })
    .await
    .ok()
    .flatten();
    if let Some(ref img) = disk_hit {
        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .image_cache
            .insert(key.to_owned(), img.clone(), epoch);
    }
    (disk_hit, epoch)
}

fn store_desktop_image_cache(
    st: &Arc<Mutex<BridgeState>>,
    auth_id: Option<&str>,
    key: String,
    entry: CachedDesktopImage,
    expected_epoch: u64,
    lease_id: String,
    lease: ResourceLease,
) {
    let disk_write = {
        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
        let valid_epoch = guard.image_cache.current_epoch() == expected_epoch;
        let cfg = guard.image_cache.disk_config();
        if valid_epoch {
            guard
                .image_cache
                .insert(key.clone(), entry.clone(), expected_epoch);
        }
        guard.insert_resource_lease(lease_id, lease);
        if valid_epoch {
            auth_id.map(|a| (a.to_owned(), cfg))
        } else {
            None
        }
    };
    if let Some((auth_owned, (disk_root, max_entries, max_bytes, max_item_bytes))) = disk_write {
        let st_check = Arc::clone(st);
        drop(tokio::task::spawn_blocking(move || {
            let still_valid = {
                let guard = st_check.lock().unwrap_or_else(|e| e.into_inner());
                guard.image_cache.current_epoch() == expected_epoch
            };
            if still_valid {
                DesktopImageCache::write_to_disk(
                    &disk_root,
                    Some(&auth_owned),
                    &key,
                    &entry,
                    max_entries,
                    max_bytes,
                    max_item_bytes,
                );
            }
        }));
    }
}

fn close_tunnels(rt: &Handle, tunnels: Vec<RelayTunnel>) {
    if tunnels.is_empty() {
        return;
    }
    rt.spawn(async move {
        for t in tunnels {
            t.close().await;
        }
    });
}

fn canonical_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).map_err(|_| "invalid_url".to_owned())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err("invalid_url".to_owned());
    }
    let host = parsed.host_str().ok_or_else(|| "invalid_url".to_owned())?;
    let origin = match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };
    Ok(origin)
}

fn is_session_endpoint(path: &str, suffix: &str) -> bool {
    let pathname = path.split_once('?').map_or(path, |(p, _)| p);
    let Some(rest) = pathname.strip_prefix("/api/session/") else {
        return false;
    };
    let Some(id) = rest.strip_suffix(suffix) else {
        return false;
    };
    !id.is_empty() && !id.contains('/')
}

fn is_session_message_page_path(path: &str) -> bool {
    is_session_endpoint(path, "/message")
}

fn is_session_generate_path(path: &str) -> bool {
    let route = path.split_once('?').map_or(path, |(p, _)| p);
    let endpoint = match route.strip_prefix("/api/hosts/") {
        Some(rest) => match rest.find('/') {
            Some(index) if index > 0 => &rest[index..],
            _ => return false,
        },
        None => route,
    };
    is_session_endpoint(endpoint, "/generate")
}

pub(crate) async fn perform_http_raw(
    connection: &SavedConnection,
    tunnel: Option<RelayTunnel>,
    path: &str,
    method: &str,
    body_bytes: Option<Vec<u8>>,
    extra_headers: HashMap<String, String>,
    timeout_secs: u64,
) -> Result<(u16, String, HashMap<String, String>, Vec<u8>), String> {
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("invalid_path".to_owned());
    }
    let waits_for_generation = method == "POST" && is_session_generate_path(path);
    let mut headers = extra_headers;
    headers
        .entry("accept".into())
        .or_insert_with(|| "application/json".into());
    if (tunnel.is_some() || connection.ssh_host_id.is_some())
        && method.eq_ignore_ascii_case("GET")
        && is_session_message_page_path(path)
    {
        headers
            .entry("x-yuri-message-projection".into())
            .or_insert_with(|| "compact-tool-output-v1".into());
    }
    if !connection.token.is_empty() {
        headers.insert(
            "authorization".into(),
            format!("Bearer {}", connection.token),
        );
    }

    if let Some(relay_tunnel) = tunnel {
        let timeout_secs = if waits_for_generation { 0 } else { timeout_secs };
        let resp = relay_tunnel
            .request(path, method, headers, body_bytes, timeout_secs)
            .await?;
        let ct = resp
            .headers
            .get("content-type")
            .cloned()
            .unwrap_or_default();
        return Ok((resp.status, ct, resp.headers, resp.body));
    }

    let full_url = format!("{}{}", connection.url.trim_end_matches('/'), path);
    let health_check = path == "/health" && timeout_secs > 0;
    let method_owned = method.to_owned();
    tokio::task::spawn_blocking(move || {
        let agent = shared_http_agent();
        let mut resp = match method_owned.as_str() {
            "GET" => {
                let mut req = agent.get(&full_url);
                if health_check {
                    req = req.config().timeout_global(Some(Duration::from_secs(timeout_secs))).build();
                }
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.call()
            }
            "DELETE" => {
                let mut req = agent.delete(&full_url);
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.call()
            }
            "POST" => {
                let mut req = agent.post(&full_url);
                if waits_for_generation {
                    req = req.config().timeout_global(None).build();
                }
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.send(body_bytes.as_deref().unwrap_or(&[]))
            }
            "PUT" => {
                let mut req = agent.put(&full_url);
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.send(body_bytes.as_deref().unwrap_or(&[]))
            }
            "PATCH" => {
                let mut req = agent.patch(&full_url);
                for (k, v) in &headers {
                    req = req.header(k.as_str(), v.as_str());
                }
                req.send(body_bytes.as_deref().unwrap_or(&[]))
            }
            _ => return Err("unsupported_method".to_owned()),
        }
        .map_err(|e| format!("http_error: {e}"))?;

        let status = resp.status().as_u16();
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let mut resp_headers = HashMap::new();
        for (name, val) in resp.headers() {
            if let Ok(s) = val.to_str() {
                resp_headers.insert(name.as_str().to_ascii_lowercase(), s.to_owned());
            }
        }
        let mut bytes = Vec::new();
        let _ = resp
            .body_mut()
            .as_reader()
            .take(32 * 1024 * 1024)
            .read_to_end(&mut bytes);
        Ok((status, ct, resp_headers, bytes))
    })
    .await
    .map_err(|e| format!("join_error: {e}"))?
}

fn extract_relay_request_headers(input: &Value) -> HashMap<String, String> {
    let mut headers = HashMap::new();
    if let Some(content_type) = input["contentType"].as_str()
        && !content_type.is_empty()
        && !content_type.chars().any(|c| c.is_control())
    {
        headers.insert("content-type".into(), content_type.to_owned());
    }
    if let Some(extra) = input.get("headers").and_then(Value::as_object) {
        for key in [
            "x-yuri-mime",
            "x-yuri-content-length",
            "x-yuri-sha256",
            "x-yuri-filename",
            "x-yuri-message-projection",
        ] {
            if let Some(value) = extra.get(key).and_then(Value::as_str)
                && !value.is_empty()
                && !value.chars().any(|c| c.is_control())
            {
                headers.insert(key.to_owned(), value.to_owned());
            }
        }
    }
    headers
}

fn is_relay_sse_path(path: &str) -> bool {
    let pathname = path.split('?').next().unwrap_or(path);
    pathname == "/api/event" || pathname == "/api/yuri/events"
}

pub(crate) async fn relay_host_request(
    connection: &SavedConnection,
    tunnel: RelayTunnel,
    input: &Value,
) -> Result<Value, (String, u16)> {
    let invalid = || ("invalid_relay_request".to_owned(), 400);
    let path = input["path"].as_str().ok_or_else(invalid)?;
    let verb = input["verb"].as_str().ok_or_else(invalid)?;
    if !path.starts_with("/api/") || is_relay_sse_path(path)
        || !matches!(verb, "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
    {
        return Err(invalid());
    }
    let body = input["body"].as_str().map(|s| STANDARD.decode(s)).transpose().map_err(|_| invalid())?;
    let headers = extract_relay_request_headers(input);
    let timeout = if verb == "GET" { 15 } else { 300 };
    let (status, content_type, bytes) = perform_http_bytes(
        connection, Some(tunnel), path, verb, body, headers, timeout,
    ).await.map_err(|_| ("relay_unavailable".to_owned(), 503))?;
    Ok(json!({ "status": status, "contentType": content_type, "body": STANDARD.encode(bytes) }))
}

pub(crate) async fn relay_host_stream_open(
    connection: &SavedConnection,
    tunnel: RelayTunnel,
    input: &Value,
) -> Result<crate::local_server::RelayStreamOpenResult, (String, u16)> {
    let invalid = || ("invalid_relay_request".to_owned(), 400);
    let path = input["path"].as_str().ok_or_else(invalid)?;
    let verb = input["verb"].as_str().unwrap_or("GET");
    if !is_relay_sse_path(path)
        || path.starts_with("//")
        || !verb.eq_ignore_ascii_case("GET")
    {
        return Err(invalid());
    }
    let mut headers = HashMap::new();
    headers.insert("accept".into(), "text/event-stream".into());
    headers.insert("cache-control".into(), "no-cache".into());
    if !connection.token.is_empty() {
        headers.insert(
            "authorization".into(),
            format!("Bearer {}", connection.token),
        );
    }
    let (head_rx, chunk_rx, done_rx, lease) = tunnel
        .open_sse(path, headers)
        .await
        .map_err(|_| ("relay_unavailable".to_owned(), 503))?;
    let status = tokio::time::timeout(Duration::from_secs(15), head_rx)
        .await
        .map_err(|_| ("relay_timeout".to_owned(), 504))?
        .map_err(|_| ("relay_unavailable".to_owned(), 503))?;
    Ok((status, chunk_rx, done_rx, lease))
}

/// Streaming prompt attachment upload cap for Direct / SSH / Local Hub connections (2 GiB).
const PROMPT_ATTACHMENT_UPLOAD_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
/// Buffered prompt attachment upload cap for E2EE Relay connections (100 MiB).
const RELAY_ATTACHMENT_UPLOAD_LIMIT: u64 = 100 * 1024 * 1024;

fn hash_file_streaming(
    path: &std::path::Path,
    max_bytes: u64,
) -> Result<(u64, String), (&'static str, String)> {
    let meta = std::fs::metadata(path)
        .map_err(|e| ("attachment_read_failed", format!("metadata:{:?}", e.kind())))?;
    if meta.len() == 0 {
        return Err(("attachment_empty", "empty_file".to_owned()));
    }
    if meta.len() > max_bytes {
        return Err(("attachment_too_large", format!("size:{}", meta.len())));
    }
    let mut file = std::fs::File::open(path)
        .map_err(|e| ("attachment_read_failed", format!("open:{:?}", e.kind())))?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| ("attachment_read_failed", format!("read:{:?}", e.kind())))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err(("attachment_too_large", format!("size:{total}")));
        }
        ctx.update(&buf[..n]);
    }
    if total == 0 {
        return Err(("attachment_empty", "empty_file".to_owned()));
    }
    let digest = ctx.finish();
    let mut hex = String::with_capacity(64);
    for byte in digest.as_ref() {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok((total, hex))
}

async fn perform_http_put_file(
    connection: &SavedConnection,
    path: &str,
    file_path: std::path::PathBuf,
    content_length: u64,
    extra_headers: HashMap<String, String>,
) -> Result<(u16, String, Vec<u8>), String> {
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("invalid_path".to_owned());
    }
    let mut headers = extra_headers;
    headers
        .entry("accept".into())
        .or_insert_with(|| "application/json".into());
    headers.insert("content-length".into(), content_length.to_string());
    if !connection.token.is_empty() {
        headers.insert(
            "authorization".into(),
            format!("Bearer {}", connection.token),
        );
    }
    let full_url = format!("{}{}", connection.url.trim_end_matches('/'), path);
    tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(&file_path)
            .map_err(|e| format!("open_file: {e}"))?;
        let reader = std::io::Read::take(file, content_length);
        let agent = shared_http_agent();
        let mut req = agent
            .put(&full_url)
            .config()
            .timeout_global(None)
            .timeout_recv_response(Some(Duration::from_secs(300)))
            .build();
        for (k, v) in &headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let mut resp = req
            .send(ureq::SendBody::from_owned_reader(reader))
            .map_err(|e| format!("http_error: {e}"))?;
        let status = resp.status().as_u16();
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let mut bytes = Vec::new();
        let _ = resp
            .body_mut()
            .as_reader()
            .take(1024 * 1024)
            .read_to_end(&mut bytes);
        Ok((status, ct, bytes))
    })
    .await
    .map_err(|e| format!("join_error: {e}"))?
}

const RELAY_DOWNLOAD_CHUNK_BYTES: u64 = 4 * 1024 * 1024;

fn parse_content_range_total(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    let (_, total_str) = trimmed.rsplit_once('/')?;
    if total_str == "*" {
        return None;
    }
    total_str.trim().parse::<u64>().ok()
}

struct TempFileGuard {
    path: Option<std::path::PathBuf>,
}

impl TempFileGuard {
    fn new(path: std::path::PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.path {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn temp_download_path_for(dest: &std::path::Path) -> std::path::PathBuf {
    let parent = dest.parent().unwrap_or_else(|| std::path::Path::new("."));
    parent.join(format!(".yuri-dl-{}.tmp", random_uuid()))
}

async fn stream_host_file_to_path(
    connection: &SavedConnection,
    tunnel: Option<RelayTunnel>,
    route: &str,
    extra_headers: HashMap<String, String>,
    dest: std::path::PathBuf,
) -> Result<u64, String> {
    use std::io::Write;
    if !route.starts_with('/') || route.starts_with("//") {
        return Err("invalid_path".to_owned());
    }
    let tmp_path = temp_download_path_for(&dest);

    if let Some(relay_tunnel) = tunnel {
        let mut guard = TempFileGuard::new(tmp_path.clone());
        let file = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("download_create_failed: {e}"))?;
        let mut writer = std::io::BufWriter::with_capacity(64 * 1024, file);
        let mut offset: u64 = 0;
        let mut total_size: Option<u64> = None;
        let mut pinned_etag: Option<String> = None;

        loop {
            let mut headers = extra_headers.clone();
            headers.insert("accept".into(), "*/*".into());
            if !connection.token.is_empty() {
                headers.insert(
                    "authorization".into(),
                    format!("Bearer {}", connection.token),
                );
            }
            let end = offset.saturating_add(RELAY_DOWNLOAD_CHUNK_BYTES - 1);
            headers.insert("range".into(), format!("bytes={offset}-{end}"));

            let resp = relay_tunnel
                .request(route, "GET", headers, None, 120)
                .await?;
            let status = resp.status;
            if status == 416 && offset == 0 {
                let empty = resp
                    .headers
                    .get("content-range")
                    .and_then(|v| parse_content_range_total(v))
                    == Some(0);
                if empty {
                    break;
                }
            }
            if status != 200 && status != 206 {
                return Err(format!("download_http_{status}"));
            }
            let etag = resp.headers.get("etag").cloned().filter(|s| !s.is_empty());
            if let Some(ref first_etag) = pinned_etag {
                if etag.as_deref() != Some(first_etag.as_str()) {
                    return Err("download_file_changed".to_owned());
                }
            } else {
                pinned_etag = etag;
            }
            writer
                .write_all(&resp.body)
                .map_err(|e| format!("download_write_failed: {e}"))?;
            offset = offset.saturating_add(resp.body.len() as u64);

            if status == 200 {
                break;
            }
            if total_size.is_none() {
                total_size = resp
                    .headers
                    .get("content-range")
                    .and_then(|v| parse_content_range_total(v));
            }
            if let Some(total) = total_size {
                if offset >= total {
                    break;
                }
            } else if (resp.body.len() as u64) < RELAY_DOWNLOAD_CHUNK_BYTES {
                break;
            }
            if resp.body.is_empty() {
                break;
            }
        }

        writer
            .flush()
            .map_err(|e| format!("download_flush_failed: {e}"))?;
        drop(writer);
        std::fs::rename(&tmp_path, &dest)
            .map_err(|e| format!("download_commit_failed: {e}"))?;
        guard.disarm();
        return Ok(offset);
    }

    let mut headers = extra_headers;
    headers.insert("accept".into(), "*/*".into());
    if !connection.token.is_empty() {
        headers.insert(
            "authorization".into(),
            format!("Bearer {}", connection.token),
        );
    }
    let full_url = format!("{}{}", connection.url.trim_end_matches('/'), route);
    tokio::task::spawn_blocking(move || {
        let mut guard = TempFileGuard::new(tmp_path.clone());
        let agent = shared_http_agent();
        let mut req = agent
            .get(&full_url)
            .config()
            .timeout_global(None)
            .timeout_recv_response(Some(Duration::from_secs(300)))
            .build();
        for (k, v) in &headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let mut resp = req.call().map_err(|e| format!("http_error: {e}"))?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(format!("download_http_{status}"));
        }
        let file = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("download_create_failed: {e}"))?;
        let mut writer = std::io::BufWriter::with_capacity(64 * 1024, file);
        let mut reader = resp.body_mut().as_reader();
        let written = std::io::copy(&mut reader, &mut writer)
            .map_err(|e| format!("download_write_failed: {e}"))?;
        writer
            .flush()
            .map_err(|e| format!("download_flush_failed: {e}"))?;
        drop(writer);
        std::fs::rename(&tmp_path, &dest)
            .map_err(|e| format!("download_commit_failed: {e}"))?;
        guard.disarm();
        Ok(written)
    })
    .await
    .map_err(|e| format!("join_error: {e}"))?
}

async fn perform_http_bytes(
    connection: &SavedConnection,
    tunnel: Option<RelayTunnel>,
    path: &str,
    method: &str,
    body_bytes: Option<Vec<u8>>,
    extra_headers: HashMap<String, String>,
    timeout_secs: u64,
) -> Result<(u16, String, Vec<u8>), String> {
    let (status, ct, _headers, bytes) = perform_http_raw(
        connection,
        tunnel,
        path,
        method,
        body_bytes,
        extra_headers,
        timeout_secs,
    )
    .await?;
    Ok((status, ct, bytes))
}

async fn perform_http(
    connection: &SavedConnection,
    tunnel: Option<RelayTunnel>,
    path: &str,
    method: &str,
    body: Option<&Value>,
    mut extra_headers: HashMap<String, String>,
    timeout_secs: u64,
) -> Result<(u16, String, Vec<u8>), String> {
    let body_bytes = if let Some(b) = body {
        extra_headers
            .entry("content-type".into())
            .or_insert_with(|| "application/json".into());
        Some(serde_json::to_vec(b).map_err(|e| format!("encode_body: {e}"))?)
    } else {
        None
    };
    perform_http_bytes(
        connection,
        tunnel,
        path,
        method,
        body_bytes,
        extra_headers,
        timeout_secs,
    )
    .await
}

pub(crate) async fn probe_local_gateway(url: &str) -> Option<(bool, bool)> {
    // /health is public. Never send a saved credential to an unverified listener.
    let local = SavedConnection {
        id: crate::store::LOCAL_CONNECTION_ID.to_owned(),
        label: "This Computer".to_owned(),
        url: url.to_owned(),
        token: String::new(),
        last_used_at: 0.0,
        relay: None,
        ssh_host_id: None,
        editor_version: None,
        authorization_id: None,
        transport_id: None,
    };
    let (200, _, bytes) = perform_http(&local, None, "/health", "GET", None, HashMap::new(), 3).await.ok()? else {
        return None;
    };
    let body: Value = serde_json::from_slice(&bytes).ok()?;
    if body["status"] != "ok" {
        return None;
    }
    Some((body["openCodeRunning"].as_bool()?, body["isOpenCodeReady"].as_bool()?))
}

fn decode_response_body(content_type: &str, bytes: &[u8]) -> Value {
    if bytes.is_empty() {
        return Value::Null;
    }
    let ct_lower = content_type.to_ascii_lowercase();
    if ct_lower.contains("text/plain")
        || ct_lower.contains("text/html")
        || ct_lower.contains("text/markdown")
        || ct_lower.contains("text/css")
    {
        return Value::String(String::from_utf8_lossy(bytes).into_owned());
    }
    if ct_lower.contains("application/json") || ct_lower.contains("+json") || ct_lower.is_empty() {
        if let Ok(parsed) = serde_json::from_slice::<Value>(bytes) {
            return parsed;
        }
    }
    Value::String(String::from_utf8_lossy(bytes).into_owned())
}

pub(crate) fn handle_async<F, Fut>(host: &HostChannel, name: &str, rt: Handle, f: F)
where
    F: Fn(HostCall) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let f = Arc::new(f);
    host.handle(name, move |call| {
        let f = Arc::clone(&f);
        rt.spawn(async move {
            f(call).await;
        });
    });
}

const MAX_ATTACHMENT_BATCH: usize = 10;

fn parse_attachment_max_count(args: &Value) -> usize {
    args.get("maxCount")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .map(|v| (v as usize).min(MAX_ATTACHMENT_BATCH))
        .unwrap_or(MAX_ATTACHMENT_BATCH)
}

fn is_valid_mime(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Some((top, sub)) = trimmed.split_once('/') else {
        return false;
    };
    !top.is_empty()
        && !sub.is_empty()
        && !sub.contains('/')
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'))
}

fn mime_extension(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        "image/bmp" => Some("bmp"),
        "image/heic" => Some("heic"),
        "image/heif" => Some("heif"),
        "image/tiff" => Some("tiff"),
        "image/svg+xml" => Some("svg"),
        "application/pdf" => Some("pdf"),
        _ => None,
    }
}

fn sanitize_attachment_filename(raw: &str, mime: &str) -> String {
    let candidate = std::path::Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .trim();
    let mut cleaned: String = candidate
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\'))
        .map(|c| if matches!(c, '[' | ']' | '\u{2003}') { '-' } else { c })
        .collect();
    cleaned = cleaned.trim().to_owned();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." || cleaned.contains("..") {
        let ext = mime_extension(mime).unwrap_or("png");
        return format!("image.{ext}");
    }
    if std::path::Path::new(&cleaned).extension().is_none()
        && let Some(ext) = mime_extension(mime)
    {
        cleaned.push('.');
        cleaned.push_str(ext);
    }
    if cleaned.len() > 255 {
        cleaned.truncate(255);
    }
    cleaned
}

fn is_heic_image(mime: &str, name: &str) -> bool {
    let lower_mime = mime.trim().to_ascii_lowercase();
    if lower_mime == "image/heic" || lower_mime == "image/heif" {
        return true;
    }
    let lower_name = name.trim().to_ascii_lowercase();
    lower_name.ends_with(".heic") || lower_name.ends_with(".heif")
}

fn heic_filename_to_jpeg(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".heic") || lower.ends_with(".heif") {
        let stem_len = name.len() - 5;
        format!("{}.jpg", &name[..stem_len])
    } else if std::path::Path::new(name).extension().is_none() {
        format!("{name}.jpg")
    } else {
        name.to_owned()
    }
}

#[cfg(target_os = "macos")]
fn transcode_heic_to_jpeg_if_needed(
    source_path: &std::path::Path,
    bytes: Vec<u8>,
    name: String,
    mime: String,
) -> (Vec<u8>, String, String) {
    if !is_heic_image(&mime, &name) {
        return (bytes, name, mime);
    }
    let tmp_jpg = std::env::temp_dir().join(format!("yuri-heic-upload-{}.jpg", random_uuid()));
    let status = std::process::Command::new("/usr/bin/sips")
        .args(["-s", "format", "jpeg", "-s", "formatOptions", "90"])
        .arg(source_path)
        .arg("--out")
        .arg(&tmp_jpg)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let converted = match status {
        Ok(s) if s.success() => std::fs::read(&tmp_jpg).ok(),
        _ => None,
    };
    let _ = std::fs::remove_file(&tmp_jpg);
    if let Some(jpeg) = converted
        && !jpeg.is_empty()
        && jpeg.len() <= RESOURCE_BINARY_LIMIT
    {
        return (jpeg, heic_filename_to_jpeg(&name), "image/jpeg".to_owned());
    }
    (bytes, name, mime)
}

#[cfg(not(target_os = "macos"))]
fn transcode_heic_to_jpeg_if_needed(
    _source_path: &std::path::Path,
    bytes: Vec<u8>,
    name: String,
    mime: String,
) -> (Vec<u8>, String, String) {
    (bytes, name, mime)
}

fn cleanup_staged_temp(entry: &StagedAttachment) {
    if let Some(ref dir) = entry.temp_dir {
        let _ = std::fs::remove_dir_all(dir);
    }
}

fn sniff_image_mime_from_header(header: &[u8]) -> Option<&'static str> {
    if header.len() >= 8 && &header[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if header.len() >= 3 && header[..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    if header.len() >= 6 && (&header[..6] == b"GIF87a" || &header[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if header.len() >= 2 && &header[..2] == b"BM" {
        return Some("image/bmp");
    }
    if header.len() >= 4 && (&header[..4] == b"II*\0" || &header[..4] == b"MM\0*") {
        return Some("image/tiff");
    }
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        match &header[8..12] {
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"heim" | b"heis" => return Some("image/heic"),
            b"mif1" | b"msf1" => return Some("image/heif"),
            b"avif" | b"avis" => return Some("image/avif"),
            _ => {}
        }
    }
    None
}

fn sniff_file_mime(path: &std::path::Path) -> String {
    let guessed = guess_mime(path);
    if guessed != "application/octet-stream" {
        return guessed.to_owned();
    }
    if let Ok(mut file) = std::fs::File::open(path) {
        use std::io::Read;
        let mut header = [0u8; 16];
        if let Ok(n) = file.read(&mut header)
            && let Some(mime) = sniff_image_mime_from_header(&header[..n])
        {
            return mime.to_owned();
        }
    }
    guessed.to_owned()
}

fn stage_local_file(state: &mut BridgeState, entry: StagedAttachment) -> Value {
    let raw_name = entry
        .path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let mime = entry.mime.clone();
    let name = if entry.path.extension().is_none() && mime_extension(&mime).is_some() {
        sanitize_attachment_filename(raw_name, &mime)
    } else {
        raw_name.to_owned()
    };
    let uri = format!("local-attachment:{}", random_uuid());
    state.staged_attachments.insert(uri.clone(), entry);
    json!({ "uri": uri, "name": name, "mime": mime })
}

struct FallbackPastedPath {
    path: String,
    is_directory: bool,
}

struct CollectedPastedAttachments {
    staged: Vec<StagedAttachment>,
    fallback_paths: Vec<FallbackPastedPath>,
    truncated: bool,
}

fn is_raster_image_mime(mime: &str) -> bool {
    let lower = mime.trim().to_ascii_lowercase();
    lower.starts_with("image/") && lower != "image/svg+xml"
}

/// Pasted bytes are written to a private temporary file; copied files are staged in place.
/// When `imageOnlyUris` is true, non-image files, directories, empty files, and images exceeding
/// `imageMaxBytes` are returned in `fallback_paths` instead of failing with `attachment_too_large`.
fn collect_pasted_attachments_classified(
    args: &Value,
) -> Result<CollectedPastedAttachments, &'static str> {
    let image_only_uris = args
        .get("imageOnlyUris")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let classify_uris = args
        .get("classifyUris")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let uri_max_bytes = args
        .get("imageMaxBytes")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .map(|v| v.min(RESOURCE_BINARY_LIMIT as u64))
        .unwrap_or(RESOURCE_BINARY_LIMIT as u64);
    let file_uri_max_bytes = args
        .get("fileMaxBytes")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .map(|v| v.min(PROMPT_ATTACHMENT_UPLOAD_LIMIT))
        .unwrap_or(RESOURCE_BINARY_LIMIT as u64);

    let max_count = parse_attachment_max_count(args);
    let mut staged = Vec::new();
    let mut fallback_paths = Vec::new();
    let mut truncated = false;
    let cleanup_all = |items: &[StagedAttachment]| {
        for item in items {
            cleanup_staged_temp(item);
        }
    };
    for file in args
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if staged.len() >= max_count {
            truncated = true;
            break;
        }
        let encoded = file.get("base64").and_then(Value::as_str).unwrap_or("");
        let bytes = match STANDARD.decode(encoded) {
            Ok(b) => b,
            Err(_) => {
                cleanup_all(&staged);
                return Err("attachment_read_failed");
            }
        };
        if bytes.is_empty() || bytes.len() > RESOURCE_BINARY_LIMIT {
            cleanup_all(&staged);
            return Err("attachment_too_large");
        }
        let explicit_mime = file
            .get("mime")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| is_valid_mime(m))
            .map(str::to_owned);
        let raw_name = file.get("name").and_then(Value::as_str).unwrap_or("");
        let fallback_mime = explicit_mime
            .as_deref()
            .unwrap_or_else(|| guess_mime(std::path::Path::new(raw_name)));
        let name = sanitize_attachment_filename(raw_name, fallback_mime);
        let mime = explicit_mime.unwrap_or_else(|| guess_mime(std::path::Path::new(&name)).to_owned());
        let directory = staged_attachments_dir().join(random_uuid());
        if std::fs::create_dir_all(&directory).is_err() {
            cleanup_all(&staged);
            return Err("attachment_write_failed");
        }
        let path = directory.join(&name);
        if std::fs::write(&path, &bytes).is_err() {
            let _ = std::fs::remove_dir_all(&directory);
            cleanup_all(&staged);
            return Err("attachment_write_failed");
        }
        staged.push(StagedAttachment {
            path,
            mime,
            temp_dir: Some(directory),
        });
    }
    for uri in args
        .get("uris")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let path = uri
            .as_str()
            .and_then(|u| url::Url::parse(u).ok())
            .and_then(|u| u.to_file_path().ok());
        let Some(path) = path else {
            continue;
        };
        if image_only_uris {
            if path.is_dir() {
                fallback_paths.push(FallbackPastedPath {
                    path: path.to_string_lossy().into_owned(),
                    is_directory: true,
                });
                continue;
            }
            if !path.is_file() {
                fallback_paths.push(FallbackPastedPath {
                    path: path.to_string_lossy().into_owned(),
                    is_directory: false,
                });
                continue;
            }
            let meta = match std::fs::metadata(&path) {
                Ok(m) => m,
                Err(_) => {
                    fallback_paths.push(FallbackPastedPath {
                        path: path.to_string_lossy().into_owned(),
                        is_directory: false,
                    });
                    continue;
                }
            };
            let mime = sniff_file_mime(&path);
            if !is_raster_image_mime(&mime)
                || meta.len() == 0
                || meta.len() > uri_max_bytes
            {
                fallback_paths.push(FallbackPastedPath {
                    path: path.to_string_lossy().into_owned(),
                    is_directory: false,
                });
                continue;
            }
            if staged.len() >= max_count {
                truncated = true;
                continue;
            }
            staged.push(StagedAttachment {
                path,
                mime,
                temp_dir: None,
            });
            continue;
        }
        if path.is_dir() {
            if classify_uris {
                fallback_paths.push(FallbackPastedPath {
                    path: path.to_string_lossy().into_owned(),
                    is_directory: true,
                });
            }
            continue;
        }
        if staged.len() >= max_count {
            truncated = true;
            break;
        }
        if path.is_file() {
            let meta = match std::fs::metadata(&path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() == 0 {
                cleanup_all(&staged);
                return Err("attachment_empty");
            }
            if meta.len() > file_uri_max_bytes {
                cleanup_all(&staged);
                return Err("attachment_too_large");
            }
            let mime = sniff_file_mime(&path);
            staged.push(StagedAttachment {
                path,
                mime,
                temp_dir: None,
            });
        }
    }
    Ok(CollectedPastedAttachments {
        staged,
        fallback_paths,
        truncated,
    })
}

#[cfg(test)]
fn collect_pasted_attachments(args: &Value) -> Result<Vec<StagedAttachment>, &'static str> {
    collect_pasted_attachments_classified(args).map(|c| c.staged)
}

async fn upload_contact_attachment(
    conn: &SavedConnection,
    tunnel: Option<RelayTunnel>,
    assistant_id: &str,
    generation: u64,
    entry: &StagedAttachment,
) -> Result<Value, &'static str> {
    let read_path = entry.path.clone();
    let bytes = tokio::task::spawn_blocking(move || {
        let meta = std::fs::metadata(&read_path).map_err(|_| "attachment_read_failed")?;
        if meta.len() == 0 || meta.len() > RESOURCE_BINARY_LIMIT as u64 {
            return Err("attachment_too_large");
        }
        std::fs::read(&read_path).map_err(|_| "attachment_read_failed")
    })
    .await
    .map_err(|_| "attachment_read_failed")??;

    if bytes.is_empty() || bytes.len() > RESOURCE_BINARY_LIMIT {
        return Err("attachment_too_large");
    }
    let name = entry
        .path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| sanitize_attachment_filename(s, &entry.mime))
        .unwrap_or_else(|| sanitize_attachment_filename("attachment", &entry.mime));
    let mime = if is_valid_mime(&entry.mime) {
        entry.mime.clone()
    } else {
        guess_mime(&entry.path).to_owned()
    };
    let size = bytes.len();
    let digest = sha256_hex(&bytes);
    let upload_id = random_uuid();
    let path = format!(
        "/api/yuri/assistants/{}/contact/attachments/{}?generation={}",
        encode_uri_component(assistant_id),
        encode_uri_component(&upload_id),
        generation
    );
    let mut extra = HashMap::new();
    extra.insert(
        "accept".into(),
        "application/vnd.yuri.contact-upload+json".into(),
    );
    extra.insert("content-type".into(), mime.clone());
    extra.insert("x-content-sha256".into(), digest.clone());
    extra.insert("x-content-size".into(), size.to_string());
    extra.insert("x-attachment-filename".into(), encode_uri_component(&name));
    let (status, ct, resp_bytes) = perform_http_bytes(
        conn,
        tunnel,
        &path,
        "PUT",
        Some(bytes),
        extra,
        120,
    )
    .await
    .map_err(|_| "attachment_upload_failed")?;
    if status != 201 && status != 200 {
        return Err("attachment_upload_failed");
    }
    let decoded = decode_response_body(&ct, &resp_bytes);
    let is_file = decoded.get("type").and_then(Value::as_str) == Some("file");
    let has_id = decoded
        .get("attachmentID")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    let resp_sha = decoded.get("sha256").and_then(Value::as_str).unwrap_or("");
    let resp_size = decoded.get("size").and_then(Value::as_u64).unwrap_or(0) as usize;
    let resp_gen = decoded.get("generation").and_then(Value::as_u64);
    if !is_file || !has_id || resp_sha != digest || resp_size != size || resp_gen != Some(generation) {
        return Err("attachment_upload_failed");
    }
    Ok(decoded)
}

pub fn register(
    host: &HostChannel,
    rt: Handle,
    local_server: Arc<LocalServerManager>,
    ssh_manager: Arc<SshManager>,
    remote_desktop_host: Arc<RemoteDesktopHost>,
    client_metadata: crate::ota::DesktopClientMetadata,
) {
    let state = Arc::new(Mutex::new(BridgeState::new(rt.clone())));

    {
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let srv = Arc::clone(&local_server);
        let host_notify = host.clone();
        ssh_manager.set_credentials_refreshed_handler(Arc::new(move |cfg, local_url, token| {
            let (old_tunnels, has_pending) = {
                let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                let old = match guard.store.upsert_ssh(
                    &cfg.id,
                    cfg.label.clone(),
                    local_url.to_owned(),
                    token.to_owned(),
                    false,
                ) {
                    Ok((conn, _, credentials_changed)) if credentials_changed => {
                        guard.stop_streams_for_host(&conn.id)
                    }
                    _ => Vec::new(),
                };
                let pending = !guard.store.pending_retirements().is_empty();
                (old, pending)
            };
            if !old_tunnels.is_empty() {
                close_tunnels(&rt_clone, old_tunnels);
            }
            srv.notify_hosts_changed();
            if has_pending {
                let _ = host_notify.send("authorization.cache.pending", json!({}));
            }
        }));
    }

    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let srv = Arc::clone(&local_server);
        let host_notify = host.clone();
        ssh_manager.set_unexpected_exit_handler(Arc::new(move |host_id| {
            spawn_ssh_auto_reconnect(
                Arc::clone(&ssh),
                Arc::clone(&st),
                rt_clone.clone(),
                Arc::clone(&srv),
                host_notify.clone(),
                host_id,
                false,
            );
        }));
    }

    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let srv = Arc::clone(&local_server);
        let host_notify = host.clone();
        crate::system_resume::install(
            rt.clone(),
            Arc::new(move |reason| {
                handle_system_resume(reason, &ssh, &st, &rt_clone, &srv, &host_notify);
            }),
        );
    }

    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let st_stream = Arc::clone(&state);
        local_server.set_relay_stream_handler(
            rt.clone(),
            Arc::new(move |id: String, input: Value| {
                let st = Arc::clone(&st_stream);
                Box::pin(async move {
                    let (conn, tunnel) = {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        let conn = guard.store.get(&id).cloned()
                            .ok_or_else(|| ("host_unavailable".to_owned(), 404))?;
                        let relay = conn.relay.as_ref().filter(|r| {
                            conn.ssh_host_id.is_none() && !r.server_id.is_empty()
                                && input["serverId"] == r.server_id
                                && input["authorizationId"] == json!(conn.authorization_id)
                                && input["transportId"] == json!(conn.transport_id)
                        }).ok_or_else(|| ("stale_host".to_owned(), 409))?;
                        if conn.token.is_empty() {
                            return Err(("remote_authorization_required".to_owned(), 401));
                        }
                        let tunnel = guard.tunnel_for(relay);
                        (conn, tunnel)
                    };
                    relay_host_stream_open(&conn, tunnel, &input).await
                })
            }),
        );
        local_server.set_host_rpc_handler(
            rt.clone(),
            Arc::new(move |id: String, input: Value| {
                let ssh = Arc::clone(&ssh);
                let st = Arc::clone(&st);
                let rt_clone = rt_clone.clone();
                Box::pin(async move {
                    if input["method"] == "relayRequest" {
                        let (conn, tunnel) = {
                            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                            let conn = guard.store.get(&id).cloned()
                                .ok_or_else(|| ("host_unavailable".to_owned(), 404))?;
                            let relay = conn.relay.as_ref().filter(|r| {
                                conn.ssh_host_id.is_none() && !r.server_id.is_empty()
                                    && input["serverId"] == r.server_id
                                    && input["authorizationId"] == json!(conn.authorization_id)
                                    && input["transportId"] == json!(conn.transport_id)
                            }).ok_or_else(|| ("stale_host".to_owned(), 409))?;
                            if conn.token.is_empty() {
                                return Err(("remote_authorization_required".to_owned(), 401));
                            }
                            let tunnel = guard.tunnel_for(relay);
                            (conn, tunnel)
                        };
                        return relay_host_request(&conn, tunnel, &input).await;
                    }
                    let conn_id = format!("ssh:{id}");
                    let mut candidate_tokens: Vec<String> = Vec::new();
                    if let Some(stored) = {
                        let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard
                            .store
                            .get(&conn_id)
                            .map(|c| c.token.clone())
                            .filter(|t| !t.is_empty())
                    } {
                        candidate_tokens.push(stored);
                    }
                    for legacy in lookup_legacy_ssh_tokens(&id) {
                        if !candidate_tokens.contains(&legacy) {
                            candidate_tokens.push(legacy);
                        }
                    }

                    if let Some(active_url) = ssh.active_connected_url(&id) {
                        return Ok(json!({ "baseUrl": active_url, "token": candidate_tokens.into_iter().next().unwrap_or_default() }));
                    }

                    let (cfg, local_url, token, remote_version) = ssh
                        .establish_tunnel(&id, None, &candidate_tokens)
                        .await
                        .map_err(|err| match err.as_str() {
                            "auth_required" | "unlock_failed" => {
                                ("remote_authorization_required".to_owned(), 401u16)
                            }
                            "ssh_host_not_found" => ("host_unavailable".to_owned(), 404u16),
                            _ => ("remote_ssh_unavailable".to_owned(), 503u16),
                        })?;

                    let store_res = {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        match guard.store.upsert_ssh(
                            &cfg.id,
                            cfg.label.clone(),
                            local_url.clone(),
                            token.clone(),
                            false,
                        ) {
                            Ok((conn, _scope, credentials_changed)) => {
                                let old = if credentials_changed {
                                    guard.stop_streams_for_host(&conn.id)
                                } else {
                                    Vec::new()
                                };
                                Ok((conn, old))
                            }
                            Err(e) => Err(e),
                        }
                    };

                    match store_res {
                        Ok((conn, old_tunnels)) => {
                            if !old_tunnels.is_empty() {
                                close_tunnels(&rt_clone, old_tunnels);
                            }
                            let _ = ssh.mark_connected(&id, &local_url, &conn.id, remote_version);
                            Ok(json!({ "baseUrl": local_url, "token": token }))
                        }
                        Err(_) => {
                            let _ = ssh.disconnect(&id);
                            Err(("host_unavailable".to_owned(), 503u16))
                        }
                    }
                })
            }),
        );
    }

    // ---- Authorization cache cleanup (matches authorization-cache-cleanup.ts strict string tickets) ----
    {
        let st = Arc::clone(&state);
        host.handle("authorization.cache.ready", move |call| {
            let guard = st.lock().unwrap_or_else(|e| e.into_inner());
            let tickets: Vec<String> = guard
                .store
                .pending_retirements()
                .iter()
                .map(|r| r.ticket.clone())
                .collect();
            call.resolve(json!({
                "owner": guard.cleanup_owner,
                "tickets": tickets,
            }));
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("authorization.cache.list", move |call| {
            let guard = st.lock().unwrap_or_else(|e| e.into_inner());
            let tickets: Vec<String> = guard
                .store
                .pending_retirements()
                .iter()
                .map(|r| r.ticket.clone())
                .collect();
            call.resolve(json!(tickets));
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("authorization.cache.claim", move |call| {
            let ticket = call
                .data()
                .get("ticket")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let guard = st.lock().unwrap_or_else(|e| e.into_inner());
            match guard.store.claim_retirement(&ticket) {
                Some((connection_id, authorization_id)) => call.resolve(json!({
                    "connectionID": connection_id,
                    "authorizationID": authorization_id,
                })),
                None => call.reject("authorization_cache_ticket_not_found"),
            }
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("authorization.cache.ack", move |call| {
            let ticket = call
                .data()
                .get("ticket")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
            match guard.store.ack_retirement_ticket(&ticket) {
                Ok(()) => call.resolve(json!(true)),
                Err(e) => call.reject(e),
            }
        });
    }
    host.handle("authorization.cache.retry", |call| {
        call.resolve(json!(true));
    });

    // ---- Draft storage (dispatched onto blocking pool outside BridgeState lock) ----
    {
        let drafts = state.lock().unwrap_or_else(|e| e.into_inner()).drafts.clone();
        handle_async(host, "draftStorage.read", rt.clone(), move |call| {
            let drafts = drafts.clone();
            async move {
                let key = call
                    .data()
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let res = tokio::task::spawn_blocking(move || drafts.read(&key))
                    .await
                    .ok()
                    .flatten();
                match res {
                    Some(val) => call.resolve(Value::String(val)),
                    None => call.resolve(Value::Null),
                }
            }
        });
    }
    {
        let drafts = state.lock().unwrap_or_else(|e| e.into_inner()).drafts.clone();
        handle_async(host, "draftStorage.write", rt.clone(), move |call| {
            let drafts = drafts.clone();
            async move {
                let data = call.data().clone();
                let key = data
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let val = data.get("value").and_then(Value::as_str).map(str::to_owned);
                match tokio::task::spawn_blocking(move || drafts.write(&key, val.as_deref())).await
                {
                    Ok(Ok(())) => call.resolve(json!(true)),
                    Ok(Err(e)) => call.reject(e),
                    Err(e) => call.reject(format!("draft_write_join: {e}")),
                }
            }
        });
    }

    // ---- Connection management ----
    {
        let st = Arc::clone(&state);
        host.handle("connection.list", move |call| {
            let guard = st.lock().unwrap();
            call.resolve(guard.store.snapshot());
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("connection.editor", move |call| {
            let id = call.data().get("id").and_then(Value::as_str).unwrap_or("");
            let guard = st.lock().unwrap();
            match guard.store.editor(id) {
                Ok(v) => call.resolve(v),
                Err(e) => call.reject(e),
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "connection.rename", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let data = call.data().clone();
                let id = data.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let label = data.get("label").and_then(Value::as_str).unwrap_or("").to_owned();
                let res = tokio::task::spawn_blocking(move || {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.store.rename(&id, &label).map(|()| guard.store.snapshot())
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok(snap) => call.resolve(snap),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "connection.edit", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let data = call.data().clone();
                let id = data.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let label = data.get("label").and_then(Value::as_str).map(str::to_owned);
                let url = data.get("url").and_then(Value::as_str).map(str::to_owned);
                let res = tokio::task::spawn_blocking(move || {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .store
                        .edit(&id, label.as_deref(), url.as_deref())
                        .map(|()| guard.store.snapshot())
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok(snap) => call.resolve(snap),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        let rt_warmup = rt.clone();
        handle_async(host, "connection.activate", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            let rt_warmup = rt_warmup.clone();
            async move {
                let id = call
                    .data()
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let res = tokio::task::spawn_blocking(move || {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.store.activate(&id).map(|(conn, scope)| {
                        let warmup_tunnel = if conn.ssh_host_id.is_none() {
                            conn.relay.as_ref().map(|r| guard.tunnel_for(r))
                        } else {
                            None
                        };
                        (
                            json!({
                                "connection": conn.public_value(),
                                "runtimeScope": scope,
                                "snapshot": guard.store.snapshot(),
                            }),
                            warmup_tunnel,
                        )
                    })
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok((payload, warmup_tunnel)) => {
                        if let Some(tunnel) = warmup_tunnel {
                            tunnel.warmup(&rt_warmup);
                        }
                        call.resolve(payload);
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "connection.select", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let id = call.data().get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let res = tokio::task::spawn_blocking(move || {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    let voice_inv = guard.voice_invalidator.clone();
                    guard
                        .store
                        .select(&id)
                        .map(|_| (guard.store.snapshot(), voice_inv))
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok((snap, voice_inv)) => {
                        if let Some(inv) = voice_inv {
                            inv.invalidate_all();
                        }
                        call.resolve(snap);
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        handle_async(host, "connection.disconnect", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            async move {
                let id = call
                    .data()
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let res = tokio::task::spawn_blocking(move || {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    let voice_inv = guard.voice_invalidator.clone();
                    guard.store.disconnect(id.as_deref()).map(|target| {
                        let old = match target {
                            Some(ref hid) => guard.stop_streams_for_host(hid),
                            None => Vec::new(),
                        };
                        (guard.store.snapshot(), old, voice_inv)
                    })
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok((snap, old, voice_inv)) => {
                        if !old.is_empty() {
                            close_tunnels(&rt_clone, old);
                        }
                        if let Some(inv) = voice_inv {
                            inv.invalidate_all();
                        }
                        call.resolve(snap);
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        handle_async(host, "connection.remove", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            async move {
                let id = call.data().get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let res = tokio::task::spawn_blocking(move || {
                    let result = {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        match guard.store.remove(&id) {
                            Ok(_) => {
                                let old = guard.stop_streams_for_host(&id);
                                let disk_root = guard.image_cache.disk_config().0;
                                Ok((guard.store.snapshot(), old, disk_root))
                            }
                            Err(e) => Err(e),
                        }
                    };
                    if let Ok((snap, old, disk_root)) = result {
                        DesktopImageCache::remove_host_on_disk(&disk_root, &id);
                        Ok((snap, old))
                    } else {
                        result.map(|(snap, old, _)| (snap, old))
                    }
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok((snap, old)) => {
                        if !old.is_empty() {
                            close_tunnels(&rt_clone, old);
                        }
                        call.resolve(snap);
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "connection.connect", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let editing_id = args.get("id").and_then(Value::as_str).map(str::to_owned);
                let pairing = args
                    .get("pairingLink")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let mut label = args
                    .get("label")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let mut token = args
                    .get("token")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let url_str: String;
                let mut relay_cfg: Option<RelayConfiguration> = None;
                let mut pairing_tunnel: Option<RelayTunnel> = None;

                if !pairing.is_empty() {
                    let parsed = match Url::parse(&pairing) {
                        Ok(u) if u.scheme() == "yuri" && u.host_str() == Some("connect") => u,
                        _ => {
                            call.reject("invalid_pairing");
                            return;
                        }
                    };
                    let mut p_val = None;
                    for (k, v) in parsed.query_pairs() {
                        if k == "p" {
                            p_val = Some(v.into_owned());
                        }
                    }
                    let Some(encoded) = p_val else {
                        call.reject("invalid_pairing");
                        return;
                    };
                    let Ok(raw_bytes) = URL_SAFE_NO_PAD.decode(encoded.trim_end_matches('='))
                    else {
                        call.reject("invalid_pairing");
                        return;
                    };
                    let Ok(payload) = serde_json::from_slice::<Value>(&raw_bytes) else {
                        call.reject("invalid_pairing");
                        return;
                    };
                    let Some(candidates) = payload.get("candidates").and_then(Value::as_array)
                    else {
                        call.reject("invalid_pairing");
                        return;
                    };
                    let pairing_id = payload
                        .get("pairingId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let secret = payload.get("secret").and_then(Value::as_str).unwrap_or("");
                    if pairing_id.is_empty() || secret.is_empty() {
                        call.reject("invalid_pairing");
                        return;
                    }

                    // Try direct candidates first, then relay
                    let mut ordered = candidates.clone();
                    ordered.sort_by_key(|c| {
                        let is_relay = c.get("type").and_then(Value::as_str) == Some("relay");
                        let prio = c.get("priority").and_then(Value::as_i64).unwrap_or(100);
                        (if is_relay { 1 } else { 0 }, prio)
                    });

                    let mut chosen: Option<(SavedConnection, Option<RelayTunnel>)> = None;
                    for cand in ordered {
                        let ctype = cand.get("type").and_then(Value::as_str).unwrap_or("");
                        if ctype == "relay" {
                            let Some(rurl) = cand.get("relayUrl").and_then(Value::as_str) else {
                                continue;
                            };
                            let Some(sid) = cand.get("serverId").and_then(Value::as_str) else {
                                continue;
                            };
                            let Ok(jwk) = serde_json::from_value::<HashMap<String, String>>(
                                cand.get("hostEncPubJwk").cloned().unwrap_or(Value::Null),
                            ) else {
                                continue;
                            };
                            let Ok(canon) = RelayConfiguration::canonical_address(rurl) else {
                                continue;
                            };
                            let cfg = RelayConfiguration {
                                relay_url: canon,
                                server_id: sid.to_owned(),
                                host_enc_pub_jwk: jwk,
                            };
                            let tunnel = RelayTunnel::new(cfg.clone());
                            let tmp = SavedConnection {
                                id: String::new(),
                                label: String::new(),
                                url: "https://relay.invalid".to_owned(),
                                token: String::new(),
                                last_used_at: 0.0,
                                relay: Some(cfg),
                                ssh_host_id: None,
                                editor_version: None,
                                authorization_id: None,
                                transport_id: None,
                            };
                            if let Ok((st_code, _, _)) = perform_http(
                                &tmp,
                                Some(tunnel.clone()),
                                "/health",
                                "GET",
                                None,
                                HashMap::new(),
                                8,
                            )
                            .await
                                && (st_code == 200 || st_code == 403)
                            {
                                chosen = Some((tmp, Some(tunnel)));
                                break;
                            }
                            tunnel.close().await;
                        } else if ctype == "lan" || ctype == "tunnel" {
                            let Some(addr) = cand.get("url").and_then(Value::as_str) else {
                                continue;
                            };
                            let Ok(origin) = canonical_origin(addr) else {
                                continue;
                            };
                            let tmp = SavedConnection {
                                id: String::new(),
                                label: String::new(),
                                url: origin,
                                token: String::new(),
                                last_used_at: 0.0,
                                relay: None,
                                ssh_host_id: None,
                                editor_version: None,
                                authorization_id: None,
                                transport_id: None,
                            };
                            if let Ok((200, _, _)) =
                                perform_http(&tmp, None, "/health", "GET", None, HashMap::new(), 5)
                                    .await
                            {
                                chosen = Some((tmp, None));
                                break;
                            }
                        }
                    }

                    let Some((tmp, tunnel)) = chosen else {
                        call.reject("pairing_unreachable");
                        return;
                    };
                    url_str = tmp.url.clone();
                    relay_cfg = tmp.relay.clone();
                    pairing_tunnel = tunnel;

                    let redeem_body = json!({
                        "pairingId": pairing_id,
                        "secret": secret,
                        "clientKind": "desktop",
                        "clientLabel": format!("Yuri Native {}", platform_name()),
                        "deviceName": format!("Yuri Native {}", platform_name()),
                        "devicePlatform": platform_name(),
                        "dedupeKey": format!("yuri-nsh-desktop-{}", platform_name()),
                        "appVersion": "0.1.0",
                    });
                    match perform_http(
                        &tmp,
                        pairing_tunnel.clone(),
                        "/api/client-auth/pairing/redeem",
                        "POST",
                        Some(&redeem_body),
                        HashMap::new(),
                        15,
                    )
                    .await
                    {
                        Ok((410, _, _)) => {
                            if let Some(t) = pairing_tunnel {
                                t.close().await;
                            }
                            call.reject("pairing_expired");
                            return;
                        }
                        Ok((200, ct, bytes)) => {
                            let body = decode_response_body(&ct, &bytes);
                            let Some(cred) = body.get("clientToken").and_then(Value::as_str) else {
                                call.reject("pairing_failed");
                                return;
                            };
                            token = cred.to_owned();
                            if label.is_empty() {
                                label = payload
                                    .get("label")
                                    .and_then(Value::as_str)
                                    .or_else(|| {
                                        body.get("server")
                                            .and_then(|s| s.get("label"))
                                            .and_then(Value::as_str)
                                    })
                                    .unwrap_or("")
                                    .trim()
                                    .to_owned();
                            }
                        }
                        _ => {
                            if let Some(t) = pairing_tunnel {
                                t.close().await;
                            }
                            call.reject("pairing_failed");
                            return;
                        }
                    }
                } else {
                    let raw_url = args.get("url").and_then(Value::as_str).unwrap_or("");
                    match canonical_origin(raw_url) {
                        Ok(o) => url_str = o,
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                    if let Some(password) = args
                        .get("password")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                    {
                        let tmp = SavedConnection {
                            id: String::new(),
                            label: String::new(),
                            url: url_str.clone(),
                            token: String::new(),
                            last_used_at: 0.0,
                            relay: None,
                            ssh_host_id: None,
                            editor_version: None,
                            authorization_id: None,
                            transport_id: None,
                        };
                        let login_body = json!({
                            "password": password,
                            "issueClientToken": true,
                            "trustDevice": true,
                            "clientKind": "desktop",
                            "clientLabel": format!("Yuri Native {}", platform_name()),
                            "devicePlatform": platform_name(),
                            "dedupeKey": format!("yuri-nsh-desktop-{}", platform_name()),
                            "appVersion": "0.1.0",
                        });
                        match perform_http(
                            &tmp,
                            None,
                            "/auth/session",
                            "POST",
                            Some(&login_body),
                            HashMap::new(),
                            15,
                        )
                        .await
                        {
                            Ok((200, ct, bytes)) => {
                                let body = decode_response_body(&ct, &bytes);
                                if let Some(cred) = body.get("clientToken").and_then(Value::as_str)
                                {
                                    token = cred.to_owned();
                                } else {
                                    call.reject("unlock_failed");
                                    return;
                                }
                            }
                            _ => {
                                call.reject("unlock_failed");
                                return;
                            }
                        }
                    }
                }

                let verify_conn = SavedConnection {
                    id: String::new(),
                    label: label.clone(),
                    url: url_str.clone(),
                    token: token.clone(),
                    last_used_at: 0.0,
                    relay: relay_cfg.clone(),
                    ssh_host_id: None,
                    editor_version: None,
                    authorization_id: None,
                    transport_id: None,
                };
                match perform_http(
                    &verify_conn,
                    pairing_tunnel.clone(),
                    "/api/config/settings",
                    "GET",
                    None,
                    HashMap::new(),
                    15,
                )
                .await
                {
                    Ok((401 | 403, _, _)) => {
                        if let Some(t) = pairing_tunnel {
                            t.close().await;
                        }
                        call.reject("auth_required");
                        return;
                    }
                    Ok((200, _, _)) => {}
                    _ => {
                        if let Some(t) = pairing_tunnel {
                            t.close().await;
                        }
                        call.reject("host_unavailable");
                        return;
                    }
                }

                if let Some(t) = pairing_tunnel {
                    t.close().await;
                }

                let old_tunnels = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    let res = if let Some(eid) = editing_id {
                        guard
                            .store
                            .replace(&eid, url_str, token, label, relay_cfg)
                            .map(|()| eid)
                    } else {
                        guard
                            .store
                            .save(url_str, token, label, relay_cfg)
                            .map(|saved| saved.id)
                    };
                    match res {
                        Ok(saved_id) => {
                            let old = guard.stop_streams_for_host(&saved_id);
                            let mut snap = guard.store.snapshot();
                            if let Some(obj) = snap.as_object_mut() {
                                obj.insert("runtimeInvalidated".into(), json!(true));
                            }
                            call.resolve(snap);
                            old
                        }
                        Err(e) => {
                            call.reject(e);
                            Vec::new()
                        }
                    }
                };
                for t in old_tunnels {
                    t.close().await;
                }
            }
        });
    }

    // ---- Runtime HTTP requests ----
    {
        let st = Arc::clone(&state);
        handle_async(host, "runtime.request", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let path = args.get("path").and_then(Value::as_str).unwrap_or("");
                let method = args
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("GET")
                    .to_ascii_uppercase();
                let expected = args.get("expectedHost");
                let body = args.get("body");
                let raw = args.get("raw").and_then(Value::as_bool).unwrap_or(false);

                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.store.verify_scope(expected, method != "GET" || raw) {
                        Ok(c) => {
                            let t = c.relay.as_ref().map(|r| guard.tunnel_for(r));
                            (c, t)
                        }
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };

                if raw {
                    let mut extra = HashMap::new();
                    if let Some(hdrs) = args.get("headers").and_then(Value::as_object) {
                        for (k, v) in hdrs {
                            if let Some(s) = v.as_str() {
                                let name = k.to_ascii_lowercase();
                                if matches!(
                                    name.as_str(),
                                    "accept"
                                        | "content-type"
                                        | "x-opencode-directory"
                                        | "x-opencode-workspace"
                                        | "x-yuri-gui-revision"
                                ) && !s.contains('\r')
                                    && !s.contains('\n')
                                    && !s.contains('\0')
                                {
                                    extra.insert(name, s.to_owned());
                                }
                            }
                        }
                    }
                    let body_bytes = if let Some(text) = args.get("bodyText").and_then(Value::as_str)
                    {
                        Some(text.as_bytes().to_vec())
                    } else if let Some(b) = body {
                        extra
                            .entry("content-type".into())
                            .or_insert_with(|| "application/json".into());
                        serde_json::to_vec(b).ok()
                    } else {
                        None
                    };
                    let routed;
                    let generation = if let Some(target) = args.get("remoteTarget") {
                        let Ok((prefix, headers)) = remote_headers_and_prefix(target) else {
                            call.reject("invalid_remote_target");
                            return;
                        };
                        let Some(generation) = target["scopeGeneration"].as_str().filter(|v| !v.trim().is_empty()) else {
                            call.reject("invalid_remote_target");
                            return;
                        };
                        extra.extend(headers);
                        routed = format!("{prefix}{path}");
                        Some(generation)
                    } else {
                        routed = path.to_owned();
                        None
                    };
                    match perform_http_raw(&conn, tunnel, &routed, &method, body_bytes, extra, 60)
                        .await
                    {
                        Ok((status, ct, resp_headers, bytes)) => {
                            if generation.is_some() && resp_headers.get("x-yuri-target-scope-generation").map(String::as_str) != generation {
                                call.reject("stale_host");
                                return;
                            }
                            let mut allowed_headers = serde_json::Map::new();
                            for key in [
                                "x-yuri-file-exists",
                                "x-yuri-gui-revision",
                                "x-yuri-gui-code",
                            ] {
                                if let Some(val) = resp_headers.get(key) {
                                    allowed_headers.insert(key.into(), Value::String(val.clone()));
                                }
                            }
                            let clean_mime = ct.replace(['\r', '\n', '\0'], "");
                            call.resolve(json!({
                                "status": status,
                                "mime": if clean_mime.is_empty() { "application/octet-stream" } else { clean_mime.as_str() },
                                "base64": STANDARD.encode(&bytes),
                                "headers": allowed_headers,
                            }));
                        }
                        Err(e) => call.reject(e),
                    }
                    return;
                }

                match perform_http(&conn, tunnel, path, &method, body, HashMap::new(), 60).await {
                    Ok((status, ct, bytes)) => {
                        let skip_speech_invalidate = method == "PUT"
                            && matches!(path, "/api/voice/settings" | "/api/voice/volcengine")
                            && is_speech_rate_only_body(body);
                        if (200..300).contains(&status)
                            && !skip_speech_invalidate
                            && ((method == "PUT"
                                && (matches!(path, "/api/voice/settings" | "/api/voice/volcengine")
                                    || path.starts_with("/api/voice/asr-plugins/")))
                                || (method == "POST"
                                    && (path == "/api/voice/asr-plugins/reload"
                                        || path.starts_with("/api/rpc/yuri.asr/"))))
                        {
                            let inv = {
                                let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                                guard.voice_invalidator.clone()
                            };
                            if let Some(inv) = inv {
                                inv.invalidate_speech();
                            }
                        }
                        let decoded = decode_response_body(&ct, &bytes);
                        call.resolve(json!({ "status": status, "body": decoded }));
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }

    // ---- Remote Hub proxy requests ----
    {
        let st = Arc::clone(&state);
        handle_async(host, "runtime.remoteRequest", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let path = args.get("path").and_then(Value::as_str).unwrap_or("");
                let method = args
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("GET")
                    .to_ascii_uppercase();
                let expected = args.get("expectedHost");
                let body = args.get("body");
                let Some(remote_target) = args.get("remoteTarget") else {
                    call.reject("invalid_remote_target");
                    return;
                };
                let host_id = remote_target
                    .get("hostId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let instance_id = remote_target
                    .get("instanceId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if host_id.is_empty() || instance_id.is_empty() {
                    call.reject("invalid_remote_target");
                    return;
                }
                let proxied_path = format!(
                    "/api/hosts/{}{}",
                    percent_encoding::utf8_percent_encode(
                        host_id,
                        percent_encoding::NON_ALPHANUMERIC
                    ),
                    path
                );
                let mut extra = HashMap::new();
                extra.insert("x-yuri-target-instance".into(), instance_id.to_owned());
                if let Some(sg) = remote_target
                    .get("scopeGeneration")
                    .and_then(Value::as_str)
                {
                    extra.insert("x-yuri-target-scope-generation".into(), sg.to_owned());
                }

                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap();
                    match guard.store.verify_scope(expected, true) {
                        Ok(c) => {
                            let t = c.relay.as_ref().map(|r| guard.tunnel_for(r));
                            (c, t)
                        }
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };

                match perform_http(&conn, tunnel, &proxied_path, &method, body, extra, 60).await {
                    Ok((status, ct, bytes)) => {
                        let decoded = decode_response_body(&ct, &bytes);
                        call.resolve(json!({ "status": status, "body": decoded }));
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }

    // ---- Event streams ----
    {
        let st = Arc::clone(&state);
        let host_clone = host.clone();
        let rt_clone = rt.clone();
        host.handle("runtime.stream", move |call| {
            let args = call.data().clone();
            let path = args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let key = args
                .get("key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let expected = args.get("expectedHost").cloned().unwrap_or(Value::Null);
            let owner_id = args
                .get("ownerID")
                .and_then(Value::as_str)
                .map(str::to_owned);

            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
            let conn = match guard.store.verify_scope(Some(&expected), true) {
                Ok(c) => c,
                Err(e) => {
                    call.reject(e);
                    return;
                }
            };
            let host_id = conn.id.clone();
            let relay_key = conn.relay.as_ref().map(BridgeState::relay_key);
            let tunnel = if conn.ssh_host_id.is_some() {
                None
            } else {
                conn.relay.as_ref().map(|r| guard.tunnel_for(r))
            };
            let stream_key = (host_id.clone(), key.clone());
            if let Some(old) = guard.streams.remove(&stream_key) {
                old.handle.abort();
            }
            let handle = spawn_event_stream(
                rt_clone.clone(),
                host_clone.clone(),
                conn,
                tunnel,
                path.clone(),
                key.clone(),
                expected.clone(),
                owner_id.clone(),
            );
            guard.streams.insert(
                stream_key,
                ActiveStream {
                    owner_id,
                    host_id,
                    relay_key,
                    path,
                    key: key.clone(),
                    expected_host: expected,
                    handle,
                },
            );
            call.resolve(json!(true));
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("runtime.stop", move |call| {
            let args = call.data().clone();
            let key = args.get("key").and_then(Value::as_str).unwrap_or("");
            let req_owner = args.get("ownerID").and_then(Value::as_str);
            let req_host = args
                .get("expectedHost")
                .and_then(|v| v.get("hostID"))
                .and_then(Value::as_str);
            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rh) = req_host {
                let composite = (rh.to_owned(), key.to_owned());
                let should_remove = guard.streams.get(&composite).is_some_and(|active| {
                    match (req_owner, active.owner_id.as_deref()) {
                        (Some(ro), Some(ao)) => ro == ao,
                        _ => true,
                    }
                });
                if should_remove && let Some(old) = guard.streams.remove(&composite) {
                    old.handle.abort();
                }
            } else {
                let matching_keys: Vec<(String, String)> = guard
                    .streams
                    .iter()
                    .filter(|((_, k), active)| {
                        k == key
                            && match (req_owner, active.owner_id.as_deref()) {
                                (Some(ro), Some(ao)) => ro == ao,
                                _ => true,
                            }
                    })
                    .map(|(ck, _)| ck.clone())
                    .collect();
                for ck in matching_keys {
                    if let Some(old) = guard.streams.remove(&ck) {
                        old.handle.abort();
                    }
                }
            }
            call.resolve(json!(true));
        });
    }

    // ---- Attachments ----
    {
        let st = Arc::clone(&state);
        handle_async(host, "runtime.pickAttachment", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let expected = args.get("expectedHost");
                let assistant_id = args
                    .get("assistantID")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let contact_generation = args.get("contactGeneration").and_then(Value::as_u64);
                let target_conn = if assistant_id.is_some() || expected.is_some() {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.verify_scope_and_tunnel(expected, true) {
                        Ok(pair) => Some(pair),
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                } else {
                    None
                };
                if assistant_id.is_some() && contact_generation.is_none() {
                    call.reject("contact_attachment_generation_required");
                    return;
                }
                let kind = args
                    .get("kind")
                    .or_else(|| args.get("mode"))
                    .and_then(Value::as_str)
                    .unwrap_or("files");
                let images_only = kind == "images" || kind == "photo";
                let max_count = parse_attachment_max_count(&args);
                let paths = tokio::task::spawn_blocking(move || pick_local_files(images_only))
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();

                let truncated = paths.len() > max_count;
                let entries: Vec<StagedAttachment> = paths
                    .into_iter()
                    .take(max_count)
                    .map(|path| {
                        let mime = guess_mime(&path).to_owned();
                        StagedAttachment {
                            path,
                            mime,
                            temp_dir: None,
                        }
                    })
                    .collect();

                if entries.is_empty() {
                    call.resolve(Value::Null);
                    return;
                }

                if let (Some(aid), Some(generation), Some((conn, tunnel))) =
                    (assistant_id, contact_generation, target_conn)
                {
                    let mut uploaded = Vec::new();
                    for entry in &entries {
                        match upload_contact_attachment(&conn, tunnel.clone(), &aid, generation, entry)
                            .await
                        {
                            Ok(desc) => uploaded.push(desc),
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        }
                    }
                    if truncated {
                        call.resolve(json!({
                            "attachments": uploaded,
                            "truncated": true,
                        }));
                    } else if uploaded.len() == 1 {
                        call.resolve(uploaded.into_iter().next().unwrap_or(Value::Null));
                    } else {
                        call.resolve(Value::Array(uploaded));
                    }
                    return;
                }

                let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                let picked: Vec<Value> = entries
                    .into_iter()
                    .map(|entry| stage_local_file(&mut guard, entry))
                    .collect();
                if truncated {
                    call.resolve(json!({
                        "attachments": picked,
                        "truncated": true,
                    }));
                } else {
                    call.resolve(Value::Array(picked));
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(
            host,
            "runtime.stagePastedAttachments",
            rt.clone(),
            move |call| {
                let st = Arc::clone(&st);
                async move {
                    let args = call.data().clone();
                    let expected = args.get("expectedHost");
                    let assistant_id = args
                        .get("assistantID")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let contact_generation = args.get("contactGeneration").and_then(Value::as_u64);
                    let (conn, tunnel) = {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        match guard.verify_scope_and_tunnel(expected, true) {
                            Ok(pair) => pair,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        }
                    };
                    if assistant_id.is_some() && contact_generation.is_none() {
                        call.reject("contact_attachment_generation_required");
                        return;
                    }
                    let classify_uris = args
                        .get("classifyUris")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let collected = match tokio::task::spawn_blocking(move || {
                        collect_pasted_attachments_classified(&args)
                    })
                    .await
                    {
                        Ok(Ok(collected)) => collected,
                        Ok(Err(e)) => {
                            call.reject(e);
                            return;
                        }
                        Err(_) => {
                            call.reject("attachment_read_failed");
                            return;
                        }
                    };
                    let entries = collected.staged;
                    let fallback_paths = collected.fallback_paths;
                    let truncated = collected.truncated;
                    if entries.is_empty() && !(classify_uris && assistant_id.is_none()) {
                        call.resolve(Value::Null);
                        return;
                    }
                    if let (Some(aid), Some(generation)) = (assistant_id, contact_generation) {
                        let mut uploaded = Vec::new();
                        let mut failed: Option<&'static str> = None;
                        for entry in &entries {
                            if failed.is_none() {
                                match upload_contact_attachment(
                                    &conn,
                                    tunnel.clone(),
                                    &aid,
                                    generation,
                                    entry,
                                )
                                .await
                                {
                                    Ok(desc) => uploaded.push(desc),
                                    Err(e) => failed = Some(e),
                                }
                            }
                        }
                        let _ = tokio::task::spawn_blocking(move || {
                            for entry in &entries {
                                cleanup_staged_temp(entry);
                            }
                        })
                        .await;
                        if let Some(err) = failed {
                            call.reject(err);
                            return;
                        }
                        if truncated {
                            call.resolve(json!({
                                "attachments": uploaded,
                                "truncated": true,
                            }));
                        } else if uploaded.len() == 1 {
                            call.resolve(uploaded.into_iter().next().unwrap_or(Value::Null));
                        } else {
                            call.resolve(Value::Array(uploaded));
                        }
                        return;
                    }

                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    let staged: Vec<Value> = entries
                        .into_iter()
                        .map(|entry| stage_local_file(&mut guard, entry))
                        .collect();
                    if classify_uris {
                        let fallbacks: Vec<Value> = fallback_paths
                            .into_iter()
                            .map(|item| {
                                json!({
                                    "path": item.path,
                                    "isDirectory": item.is_directory,
                                })
                            })
                            .collect();
                        call.resolve(json!({
                            "staged": staged,
                            "fallbackPaths": fallbacks,
                            "truncated": truncated,
                        }));
                    } else if truncated {
                        call.resolve(json!({
                            "attachments": staged,
                            "truncated": true,
                        }));
                    } else {
                        call.resolve(Value::Array(staged));
                    }
                }
            },
        );
    }
    {
        let st = Arc::clone(&state);
        handle_async(
            host,
            "runtime.uploadStagedAttachment",
            rt.clone(),
            move |call| {
                let st = Arc::clone(&st);
                async move {
                    let args = call.data().clone();
                    let uri = args.get("uri").and_then(Value::as_str).unwrap_or("");
                    let expected = args.get("expectedHost");
                    let assistant_id = args
                        .get("assistantID")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let contact_generation = args.get("contactGeneration").and_then(Value::as_u64);
                    if assistant_id.is_some() && contact_generation.is_none() {
                        call.reject("contact_attachment_generation_required");
                        return;
                    }
                    let (conn, tunnel, entry) = {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        let Some(entry) = guard.staged_attachments.get(uri).cloned() else {
                            call.reject("staged_attachment_not_found");
                            return;
                        };
                        match guard.verify_scope_and_tunnel(expected, true) {
                            Ok((c, t)) => (c, t, entry),
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        }
                    };
                    if let (Some(aid), Some(generation)) = (assistant_id, contact_generation) {
                        match upload_contact_attachment(&conn, tunnel, &aid, generation, &entry).await {
                            Ok(desc) => call.resolve(desc),
                            Err(e) => call.reject(e),
                        }
                        return;
                    }
                    let read_path = entry.path.clone();
                    let raw_name = args
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            entry
                                .path
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("attachment")
                                .to_owned()
                        });
                    let raw_mime = args
                        .get("mime")
                        .and_then(Value::as_str)
                        .filter(|s| is_valid_mime(s))
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            if is_valid_mime(&entry.mime) {
                                entry.mime.clone()
                            } else {
                                guess_mime(&entry.path).to_owned()
                            }
                        });
                    let remote_target = args.get("remoteTarget").filter(|v| !v.is_null());
                    let remote_host_id = remote_target
                        .and_then(|v| v.get("hostId"))
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let is_relay = tunnel.is_some();
                    let max_upload_bytes = if is_relay {
                        RELAY_ATTACHMENT_UPLOAD_LIMIT
                    } else {
                        PROMPT_ATTACHMENT_UPLOAD_LIMIT
                    };
                    let needs_heic_transcode = is_heic_image(&raw_mime, &raw_name);
                    enum PreparedUpload {
                        StreamFile {
                            path: std::path::PathBuf,
                            size: u64,
                            digest: String,
                            name: String,
                            mime: String,
                        },
                        Bytes {
                            bytes: Vec<u8>,
                            size: u64,
                            digest: String,
                            name: String,
                            mime: String,
                        },
                    }
                    let prepared = match tokio::task::spawn_blocking(move || {
                        if !is_relay && !needs_heic_transcode {
                            let (size, digest) = hash_file_streaming(&read_path, max_upload_bytes)?;
                            return Ok(PreparedUpload::StreamFile {
                                path: read_path,
                                size,
                                digest,
                                name: raw_name,
                                mime: raw_mime,
                            });
                        }
                        let meta = std::fs::metadata(&read_path).map_err(|e| {
                            ("attachment_read_failed", format!("metadata:{:?}", e.kind()))
                        })?;
                        if meta.len() == 0 {
                            return Err(("attachment_empty", "empty_file".to_owned()));
                        }
                        if meta.len() > max_upload_bytes {
                            return Err(("attachment_too_large", format!("size:{}", meta.len())));
                        }
                        let raw_bytes = std::fs::read(&read_path).map_err(|e| {
                            ("attachment_read_failed", format!("read:{:?}", e.kind()))
                        })?;
                        let (bytes, name, mime) =
                            transcode_heic_to_jpeg_if_needed(&read_path, raw_bytes, raw_name, raw_mime);
                        if bytes.is_empty() {
                            return Err(("attachment_empty", "empty_after_transcode".to_owned()));
                        }
                        if (bytes.len() as u64) > max_upload_bytes {
                            return Err(("attachment_too_large", format!("size:{}", bytes.len())));
                        }
                        let size = bytes.len() as u64;
                        let digest = sha256_hex(&bytes);
                        Ok(PreparedUpload::Bytes {
                            bytes,
                            size,
                            digest,
                            name,
                            mime,
                        })
                    })
                    .await
                    {
                        Ok(Ok(prepared)) => prepared,
                        Ok(Err((code, detail))) => {
                            eprintln!(
                                "[attachments] uploadStagedAttachment local read failed: code={code} detail={detail} remote={} host_id={}",
                                remote_target.is_some(),
                                remote_host_id.as_deref().unwrap_or(&conn.id),
                            );
                            call.reject(code);
                            return;
                        }
                        Err(e) => {
                            eprintln!(
                                "[attachments] uploadStagedAttachment read task failed: err={e} remote={} host_id={}",
                                remote_target.is_some(),
                                remote_host_id.as_deref().unwrap_or(&conn.id),
                            );
                            call.reject("attachment_read_failed");
                            return;
                        }
                    };
                    let attachment_id = uri
                        .strip_prefix("local-attachment:")
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .unwrap_or_else(random_uuid);
                    let (size, digest, name, mime) = match &prepared {
                        PreparedUpload::StreamFile { size, digest, name, mime, .. }
                        | PreparedUpload::Bytes { size, digest, name, mime, .. } => {
                            (*size, digest.clone(), name.clone(), mime.clone())
                        }
                    };
                    let mut extra = HashMap::new();
                    let upload_path = if let Some(remote_target) = remote_target {
                        let (prefix, remote_headers) = match remote_headers_and_prefix(remote_target) {
                            Ok(pair) => pair,
                            Err(e) => {
                                eprintln!(
                                    "[attachments] uploadStagedAttachment invalid remoteTarget: code={e} host_id={}",
                                    remote_host_id.as_deref().unwrap_or(&conn.id),
                                );
                                call.reject(e);
                                return;
                            }
                        };
                        extra.extend(remote_headers);
                        format!("{prefix}/api/fs/prompt-attachments/{attachment_id}?storage=temporary")
                    } else {
                        format!("/api/fs/prompt-attachments/{attachment_id}?storage=temporary")
                    };
                    extra.insert("content-type".into(), mime.clone());
                    extra.insert("x-yuri-mime".into(), mime.clone());
                    extra.insert("x-yuri-content-length".into(), size.to_string());
                    extra.insert("x-yuri-sha256".into(), digest.clone());
                    extra.insert("x-yuri-filename".into(), encode_uri_component(&name));
                    let upload_result = match prepared {
                        PreparedUpload::StreamFile { path, size, .. } => {
                            perform_http_put_file(&conn, &upload_path, path, size, extra).await
                        }
                        PreparedUpload::Bytes { bytes, .. } => {
                            perform_http_bytes(
                                &conn,
                                tunnel,
                                &upload_path,
                                "PUT",
                                Some(bytes),
                                extra,
                                300,
                            )
                            .await
                        }
                    };
                    match upload_result
                    {
                        Ok((status, ct, resp_bytes)) if (200..300).contains(&status) => {
                            let decoded = decode_response_body(&ct, &resp_bytes);
                            let ok = decoded.get("success").and_then(Value::as_bool) == Some(true);
                            let host_path = decoded.get("path").and_then(Value::as_str).unwrap_or("");
                            let resp_sha = decoded.get("sha256").and_then(Value::as_str).unwrap_or("");
                            let resp_size = decoded.get("size").and_then(Value::as_u64).unwrap_or(0);
                            if !ok || resp_sha != digest || resp_size != size {
                                eprintln!(
                                    "[attachments] uploadStagedAttachment verification failed: status={status} ok={ok} sha_match={} size_match={} remote={} host_id={}",
                                    resp_sha == digest,
                                    resp_size == size,
                                    remote_target.is_some(),
                                    remote_host_id.as_deref().unwrap_or(&conn.id),
                                );
                                call.reject("attachment_upload_failed:verify");
                                return;
                            }
                            match file_uri_from_host_path(host_path) {
                                Ok(file_uri) => call.resolve(json!({
                                    "uri": file_uri,
                                    "name": name,
                                    "mime": mime,
                                    "size": size,
                                })),
                                Err(e) => {
                                    eprintln!(
                                        "[attachments] uploadStagedAttachment invalid host path: code={e} remote={} host_id={}",
                                        remote_target.is_some(),
                                        remote_host_id.as_deref().unwrap_or(&conn.id),
                                    );
                                    call.reject(e);
                                }
                            }
                        }
                        Ok((status, ct, resp_bytes)) => {
                            let decoded = decode_response_body(&ct, &resp_bytes);
                            let remote_code = decoded
                                .get("code")
                                .or_else(|| decoded.get("error"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            eprintln!(
                                "[attachments] uploadStagedAttachment http failed: status={status} remote_code={remote_code} remote={} host_id={}",
                                remote_target.is_some(),
                                remote_host_id.as_deref().unwrap_or(&conn.id),
                            );
                            if status == 413 || remote_code == "attachment_too_large" {
                                call.reject("attachment_too_large");
                            } else {
                                call.reject(format!("attachment_upload_failed:HTTP {status}"));
                            }
                        }
                        Err(e) => {
                            eprintln!(
                                "[attachments] uploadStagedAttachment transport failed: err={e} remote={} host_id={}",
                                remote_target.is_some(),
                                remote_host_id.as_deref().unwrap_or(&conn.id),
                            );
                            call.reject("attachment_upload_failed:network");
                        }
                    }
                }
            },
        );
    }
    {
        let st = Arc::clone(&state);
        let rt_discard = rt.clone();
        host.handle("runtime.discardStagedAttachment", move |call| {
            let uri = call
                .data()
                .get("uri")
                .and_then(Value::as_str)
                .unwrap_or("");
            let removed = st
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .staged_attachments
                .remove(uri);
            if let Some(entry) = removed
                && entry.temp_dir.is_some()
            {
                rt_discard.spawn_blocking(move || cleanup_staged_temp(&entry));
            }
            call.resolve(json!(true));
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "runtime.previewStagedAttachment", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let uri = args
                    .get("uri")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let expected = args.get("expectedHost");
                let entry = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    if expected.is_some() && guard.store.verify_scope(expected, true).is_err() {
                        call.resolve(Value::Null);
                        return;
                    }
                    guard.staged_attachments.get(&uri).cloned()
                };
                let Some(entry) = entry else {
                    call.resolve(Value::Null);
                    return;
                };
                let data_uri = tokio::task::spawn_blocking(move || {
                    let meta = std::fs::metadata(&entry.path).ok()?;
                    if meta.len() == 0 || meta.len() > RESOURCE_BINARY_LIMIT as u64 {
                        return None;
                    }
                    let bytes = std::fs::read(&entry.path).ok()?;
                    let mime = if is_valid_mime(&entry.mime) {
                        entry.mime.as_str()
                    } else {
                        guess_mime(&entry.path)
                    };
                    Some(format!("data:{mime};base64,{}", STANDARD.encode(&bytes)))
                })
                .await
                .ok()
                .flatten();
                match data_uri {
                    Some(s) => call.resolve(Value::String(s)),
                    None => call.resolve(Value::Null),
                }
            }
        });
    }
    for noop in [
        "runtime.cancelAttachment",
        "runtime.reconcileAttachment",
        "runtime.acknowledgeAttachment",
    ] {
        host.handle(noop, |call| call.resolve(json!(true)));
    }
    host.handle("runtime.pendingAttachments", |call| {
        call.resolve(json!([]));
    });

    // ---- Resources ----
    {
        let st = Arc::clone(&state);
        let rt_read = rt.clone();
        host.handle("resources.read", move |call| {
            let st_track = Arc::clone(&st);
            let st = Arc::clone(&st);
            let args = call.data().clone();
            let request_id = args
                .get("requestId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .map(str::to_owned);
            let request_id_cleanup = request_id.clone();
            let st_cleanup = Arc::clone(&st);

            let task = rt_read.spawn(async move {
                struct CleanupGuard {
                    st: Arc<Mutex<BridgeState>>,
                    request_id: Option<String>,
                }
                impl Drop for CleanupGuard {
                    fn drop(&mut self) {
                        if let Some(ref rid) = self.request_id {
                            self.st
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .resource_reads
                                .remove(rid);
                        }
                    }
                }
                let _guard = CleanupGuard {
                    st: st_cleanup,
                    request_id: request_id_cleanup,
                };

                let source = args.get("source").and_then(Value::as_object);
                let source_kind = source
                    .and_then(|s| s.get("kind"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let expected = args.get("expectedHost");
                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.store.verify_scope(expected, false) {
                        Ok(c) => {
                            let t = if c.ssh_host_id.is_some() {
                                None
                            } else {
                                c.relay.as_ref().map(|r| guard.tunnel_for(r))
                            };
                            (c, t)
                        }
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };

                // 1) Project icon -> returns "data:<mime>;base64,..."
                if source_kind == "projectIcon" {
                    let Some(src) = source else {
                        call.reject("invalid_resource_source");
                        return;
                    };
                    let pid = src
                        .get("projectID")
                        .or_else(|| src.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if pid.is_empty() {
                        call.reject("invalid_project_id");
                        return;
                    }
                    let mut headers = HashMap::new();
                    headers.insert("accept".into(), "*/*".into());
                    let route = if let Some(remote_target) = src.get("remote").filter(|v| !v.is_null()) {
                        let (prefix, remote_headers) = match remote_headers_and_prefix(remote_target) {
                            Ok(pair) => pair,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        };
                        headers.extend(remote_headers);
                        format!("{prefix}/api/projects/{}/icon", encode_uri_component(pid))
                    } else {
                        format!("/api/projects/{}/icon", encode_uri_component(pid))
                    };
                    match perform_http(&conn, tunnel, &route, "GET", None, headers, 30).await {
                        Ok((200, ct, bytes)) if !bytes.is_empty() && bytes.len() <= 5 * 1024 * 1024 => {
                            let mime = ct
                                .split(';')
                                .next()
                                .unwrap_or("")
                                .trim()
                                .to_ascii_lowercase();
                            let mime = if mime.is_empty() { "image/png" } else { mime.as_str() };
                            let encoded = STANDARD.encode(&bytes);
                            call.resolve(Value::String(format!("data:{mime};base64,{encoded}")));
                        }
                        Ok((status, _, _)) => call.reject(format!("http_{status}")),
                        Err(e) => call.reject(e),
                    }
                    return;
                }

                // 2) Inline media -> base64 payload directly into a lease
                if source_kind == "inlineMedia" {
                    let Some(src) = source else {
                        call.reject("invalid_resource_source");
                        return;
                    };
                    let name = src.get("name").and_then(Value::as_str).unwrap_or("media");
                    let mime = src.get("mime").and_then(Value::as_str).unwrap_or("application/octet-stream");
                    let encoded = src.get("data").and_then(Value::as_str).unwrap_or("");
                    let Ok(bytes) = STANDARD.decode(encoded) else {
                        call.reject("invalid_inline_media");
                        return;
                    };
                    if bytes.len() > RESOURCE_BINARY_LIMIT {
                        call.reject("resource_too_large");
                        return;
                    }
                    let virtual_path = format!("/{name}");
                    let host_id = conn.id.clone();
                    let (lease_id, lease) = match tokio::task::spawn_blocking({
                        let bytes = bytes.clone();
                        let vp = virtual_path.clone();
                        move || materialize_lease(&host_id, &vp, &bytes)
                    })
                    .await
                    {
                        Ok(Ok(pair)) => pair,
                        _ => {
                            call.reject("lease_write_failed");
                            return;
                        }
                    };
                    let mut content = match build_resource_content(&virtual_path, mime, &bytes, &lease_id, None) {
                        Ok(v) => v,
                        Err(e) => {
                            remove_lease_files(&lease);
                            call.reject(e);
                            return;
                        }
                    };
                    attach_desktop_media_url(&mut content, &lease.path);
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.resource_leases.insert(lease_id, lease);
                    }
                    call.resolve(content);
                    return;
                }

                // 2b) Public media -> unauthenticated HTTP(S) download into a lease
                if source_kind == "publicMedia" {
                    let Some(src) = source else {
                        call.reject("invalid_resource_source");
                        return;
                    };
                    let name = src
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
                        .unwrap_or("media")
                        .to_owned();
                    let hint_mime = src
                        .get("mime")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let raw_url = src.get("url").and_then(Value::as_str).unwrap_or("").to_owned();
                    let parsed = match Url::parse(&raw_url) {
                        Ok(u)
                            if (u.scheme() == "http" || u.scheme() == "https")
                                && u.host_str().is_some()
                                && u.username().is_empty()
                                && u.password().is_none()
                                && !u.query_pairs().any(|(k, _)| {
                                    matches!(
                                        k.to_ascii_lowercase().as_str(),
                                        "token" | "oc_client_token" | "yuri_url_token"
                                    )
                                }) =>
                        {
                            u
                        }
                        _ => {
                            call.reject("invalid_public_media_url");
                            return;
                        }
                    };
                    let fetch_url = parsed.to_string();
                    let downloaded = tokio::task::spawn_blocking(move || -> Result<(String, Vec<u8>), String> {
                        let agent = shared_http_agent();
                        let mut resp = agent
                            .get(&fetch_url)
                            .call()
                            .map_err(|e| format!("http_error: {e}"))?;
                        let status = resp.status().as_u16();
                        if status != 200 {
                            return Err(format!("public_media_http_{status}"));
                        }
                        let ct = resp
                            .headers()
                            .get("content-type")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        if ct.to_ascii_lowercase().starts_with("text/html") {
                            return Err("invalid_public_media_mime".to_owned());
                        }
                        let mut bytes = Vec::new();
                        resp.body_mut()
                            .as_reader()
                            .take((RESOURCE_BINARY_LIMIT + 1) as u64)
                            .read_to_end(&mut bytes)
                            .map_err(|e| format!("read_failed: {e}"))?;
                        if bytes.len() > RESOURCE_BINARY_LIMIT {
                            return Err("resource_too_large".to_owned());
                        }
                        Ok((ct, bytes))
                    })
                    .await
                    .map_err(|e| format!("join_error: {e}"))
                    .and_then(|r| r);
                    let (resp_ct, bytes) = match downloaded {
                        Ok(pair) => pair,
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    };
                    let mime = if !resp_ct.is_empty() {
                        resp_ct
                    } else if !hint_mime.is_empty() {
                        hint_mime
                    } else {
                        "application/octet-stream".to_owned()
                    };
                    let virtual_path = format!("/{name}");
                    let host_id = conn.id.clone();
                    let (lease_id, lease) = match tokio::task::spawn_blocking({
                        let bytes = bytes.clone();
                        let vp = virtual_path.clone();
                        move || materialize_lease(&host_id, &vp, &bytes)
                    })
                    .await
                    {
                        Ok(Ok(pair)) => pair,
                        _ => {
                            call.reject("lease_write_failed");
                            return;
                        }
                    };
                    let mut content = match build_resource_content(&virtual_path, &mime, &bytes, &lease_id, None) {
                        Ok(v) => v,
                        Err(e) => {
                            remove_lease_files(&lease);
                            call.reject(e);
                            return;
                        }
                    };
                    attach_desktop_media_url(&mut content, &lease.path);
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.resource_leases.insert(lease_id, lease);
                    }
                    call.resolve(content);
                    return;
                }

                // 3) Contact attachment -> /api/yuri/assistants/:id/contact/attachments/:attachmentID
                if source_kind == "contact" {
                    let Some(src) = source else {
                        call.reject("invalid_resource_source");
                        return;
                    };
                    let assistant_id = src.get("assistantID").and_then(Value::as_str).unwrap_or("");
                    let Some(desc) = src.get("descriptor").and_then(Value::as_object) else {
                        call.reject("invalid_contact_attachment");
                        return;
                    };
                    let attachment_id = desc.get("attachmentID").and_then(Value::as_str).unwrap_or("");
                    let expected_sha = desc.get("sha256").and_then(Value::as_str).unwrap_or("");
                    let expected_size = desc.get("size").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let mime = desc.get("mime").and_then(Value::as_str).unwrap_or("application/octet-stream");
                    let filename = desc
                        .get("filename")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(attachment_id);
                    if assistant_id.is_empty()
                        || attachment_id.is_empty()
                        || expected_sha.len() != 64
                        || expected_size == 0
                        || expected_size > RESOURCE_BINARY_LIMIT
                    {
                        call.reject("invalid_contact_attachment");
                        return;
                    }
                    let cache_key = DesktopImageCache::contact_key(
                        &conn.id,
                        conn.authorization_id.as_deref(),
                        assistant_id,
                        attachment_id,
                        expected_sha,
                        expected_size,
                    );
                    let (cached_hit, cache_epoch) = lookup_desktop_image_cache(
                        &st,
                        &conn.id,
                        conn.authorization_id.as_deref(),
                        &cache_key,
                        None,
                    )
                    .await;
                    let virtual_path = format!("/{filename}");
                    if let Some(cached) = cached_hit {
                        let host_id = conn.id.clone();
                        let cached_bytes = Arc::clone(&cached.bytes);
                        let vp = virtual_path.clone();
                        let (lease_id, lease) = match tokio::task::spawn_blocking(move || {
                            materialize_lease(&host_id, &vp, cached_bytes.as_slice())
                        })
                        .await
                        {
                            Ok(Ok(pair)) => pair,
                            _ => {
                                call.reject("lease_write_failed");
                                return;
                            }
                        };
                        let content = cached.to_resource_content(&lease_id);
                        {
                            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                            guard.insert_resource_lease(lease_id, lease);
                        }
                        call.resolve(content);
                        return;
                    }
                    let route = format!(
                        "/api/yuri/assistants/{}/contact/attachments/{}",
                        encode_uri_component(assistant_id),
                        encode_uri_component(attachment_id)
                    );
                    let mut headers = HashMap::new();
                    headers.insert("accept".into(), "*/*".into());
                    let bytes = match perform_http(&conn, tunnel, &route, "GET", None, headers, 60).await {
                        Ok((200, _, b)) if b.len() == expected_size && sha256_hex(&b) == expected_sha => {
                            Arc::new(b)
                        }
                        Ok((status, _, _)) => {
                            call.reject(format!("contact_read_failed_{status}"));
                            return;
                        }
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    };
                    let host_id = conn.id.clone();
                    let (lease_id, lease) = match tokio::task::spawn_blocking({
                        let bytes = Arc::clone(&bytes);
                        let vp = virtual_path.clone();
                        move || materialize_lease(&host_id, &vp, bytes.as_slice())
                    })
                    .await
                    {
                        Ok(Ok(pair)) => pair,
                        _ => {
                            call.reject("lease_write_failed");
                            return;
                        }
                    };
                    let mut content =
                        match build_resource_content(&virtual_path, mime, bytes.as_slice(), &lease_id, None) {
                            Ok(v) => v,
                            Err(e) => {
                                remove_lease_files(&lease);
                                call.reject(e);
                                return;
                            }
                        };
                    attach_desktop_media_url(&mut content, &lease.path);
                    if let Some(entry) =
                        CachedDesktopImage::from_resource_content(&conn.id, bytes, &content, None)
                    {
                        store_desktop_image_cache(
                            &st,
                            conn.authorization_id.as_deref(),
                            cache_key,
                            entry,
                            cache_epoch,
                            lease_id,
                            lease,
                        );
                    } else {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.insert_resource_lease(lease_id, lease);
                    }
                    call.resolve(content);
                    return;
                }

                // 4) Remote file/media or local host file -> /api/fs/stat + /api/fs/raw
                let (file_path, prefix, base_headers, directory_query) =
                    if source_kind == "remoteFile" || source_kind == "remoteMedia" {
                        let Some(src) = source else {
                            call.reject("invalid_resource_source");
                            return;
                        };
                        let raw_path = src.get("path").and_then(Value::as_str).unwrap_or("");
                        let raw_dir = src.get("directory").and_then(Value::as_str).unwrap_or("");
                        let Some(target) = src.get("target") else {
                            call.reject("invalid_remote_target");
                            return;
                        };
                        let validated_path = match validate_resource_path(raw_path) {
                            Ok(p) => p,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        };
                        let validated_dir = match validate_resource_path(raw_dir) {
                            Ok(d) => d,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        };
                        let (pfx, hdrs) = match remote_headers_and_prefix(target) {
                            Ok(pair) => pair,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        };
                        (validated_path, pfx, hdrs, Some(validated_dir))
                    } else {
                        let raw_path = args
                            .get("path")
                            .or_else(|| args.get("route"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let validated_path = match validate_resource_path(raw_path) {
                            Ok(p) => p,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        };
                        (validated_path, String::new(), HashMap::new(), None)
                    };

                let remote_tag = if source_kind == "remoteFile" || source_kind == "remoteMedia" {
                    let instance_id = base_headers
                        .get("x-yuri-target-instance")
                        .map(String::as_str)
                        .unwrap_or("");
                    let scope_gen = base_headers
                        .get("x-yuri-target-scope-generation")
                        .map(String::as_str)
                        .unwrap_or("");
                    format!(
                        "{prefix}\0{instance_id}\0{scope_gen}\0{}",
                        directory_query.as_deref().unwrap_or("")
                    )
                } else {
                    String::new()
                };
                let cache_key = DesktopImageCache::file_key(
                    &conn.id,
                    conn.authorization_id.as_deref(),
                    &remote_tag,
                    &file_path,
                );
                let immutable_attachment =
                    source_kind.is_empty() && is_immutable_prompt_attachment(&file_path);
                let (immutable_hit, cache_epoch) = if immutable_attachment {
                    lookup_desktop_image_cache(
                        &st,
                        &conn.id,
                        conn.authorization_id.as_deref(),
                        &cache_key,
                        None,
                    )
                    .await
                } else {
                    let epoch = st
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .image_cache
                        .current_epoch();
                    (None, epoch)
                };
                if let Some(cached) = immutable_hit {
                    let host_id = conn.id.clone();
                    let cached_bytes = Arc::clone(&cached.bytes);
                    let fp = file_path.clone();
                    let (lease_id, lease) = match tokio::task::spawn_blocking(move || {
                        materialize_lease(&host_id, &fp, cached_bytes.as_slice())
                    })
                    .await
                    {
                        Ok(Ok(pair)) => pair,
                        _ => {
                            call.reject("lease_write_failed");
                            return;
                        }
                    };
                    let content = cached.to_resource_content(&lease_id);
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.insert_resource_lease(lease_id, lease);
                    }
                    call.resolve(content);
                    return;
                }

                let encoded_path = encode_uri_component(&file_path);
                let dir_suffix = directory_query
                    .as_deref()
                    .map(|d| format!("&directory={}", encode_uri_component(d)))
                    .unwrap_or_default();
                let stat_route = format!("{prefix}/api/fs/stat?path={encoded_path}{dir_suffix}");
                let raw_route = format!("{prefix}/api/fs/raw?path={encoded_path}{dir_suffix}");

                let (stat_size, stat_mtime, stat_is_binary, stat_mime) =
                    match perform_http(&conn, tunnel.clone(), &stat_route, "GET", None, base_headers.clone(), 20).await {
                        Ok((status, ct, bytes)) if (200..300).contains(&status) => {
                            let body = decode_response_body(&ct, &bytes);
                            if body.get("isFile").and_then(Value::as_bool) != Some(true) {
                                call.reject("resource_not_a_file");
                                return;
                            }
                            let size = body.get("size").and_then(Value::as_u64).unwrap_or(0);
                            let mtime = body.get("mtimeMs").and_then(Value::as_f64).unwrap_or(0.0);
                            let is_bin = body.get("isBinary").and_then(Value::as_bool).unwrap_or(false);
                            let mime = body
                                .get("mimeType")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned();
                            (size, mtime, is_bin, mime)
                        }
                        Ok((status, _, _)) => {
                            call.reject(format!("resource_stat_http_{status}"));
                            return;
                        }
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    };

                let initial_kind = classify_resource_kind(&file_path, &stat_mime, stat_is_binary, false);
                if matches!(initial_kind, "audio" | "video") && stat_size > RESOURCE_BINARY_LIMIT as u64 {
                    // A cancelled read must also discard a partially downloaded lease.
                    struct PendingMedia(Option<std::path::PathBuf>);
                    impl Drop for PendingMedia {
                        fn drop(&mut self) {
                            if let Some(dir) = self.0.take() {
                                let _ = std::fs::remove_dir_all(dir);
                            }
                        }
                    }
                    let (lease_id, lease) = new_resource_lease(&conn.id, &file_path);
                    let dir = resource_leases_root().join(&lease_id);
                    let mut builder = std::fs::DirBuilder::new();
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::DirBuilderExt;
                        builder.mode(0o700);
                    }
                    if builder.recursive(true).create(&dir).is_err() {
                        call.reject("lease_write_failed");
                        return;
                    }
                    let mut pending = PendingMedia(Some(dir));
                    match stream_host_file_to_path(&conn, tunnel, &raw_route, base_headers, lease.path.clone()).await {
                        Ok(size) if size == stat_size => {}
                        Ok(_) => { call.reject("download_file_changed"); return; }
                        Err(e) => { call.reject(e); return; }
                    }
                    let mut content = json!({
                        "kind": initial_kind, "preview": "avkit", "lease": lease_id, "size": stat_size,
                        "stat": {"size": stat_size, "mtimeMs": stat_mtime, "isBinary": stat_is_binary}
                    });
                    attach_desktop_media_url(&mut content, &lease.path);
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        if let Err(e) = guard.store.verify_scope(expected, false) {
                            call.reject(e);
                            return;
                        }
                        guard.insert_resource_lease(lease_id, lease);
                        pending.0 = None;
                    }
                    call.resolve(content);
                    return;
                }
                let max_bytes = if initial_kind == "text" {
                    RESOURCE_TEXT_LIMIT as u64
                } else {
                    RESOURCE_BINARY_LIMIT as u64
                };
                if stat_size > max_bytes {
                    call.reject("resource_too_large");
                    return;
                }

                let stat_hit = if initial_kind == "image" || initial_kind == "svg" {
                    lookup_desktop_image_cache(
                        &st,
                        &conn.id,
                        conn.authorization_id.as_deref(),
                        &cache_key,
                        Some((stat_size, stat_mtime, stat_is_binary)),
                    )
                    .await
                    .0
                } else {
                    None
                };
                if let Some(cached) = stat_hit {
                    let host_id = conn.id.clone();
                    let cached_bytes = Arc::clone(&cached.bytes);
                    let fp = file_path.clone();
                    let (lease_id, lease) = match tokio::task::spawn_blocking(move || {
                        materialize_lease(&host_id, &fp, cached_bytes.as_slice())
                    })
                    .await
                    {
                        Ok(Ok(pair)) => pair,
                        _ => {
                            call.reject("lease_write_failed");
                            return;
                        }
                    };
                    let content = cached.to_resource_content(&lease_id);
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.insert_resource_lease(lease_id, lease);
                    }
                    call.resolve(content);
                    return;
                }

                let mut raw_headers = base_headers;
                raw_headers.insert("accept".into(), "*/*".into());
                let (resp_ct, bytes) =
                    match perform_http(&conn, tunnel, &raw_route, "GET", None, raw_headers, 60).await {
                        Ok((status, ct, b)) if (200..300).contains(&status) => {
                            if b.len() as u64 > max_bytes {
                                call.reject("resource_too_large");
                                return;
                            }
                            (ct, Arc::new(b))
                        }
                        Ok((status, _, _)) => {
                            call.reject(format!("resource_raw_http_{status}"));
                            return;
                        }
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    };

                let effective_mime = if !resp_ct.is_empty() && !resp_ct.starts_with("application/octet-stream") {
                    resp_ct
                } else {
                    stat_mime
                };
                let host_id = conn.id.clone();
                let (lease_id, lease) = match tokio::task::spawn_blocking({
                    let bytes = Arc::clone(&bytes);
                    let fp = file_path.clone();
                    move || materialize_lease(&host_id, &fp, bytes.as_slice())
                })
                .await
                {
                    Ok(Ok(pair)) => pair,
                    _ => {
                        call.reject("lease_write_failed");
                        return;
                    }
                };

                let mut content = match build_resource_content(
                    &file_path,
                    &effective_mime,
                    bytes.as_slice(),
                    &lease_id,
                    Some((stat_size, stat_mtime, stat_is_binary)),
                ) {
                    Ok(v) => v,
                    Err(e) => {
                        remove_lease_files(&lease);
                        call.reject(e);
                        return;
                    }
                };
                attach_desktop_media_url(&mut content, &lease.path);

                if let Some(entry) = CachedDesktopImage::from_resource_content(
                    &conn.id,
                    bytes,
                    &content,
                    Some((stat_size, stat_mtime, stat_is_binary)),
                ) {
                    store_desktop_image_cache(
                        &st,
                        conn.authorization_id.as_deref(),
                        cache_key,
                        entry,
                        cache_epoch,
                        lease_id,
                        lease,
                    );
                } else {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.insert_resource_lease(lease_id, lease);
                }

                call.resolve(content);
            });

            if let Some(rid) = request_id {
                let mut guard = st_track.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(prev) = guard.resource_reads.insert(rid, task.abort_handle()) {
                    prev.abort();
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "resources.present", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let lease_key = args.get("lease").and_then(Value::as_str).unwrap_or("");
                let action = args.get("action").and_then(Value::as_str).unwrap_or("preview");
                let lease = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.resource_leases.get(lease_key).cloned()
                };
                let Some(lease) = lease else {
                    call.reject("resource_lease_not_found");
                    return;
                };
                let action_owned = action.to_owned();
                let res = tokio::task::spawn_blocking(move || match action_owned.as_str() {
                    "save" => {
                        let bytes = std::fs::read(&lease.path).map_err(|e| format!("read_failed: {e}"))?;
                        let saved = save_bytes_file(&lease.file_name, &bytes)?;
                        Ok(json!({ "completed": saved.is_some() }))
                    }
                    "share" => {
                        reveal_in_file_manager(&lease.path.to_string_lossy())?;
                        Ok(json!({ "completed": true }))
                    }
                    _ => {
                        open_in_external_app(&lease.path.to_string_lossy(), None, None)?;
                        Ok(json!({ "completed": true }))
                    }
                })
                .await
                .map_err(|e| format!("task_join_failed: {e}"))
                .and_then(|r| r);
                match res {
                    Ok(val) => call.resolve(val),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("resources.release", move |call| {
            let lease_key = call
                .data()
                .get("lease")
                .and_then(Value::as_str)
                .unwrap_or("");
            let removed = st
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .resource_leases
                .remove(lease_key);
            if let Some(lease) = removed {
                remove_lease_files(&lease);
            }
            call.resolve(json!(true));
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("resources.cancel", move |call| {
            let rid = call
                .data()
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Some(handle) = st
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .resource_reads
                .remove(rid)
            {
                handle.abort();
            }
            call.resolve(json!(true));
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "resources.clearCache", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let (leases, disk_root) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.image_cache.clear();
                    let disk_root = guard.image_cache.disk_config().0;
                    (guard.resource_leases.drain().map(|(_, v)| v).collect::<Vec<ResourceLease>>(), disk_root)
                };
                let _ = tokio::task::spawn_blocking(move || {
                    for lease in leases {
                        remove_lease_files(&lease);
                    }
                    let _ = std::fs::remove_dir_all(resource_leases_root());
                    DesktopImageCache::clear_disk(&disk_root);
                })
                .await;
                call.resolve(json!(true));
            }
        });
    }
    for noop in [
        "resources.close",
        "resources.web.present",
        "resources.web.close",
        "plugins.preview.present",
        "plugins.preview.close",
        "plugins.preview.refresh",
        "plugins.preview.sheetClosed",
    ] {
        host.handle(noop, |call| call.resolve(json!(true)));
    }

    {
        let st = Arc::clone(&state);
        host.handle("plugins.gui.network", move |call| {
            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
            match guard.gui_network(call.data()) {
                Ok(value) => call.resolve(value),
                Err(reason) => call.reject(reason),
            }
        });
    }

    // ---- Lazy Loopback GUI Plugin Asset & Storage Server ----
    {
        let st = Arc::clone(&state);
        let rt_handle = rt.clone();
        handle_async(host, "plugins.gui.serverInfo", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            let rt_handle = rt_handle.clone();
            async move {
                match crate::gui_plugin_server::ensure_started(st, rt_handle).await {
                    Ok(info) => call.resolve(json!({
                        "ready": true,
                        "origin": info.origin,
                        "entryUrl": info.entry_url,
                        "port": info.port,
                    })),
                    Err(reason) => call.resolve(json!({
                        "ready": false,
                        "reason": reason,
                    })),
                }
            }
        });
    }

    // ---- Desktop Built-in Browser Loopback Proxy (Direct / Relay / SSH / Remote Host) ----
    {
        let st = Arc::clone(&state);
        let rt_handle = rt.clone();
        handle_async(host, "desktop.browserProxy.resolve", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            let rt_handle = rt_handle.clone();
            async move {
                let args = call.data().clone();
                let url = args
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let owner = args
                    .get("owner")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let expected = args.get("expectedHost");
                let remote = match crate::browser_proxy::RemoteTarget::from_value(args.get("remote")) {
                    Ok(v) => v,
                    Err(e) => {
                        call.reject(e);
                        return;
                    }
                };
                let (conn, tunnel, manager) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.verify_scope_and_tunnel(expected, true) {
                        Ok((conn, tunnel)) => (conn, tunnel, Arc::clone(&guard.browser_proxy)),
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };
                match manager
                    .resolve(&rt_handle, &owner, conn, tunnel, remote, &url)
                    .await
                {
                    Ok(resolved) => call.resolve(json!({
                        "mode": resolved.mode,
                        "proxyUrl": resolved.proxy_url,
                        "proxyOrigin": resolved.proxy_origin,
                        "targetOrigin": resolved.target_origin,
                    })),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "desktop.browserProxy.release", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let owner = call
                    .data()
                    .get("owner")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if !owner.is_empty() {
                    let manager = {
                        let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        Arc::clone(&guard.browser_proxy)
                    };
                    manager.release(&owner).await;
                }
                call.resolve(json!(true));
            }
        });
    }

    // ---- Terminal PTY bridge ----
    let terminal_server = Arc::clone(&local_server);
    host.handle("terminal.capabilities", move |call| {
        let local = call.data()["expectedHost"]["hostID"].as_str() == Some(crate::store::LOCAL_CONNECTION_ID);
        let available = !local || terminal_server.ready_info().is_some_and(|info| info.terminal_available);
        call.resolve(json!({
            "scope": "native-opaque",
            "wsVersion": 2,
            "durableMetadata": true,
            "actionDiscovery": false,
            "nativeTerminal": available,
        }));
    });
    {
        let drafts = state.lock().unwrap_or_else(|e| e.into_inner()).drafts.clone();
        handle_async(host, "terminal.catalog.read", rt.clone(), move |call| {
            let drafts = drafts.clone();
            async move {
                let key = format!(
                    "terminal-catalog:{}",
                    call.data()
                        .get("expectedHost")
                        .and_then(|v| v.get("hostID"))
                        .and_then(Value::as_str)
                        .unwrap_or("default")
                );
                let val = tokio::task::spawn_blocking(move || {
                    drafts
                        .read(&key)
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                        .unwrap_or_else(|| json!({ "directories": {} }))
                })
                .await
                .unwrap_or_else(|_| json!({ "directories": {} }));
                call.resolve(val);
            }
        });
    }
    {
        let drafts = state.lock().unwrap_or_else(|e| e.into_inner()).drafts.clone();
        handle_async(host, "terminal.catalog.write", rt.clone(), move |call| {
            let drafts = drafts.clone();
            async move {
                let data = call.data().clone();
                let key = format!(
                    "terminal-catalog:{}",
                    data.get("expectedHost")
                        .and_then(|v| v.get("hostID"))
                        .and_then(Value::as_str)
                        .unwrap_or("default")
                );
                let catalog = data.get("catalog").cloned().unwrap_or(Value::Null);
                let serialized = serde_json::to_string(&catalog).unwrap_or_default();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = drafts.write(&key, Some(&serialized));
                })
                .await;
                call.resolve(json!(true));
            }
        });
    }
    fn resolve_terminal_route(
        args: &Value,
        suffix: &str,
    ) -> Result<(String, HashMap<String, String>), String> {
        if let Some(remote_target) = args.get("remoteTarget").filter(|v| !v.is_null()) {
            let (prefix, headers) = remote_headers_and_prefix(remote_target)?;
            Ok((format!("{prefix}{suffix}"), headers))
        } else {
            Ok((suffix.to_owned(), HashMap::new()))
        }
    }

    {
        let st = Arc::clone(&state);
        handle_async(host, "terminal.create", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let expected = args.get("expectedHost");
                let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or(".");
                let cols = args.get("cols").and_then(Value::as_u64).unwrap_or(80);
                let rows = args.get("rows").and_then(Value::as_u64).unwrap_or(24);
                let (route, headers) = match resolve_terminal_route(&args, "/api/terminal/create") {
                    Ok(pair) => pair,
                    Err(e) => {
                        call.reject(e);
                        return;
                    }
                };
                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.verify_scope_and_tunnel(expected, true) {
                        Ok(pair) => pair,
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };
                let body = json!({ "cwd": cwd, "cols": cols, "rows": rows });
                match perform_http(&conn, tunnel, &route, "POST", Some(&body), headers, 15).await {
                    Ok((status, ct, bytes)) if status < 300 => {
                        call.resolve(decode_response_body(&ct, &bytes));
                    }
                    Ok((status, _, _)) => call.reject(format!("terminal_create_http_{status}")),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        let host_clone = host.clone();
        handle_async(host, "terminal.attach", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            let host_clone = host_clone.clone();
            async move {
                let args = call.data().clone();
                let expected = args.get("expectedHost").cloned().unwrap_or(Value::Null);
                let remote_target = args.get("remoteTarget").filter(|v| !v.is_null()).cloned();
                let session_id = args
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                if session_id.is_empty() {
                    call.reject("missing_session_id");
                    return;
                }
                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.verify_scope_and_tunnel(Some(&expected), true) {
                        Ok(pair) => pair,
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };

                let host_id = conn.id.clone();
                let relay_key = conn.relay.as_ref().map(BridgeState::relay_key);
                match open_terminal_socket(
                    host_clone,
                    conn,
                    tunnel,
                    session_id.clone(),
                    expected.clone(),
                    remote_target,
                )
                .await
                {
                    Ok(session) => {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        if let Err(error) = guard.store.verify_scope(Some(&expected), true) {
                            call.reject(error);
                            return;
                        }
                        guard.terminals.insert(
                            session_id,
                            TerminalEntry { host_id, relay_key, session },
                        );
                        drop(guard);
                        call.resolve(json!(true));
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "terminal.input", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let sid = args
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let data = args
                    .get("data")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let expected = args.get("expectedHost").cloned();
                let req_host = expected
                    .as_ref()
                    .and_then(|v| v.get("hostID"))
                    .and_then(Value::as_str);

                let fallback = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(entry) = guard.terminals.get(&sid) {
                        let host_ok = req_host.is_none_or(|h| {
                            h == entry.host_id || h == entry.session.expected_host_id
                        });
                        if host_ok && entry.session.tx.send(data.clone()).is_ok() {
                            None
                        } else {
                            guard.verify_scope_and_tunnel(expected.as_ref(), false).ok()
                        }
                    } else {
                        guard.verify_scope_and_tunnel(expected.as_ref(), false).ok()
                    }
                };

                if let Some((conn, tunnel)) = fallback
                    && !sid.is_empty()
                    && !data.is_empty()
                    && let Ok((route, headers)) =
                        resolve_terminal_route(&args, &format!("/api/terminal/{sid}/input"))
                {
                    let body = json!({ "data": data });
                    let _ =
                        perform_http(&conn, tunnel, &route, "POST", Some(&body), headers, 10).await;
                }
                call.resolve(json!(true));
            }
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "terminal.resize", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let sid = args
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let cols = args.get("cols").and_then(Value::as_u64).unwrap_or(80);
                let rows = args.get("rows").and_then(Value::as_u64).unwrap_or(24);
                let expected = args.get("expectedHost");
                if sid.is_empty() {
                    call.resolve(json!(true));
                    return;
                }
                let Ok((route, headers)) =
                    resolve_terminal_route(&args, &format!("/api/terminal/{sid}/resize"))
                else {
                    call.resolve(json!(true));
                    return;
                };
                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.verify_scope_and_tunnel(expected, false) {
                        Ok(pair) => pair,
                        Err(_) => {
                            call.resolve(json!(true));
                            return;
                        }
                    }
                };
                let body = json!({ "cols": cols, "rows": rows });
                let _ = perform_http(&conn, tunnel, &route, "POST", Some(&body), headers, 10).await;
                call.resolve(json!(true));
            }
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("terminal.detach", move |call| {
            let sid = call
                .data()
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            st.lock().unwrap_or_else(|e| e.into_inner()).terminals.remove(sid);
            call.resolve(json!(true));
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "terminal.close", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let sid = args
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let expected = args.get("expectedHost");
                let Ok((route, headers)) =
                    resolve_terminal_route(&args, &format!("/api/terminal/{sid}"))
                else {
                    st.lock().unwrap_or_else(|e| e.into_inner()).terminals.remove(sid);
                    call.resolve(json!(true));
                    return;
                };
                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.terminals.remove(sid);
                    match guard.verify_scope_and_tunnel(expected, false) {
                        Ok(pair) => pair,
                        Err(_) => {
                            call.resolve(json!(true));
                            return;
                        }
                    }
                };
                let _ = perform_http(&conn, tunnel, &route, "DELETE", None, headers, 10).await;
                call.resolve(json!(true));
            }
        });
    }
    for noop in [
        "terminal.forceKill",
        "terminal.restore",
        "terminal.probe",
        "terminal.discovery.file",
        "terminal.discovery.port",
        "terminal.preview.open",
        "terminal.preview.render",
        "terminal.preview.finish",
    ] {
        host.handle(noop, |call| call.resolve(Value::Null));
    }

    // ---- Appearance, metadata, diagnostics, schedule, notifications, camera, speech ----
    #[cfg(target_os = "macos")]
    host.handle("desktop.appIcon", |call| {
        let Some(dark) = call.data().get("dark").and_then(Value::as_bool) else {
            return call.reject("invalid_icon_appearance");
        };
        crate::app_icon::macos::set_dark(dark);
        call.resolve(json!(null));
    });
    {
        let appearance_rev = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let rev_reset = Arc::clone(&appearance_rev);
        host.handle("appearance.reset", move |call| {
            let next = rev_reset.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            call.resolve(json!({ "revision": next }));
        });
        host.handle("appearance.apply", move |call| {
            let payload = {
                let fonts = call.data().get("fonts").and_then(Value::as_object);
                let ui_font = fonts
                    .and_then(|f| f.get("ui"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("system-ui");
                let mono_font = fonts
                    .and_then(|f| f.get("mono"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("monospace");
                let assistant_light = fonts
                    .and_then(|f| f.get("assistantLight"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(ui_font);
                let assistant_dark = fonts
                    .and_then(|f| f.get("assistantDark"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(ui_font);
                json!({
                    "uiFontFamily": ui_font,
                    "monoFontFamily": mono_font,
                    "assistantFontFamilies": {
                        "light": assistant_light,
                        "dark": assistant_dark,
                    },
                    "unsupportedFonts": [],
                })
            };
            call.resolve(payload);
        });
        host.handle("appearance.fonts.retry", move |call| {
            let payload = {
                let host_id = call
                    .data()
                    .get("hostID")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let font_rev = call
                    .data()
                    .get("fontRevision")
                    .and_then(Value::as_u64)
                    .unwrap_or(1);
                let font_ticket = call
                    .data()
                    .get("fontTicket")
                    .and_then(Value::as_u64)
                    .unwrap_or(1)
                    + 1;
                json!({
                    "hostID": host_id,
                    "fontRevision": font_rev,
                    "fontTicket": font_ticket,
                    "fontStatus": "ready",
                    "uiFontFamily": "system-ui",
                    "monoFontFamily": "monospace",
                    "assistantFontFamilies": {
                        "light": "system-ui",
                        "dark": "system-ui",
                    },
                    "unsupportedFonts": [],
                })
            };
            call.resolve(payload);
        });
    }
    {
        let client_metadata_payload = client_metadata.to_client_metadata_json();
        host.handle("native.clientMetadata", move |call| {
            call.resolve(client_metadata_payload.clone());
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("native.diagnostics.status", move |call| {
            let guard = st.lock().unwrap_or_else(|e| e.into_inner());
            call.resolve(json!({
                "schemaVersion": 2,
                "mode": "event-recorder",
                "enabled": guard.diagnostics_enabled,
            }));
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("native.diagnostics.setEnabled", move |call| {
            let enabled = call
                .data()
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
            guard.diagnostics_enabled = enabled;
            if !enabled {
                guard.diagnostics_events.clear();
            }
            call.resolve(json!({
                "schemaVersion": 2,
                "mode": "event-recorder",
                "enabled": enabled,
            }));
        });
    }
    {
        let st = Arc::clone(&state);
        host.handle("native.diagnostics.append", move |call| {
            let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
            if guard.diagnostics_enabled {
                guard.diagnostics_events.push_back(call.data().clone());
                if guard.diagnostics_events.len() > 250 {
                    guard.diagnostics_events.pop_front();
                }
            }
            call.resolve(json!(true));
        });
    }
    {
        let st = Arc::clone(&state);
        handle_async(host, "native.diagnostics.export", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let events: Vec<Value> = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.diagnostics_events.iter().cloned().collect()
                };
                let result = tokio::task::spawn_blocking(move || {
                    let path = app_data_dir().join("diagnostics.json");
                    let payload = serde_json::to_vec_pretty(&events).unwrap_or_default();
                    let _ = write_atomic_private(&path, &payload);
                    path.display().to_string()
                })
                .await
                .unwrap_or_default();
                call.resolve(json!({ "path": result }));
            }
        });
    }

    handle_async(host, "schedule.dateContext", rt.clone(), |call| async move {
        let data = call.data().clone();
        let host_id = data
            .get("hostID")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let req_tz = data
            .get("timeZone")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let now = chrono::Local::now();
        let default_start = now.timestamp_millis();
        let start_ms = data
            .get("startMs")
            .and_then(Value::as_i64)
            .unwrap_or(default_start);
        let end_ms = data
            .get("endMs")
            .and_then(Value::as_i64)
            .unwrap_or(start_ms + 366 * 86_400_000);
        let tz = match req_tz {
            Some(t) if !t.is_empty() => t,
            _ => tokio::task::spawn_blocking(local_timezone_name)
                .await
                .unwrap_or_else(|_| "UTC".to_owned()),
        };
        let offset_secs: i64 = if tz.eq_ignore_ascii_case("UTC") || tz.eq_ignore_ascii_case("Etc/UTC") {
            0
        } else {
            i64::from(now.offset().local_minus_utc())
        };
        let shifted_ms = start_ms.saturating_add(offset_secs.saturating_mul(1000));
        let dt = chrono::DateTime::from_timestamp_millis(shifted_ms)
            .unwrap_or_else(|| chrono::DateTime::from_timestamp_millis(0).unwrap());
        let weekday = i64::from(dt.weekday().num_days_from_sunday()) + 1;
        call.resolve(json!({
            "schemaVersion": 1,
            "hostID": host_id,
            "timeZone": tz,
            "startMs": start_ms,
            "endMs": end_ms,
            "transitions": [{
                "atMs": start_ms,
                "offsetSeconds": offset_secs,
            }],
            "anchor": {
                "timestampMs": start_ms,
                "offsetSeconds": offset_secs,
                "era": 1,
                "year": dt.year(),
                "month": dt.month(),
                "day": dt.day(),
                "hour": dt.hour(),
                "minute": dt.minute(),
                "second": dt.second(),
                "weekday": weekday,
            },
        }));
    });

    host.handle("camera.canScan", |call| call.resolve(json!(false)));
    host.handle("camera.scan", |call| call.reject("camera_unavailable"));

    {
        let host_notify = host.clone();
        local_server.set_notification_handler(Arc::new(move |payload| {
            let _ = host_notify.send("desktop.localServer.notification", payload);
        }));
    }

    host.handle("notification.status", |call| {
        call.resolve(json!({
            "authorization": "notDetermined",
            "alert": "unsupported",
            "sound": "unsupported",
            "badge": "unsupported",
            "backgroundPush": false,
        }));
    });
    host.handle("notification.openSettings", |call| {
        match crate::os::open_notification_settings() {
            Ok(()) => call.resolve(Value::Null),
            Err(err) => call.reject(err),
        }
    });
    host.handle("notification.configure", |call| {
        call.resolve(json!({ "lease": crate::os::random_uuid() }));
    });
    for name in [
        "notification.request",
        "notification.live",
        "notification.test",
        "notification.launch.ack",
        "liveActivity.command",
    ] {
        host.handle(name, |call| call.resolve(json!(true)));
    }
    for name in [
        "notification.launch.peek",
        "notification.launch.claim",
        "notification.external.peek",
        "notification.external.take",
    ] {
        host.handle(name, |call| call.resolve(Value::Null));
    }

    let voice_inv = crate::voice::register(host, rt.clone(), Arc::clone(&state));
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        guard.voice_invalidator = Some(voice_inv);
    }

    for name in [
        "navigation.anchor",
        "navigation.back",
        "navigation.keyboard-handoff",
        "feedback.layout",
        "passkey.authorizeManagement",
        "passkey.register",
        "passkey.cancel",
        "passkey.authReset",
    ] {
        host.handle(name, |call| call.resolve(Value::Null));
    }

    // ---- Desktop Remote Desktop Viewer client (v2 H.264 / JPEG + LAN Direct + Relay/SSH) ----
    let rd_client = crate::remote_desktop_client::RemoteDesktopClientManager::new(
        host.clone(),
        rt.clone(),
        Arc::clone(&state),
        Arc::clone(&ssh_manager),
    );
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        guard.remote_desktop_client = Some(Arc::clone(&rd_client));
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.open", move |call| match rdc.open(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.close", move |call| {
            if let Some(owner) = call.data().get("owner").and_then(Value::as_str) {
                rdc.close(owner);
            }
            call.resolve(json!(true));
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.input", move |call| match rdc.send_input(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.view", move |call| match rdc.set_view(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.ack", move |call| match rdc.ack(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.resize", move |call| match rdc.resize(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.cursorMode", move |call| match rdc.set_cursor_mode(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.quality", move |call| match rdc.set_quality(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.clipboard", move |call| match rdc.clipboard(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }
    {
        let rdc = Arc::clone(&rd_client);
        host.handle("remoteDesktop.keyframe", move |call| match rdc.request_keyframe(call.data()) {
            Ok(()) => call.resolve(json!(true)),
            Err(code) => call.reject(code),
        });
    }

    {
        let rdc = Arc::clone(&rd_client);
        handle_async(host, "desktop.remoteDesktop.available", rt.clone(), move |call| {
            let client = Arc::clone(&rdc);
            async move {
                let id = call.data().get("hostId").and_then(Value::as_str).unwrap_or("").to_owned();
                match client.available(&id).await {
                    Ok(available) => call.resolve(json!(available)),
                    Err(code) => call.reject(code),
                }
            }
        });
    }

    // ---- Native macOS Remote Desktop host settings & permissions ----
    {
        let rd = Arc::clone(&remote_desktop_host);
        host.handle("desktop.remoteDesktop.status", move |call| {
            call.resolve(rd.status().to_json());
        });
    }
    {
        let rd = Arc::clone(&remote_desktop_host);
        host.handle("desktop.remoteDesktop.setEnabled", move |call| {
            let Some(enabled) = call.data().get("enabled").and_then(Value::as_bool) else {
                call.reject("invalid_setting");
                return;
            };
            match rd.set_enabled(enabled) {
                Ok(status) => call.resolve(status.to_json()),
                Err(code) => call.reject(code),
            }
        });
    }
    {
        let rd = Arc::clone(&remote_desktop_host);
        host.handle("desktop.remoteDesktop.setDisplayMode", move |call| {
            let Some(mode) = call.data().get("mode").and_then(Value::as_str) else {
                call.reject("invalid_setting");
                return;
            };
            match rd.set_display_mode(mode) {
                Ok(status) => call.resolve(status.to_json()),
                Err(code) => call.reject(code),
            }
        });
    }
    {
        let rd = Arc::clone(&remote_desktop_host);
        host.handle("desktop.remoteDesktop.setLockOnDisconnect", move |call| {
            let Some(enabled) = call.data().get("enabled").and_then(Value::as_bool) else {
                call.reject("invalid_setting");
                return;
            };
            match rd.set_lock_on_disconnect(enabled) {
                Ok(status) => call.resolve(status.to_json()),
                Err(code) => call.reject(code),
            }
        });
    }
    {
        let rd = Arc::clone(&remote_desktop_host);
        host.handle("desktop.remoteDesktop.requestPermission", move |call| {
            let permission = call
                .data()
                .get("permission")
                .and_then(Value::as_str)
                .unwrap_or("");
            match rd.request_permission(permission) {
                Ok(status) => call.resolve(status.to_json()),
                Err(code) => call.reject(code),
            }
        });
    }

    // ---- Local Node.js Yuri server + OpenCode lifecycle (matches Electron) ----
    {
        let mgr = Arc::clone(&local_server);
        host.handle("desktop.localServer.status", move |call| {
            call.resolve(mgr.status());
        });
    }
    {
        let mgr = Arc::clone(&local_server);
        let st = Arc::clone(&state);
        handle_async(host, "desktop.localServer.ensure", rt.clone(), move |call| {
            let mgr = Arc::clone(&mgr);
            let st = Arc::clone(&st);
            async move {
                let force_select = call
                    .data()
                    .get("select")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let ready = match mgr.ensure_ready(30).await {
                    Ok(info) => info,
                    Err(err) => {
                        call.reject(err);
                        return;
                    }
                };

                let (old_tunnels, result) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard
                        .store
                        .upsert_local(ready.url.clone(), ready.client_token.clone(), force_select)
                    {
                        Ok(invalidated) => {
                            let old = if invalidated {
                                guard.stop_streams_for_host(crate::store::LOCAL_CONNECTION_ID)
                            } else {
                                Vec::new()
                            };
                            let mut snap = guard.store.snapshot();
                            if invalidated && let Some(obj) = snap.as_object_mut() {
                                obj.insert("runtimeInvalidated".into(), json!(true));
                            }
                            (old, Ok(snap))
                        }
                        Err(e) => (Vec::new(), Err(e)),
                    }
                };
                for t in old_tunnels {
                    t.close().await;
                }
                match result {
                    Ok(snapshot) => {
                        call.resolve(json!({
                            "status": mgr.status(),
                            "snapshot": snapshot,
                        }));
                    }
                    Err(err) => call.reject(err),
                }
            }
        });
    }
    {
        let mgr = Arc::clone(&local_server);
        let st = Arc::clone(&state);
        handle_async(host, "desktop.localServer.restart", rt.clone(), move |call| {
            let mgr = Arc::clone(&mgr);
            let st = Arc::clone(&st);
            async move {
                let ready = match mgr.restart().await {
                    Ok(info) => info,
                    Err(err) => {
                        call.reject(err);
                        return;
                    }
                };
                let (old_tunnels, result) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard
                        .store
                        .upsert_local(ready.url.clone(), ready.client_token.clone(), true)
                    {
                        Ok(_) => {
                            let old = guard.stop_streams_for_host(crate::store::LOCAL_CONNECTION_ID);
                            let mut snap = guard.store.snapshot();
                            if let Some(obj) = snap.as_object_mut() {
                                obj.insert("runtimeInvalidated".into(), json!(true));
                            }
                            (old, Ok(snap))
                        }
                        Err(e) => (Vec::new(), Err(e)),
                    }
                };
                for t in old_tunnels {
                    t.close().await;
                }
                match result {
                    Ok(snapshot) => call.resolve(json!({
                        "status": mgr.status(),
                        "snapshot": snapshot,
                    })),
                    Err(err) => call.reject(err),
                }
            }
        });
    }
    {
        let mgr = Arc::clone(&local_server);
        handle_async(host, "desktop.localServer.checkOpenCode", rt.clone(), move |call| {
            let mgr = Arc::clone(&mgr);
            async move {
                let Some(ready) = mgr.ready_info() else {
                    call.resolve(json!({ "openCodeRunning": false, "isOpenCodeReady": false }));
                    return;
                };
                let tmp = SavedConnection {
                    id: crate::store::LOCAL_CONNECTION_ID.to_owned(),
                    label: "This Computer".to_owned(),
                    url: ready.url,
                    token: ready.client_token,
                    last_used_at: 0.0,
                    relay: None,
                    ssh_host_id: None,
                    editor_version: None,
                    authorization_id: None,
                    transport_id: None,
                };
                match perform_http(&tmp, None, "/health", "GET", None, HashMap::new(), 6).await {
                    Ok((200, ct, bytes)) => {
                        let body = decode_response_body(&ct, &bytes);
                        let running = body
                            .get("openCodeRunning")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let is_ready = body
                            .get("isOpenCodeReady")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let starting = body
                            .get("openCodeStarting")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        mgr.update_opencode_health(running, is_ready);
                        call.resolve(json!({
                            "openCodeRunning": running,
                            "isOpenCodeReady": is_ready || running,
                            "openCodeStarting": starting,
                        }));
                    }
                    _ => call.resolve(json!({ "openCodeRunning": false, "isOpenCodeReady": false })),
                }
            }
        });
    }
    {
        let mgr = Arc::clone(&local_server);
        handle_async(host, "desktop.localServer.retryOpenCode", rt.clone(), move |call| {
            let mgr = Arc::clone(&mgr);
            async move {
                let Some(ready) = mgr.ready_info() else {
                    call.resolve(json!({ "openCodeRunning": false, "isOpenCodeReady": false }));
                    return;
                };
                let tmp = SavedConnection {
                    id: crate::store::LOCAL_CONNECTION_ID.to_owned(),
                    label: "This Computer".to_owned(),
                    url: ready.url,
                    token: ready.client_token,
                    last_used_at: 0.0,
                    relay: None,
                    ssh_host_id: None,
                    editor_version: None,
                    authorization_id: None,
                    transport_id: None,
                };
                let _ = perform_http(&tmp, None, "/api/opencode/retry", "POST", None, HashMap::new(), 15).await;
                match perform_http(&tmp, None, "/health", "GET", None, HashMap::new(), 6).await {
                    Ok((200, ct, bytes)) => {
                        let body = decode_response_body(&ct, &bytes);
                        let running = body
                            .get("openCodeRunning")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let is_ready = body
                            .get("isOpenCodeReady")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let starting = body
                            .get("openCodeStarting")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        mgr.update_opencode_health(running, is_ready);
                        call.resolve(json!({
                            "openCodeRunning": running,
                            "isOpenCodeReady": is_ready || running,
                            "openCodeStarting": starting,
                        }));
                    }
                    _ => call.resolve(json!({ "openCodeRunning": false, "isOpenCodeReady": false })),
                }
            }
        });
    }
    for (method, install) in [
        ("desktop.localServer.setOpenCodeBinary", false),
        ("desktop.localServer.installOpenCode", true),
    ] {
        let mgr = Arc::clone(&local_server);
        let progress_host = host.clone();
        handle_async(host, method, rt.clone(), move |call| {
            let mgr = Arc::clone(&mgr);
            let progress_host = progress_host.clone();
            async move {
                let request_id = call.data().get("requestId").and_then(Value::as_u64);
                let progress = |mut payload: Value| {
                    if install && let Some(id) = request_id {
                        payload["requestId"] = json!(id);
                        let _ = progress_host.send("desktop.localServer.installProgress", payload);
                    }
                };
                let Some(ready) = mgr.ready_info() else {
                    call.reject("local_server_not_ready");
                    return;
                };
                let binary = if install {
                    match crate::local_server::install_opencode(progress).await {
                        Ok(binary) => binary,
                        Err(failure) => {
                            call.resolve(failure);
                            return;
                        }
                    }
                } else {
                    call.data().get("opencodeBinary").and_then(Value::as_str)
                        .unwrap_or("").trim().to_owned()
                };
                let tmp = SavedConnection {
                    id: crate::store::LOCAL_CONNECTION_ID.to_owned(),
                    label: "This Computer".to_owned(),
                    url: ready.url,
                    token: ready.client_token,
                    last_used_at: 0.0,
                    relay: None,
                    ssh_host_id: None,
                    editor_version: None,
                    authorization_id: None,
                    transport_id: None,
                };
                let settings_body = json!({ "opencodeBinary": binary });
                progress(json!({ "stage": "settings" }));
                if !matches!(perform_http(
                    &tmp,
                    None,
                    "/api/config/settings",
                    "PUT",
                    Some(&settings_body),
                    HashMap::new(),
                    10,
                )
                .await, Ok((200..=299, _, _)))
                {
                    if install {
                        call.resolve(json!({ "installFailure": "settings" }));
                    } else {
                        call.reject("opencode_settings_failed");
                    }
                    return;
                }
                progress(json!({ "stage": "start" }));
                let _ = perform_http(&tmp, None, "/api/opencode/retry", "POST", None, HashMap::new(), 125).await;
                progress(json!({ "stage": "health" }));
                match perform_http(&tmp, None, "/health", "GET", None, HashMap::new(), 6).await {
                    Ok((200, ct, bytes)) => {
                        let body = decode_response_body(&ct, &bytes);
                        let running = body
                            .get("openCodeRunning")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let is_ready = body
                            .get("isOpenCodeReady")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let starting = body
                            .get("openCodeStarting")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        mgr.update_opencode_health(running, is_ready);
                        call.resolve(json!({
                            "openCodeRunning": running,
                            "isOpenCodeReady": is_ready || running,
                            "openCodeStarting": starting,
                        }));
                    }
                    _ => call.resolve(json!({ "openCodeRunning": false, "isOpenCodeReady": false })),
                }
            }
        });
    }
    {
        let state = Arc::clone(&state);
        handle_async(host, "desktop.githubStar", rt.clone(), move |call| {
            let state = Arc::clone(&state);
            async move {
                let data = call.data();
                let local = state.lock().unwrap_or_else(|e| e.into_inner())
                    .store.verify_scope(data.get("expectedHost"), true)
                    .is_ok_and(|conn| conn.relay.is_none() && conn.ssh_host_id.is_none()
                        && url::Url::parse(&conn.url).ok().is_some_and(|url| match url.host() {
                            Some(url::Host::Domain(host)) => host == "localhost",
                            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                            None => false,
                        }));
                if !local {
                    call.reject("local_host_required");
                    return;
                }
                match data.get("action").and_then(Value::as_str) {
                    Some("idle") => call.resolve(json!(crate::github_star::idle_ms())),
                    Some("check") => call.resolve(json!(crate::github_star::request(false).await)),
                    Some("star") if crate::github_star::foreground().await => {
                        call.resolve(json!(crate::github_star::request(true).await));
                    }
                    _ => call.reject("invalid_github_star_action"),
                }
            }
        });
    }
    handle_async(host, "desktop.pickFile", rt.clone(), |call| async move {
        match tokio::task::spawn_blocking(|| pick_local_files(false)).await {
            Ok(Ok(paths)) => {
                let first = paths.into_iter().next().map(|p| p.to_string_lossy().to_string());
                call.resolve(json!({ "path": first }));
            }
            Ok(Err(e)) => call.reject(e),
            Err(e) => call.reject(format!("pick_file_join: {e}")),
        }
    });
    handle_async(host, "desktop.pickDirectory", rt.clone(), |call| async move {
        match tokio::task::spawn_blocking(pick_local_directory).await {
            Ok(Ok(path_opt)) => {
                let path = path_opt.map(|p| p.to_string_lossy().to_string());
                call.resolve(json!({ "path": path }));
            }
            Ok(Err(e)) => call.reject(e),
            Err(e) => call.reject(format!("pick_directory_join: {e}")),
        }
    });

    // ---- Desktop-native capabilities (dispatched off host callback thread) ----
    handle_async(host, "desktop.revealInFolder", rt.clone(), |call| async move {
        let path = call
            .data()
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        match tokio::task::spawn_blocking(move || reveal_in_file_manager(&path)).await {
            Ok(Ok(())) => call.resolve(json!(true)),
            Ok(Err(e)) => call.reject(e),
            Err(e) => call.reject(format!("reveal_join: {e}")),
        }
    });
    handle_async(host, "desktop.openInApp", rt.clone(), |call| async move {
        let data = call.data().clone();
        let path = data
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let app = data.get("app").and_then(Value::as_str).map(str::to_owned);
        let app_id = data.get("appId").and_then(Value::as_str).map(str::to_owned);
        match tokio::task::spawn_blocking(move || {
            open_in_external_app(&path, app.as_deref(), app_id.as_deref())
        })
        .await
        {
            Ok(Ok(())) => call.resolve(json!(true)),
            Ok(Err(e)) => call.reject(e),
            Err(e) => call.reject(format!("open_app_join: {e}")),
        }
    });
    handle_async(host, "desktop.getInstalledApps", rt.clone(), |call| async move {
        let data = call.data().clone();
        let apps: Vec<String> = data
            .get("apps")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let force = data.get("force").and_then(Value::as_bool).unwrap_or(false);
        match tokio::task::spawn_blocking(move || get_installed_apps(&apps, force)).await {
            Ok(resp) => call.resolve(serde_json::to_value(resp).unwrap_or_else(|_| json!({ "apps": [], "hasCache": false, "isCacheStale": false }))),
            Err(e) => call.reject(format!("installed_apps_join: {e}")),
        }
    });
    handle_async(host, "desktop.saveFile", rt.clone(), |call| async move {
        let data = call.data().clone();
        let filename = data
            .get("filename")
            .and_then(Value::as_str)
            .unwrap_or("session.md")
            .to_owned();
        let content = data
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        match tokio::task::spawn_blocking(move || save_text_file(&filename, &content)).await {
            Ok(Ok(Some(path))) => call.resolve(json!({
                "saved": true,
                "path": path.to_string_lossy().to_string(),
            })),
            Ok(Ok(None)) => call.resolve(json!({
                "saved": false,
                "cancelled": true,
            })),
            Ok(Err(e)) => call.reject(e),
            Err(e) => call.reject(format!("save_file_join: {e}")),
        }
    });
    {
        let st = Arc::clone(&state);
        handle_async(host, "desktop.downloadFile", rt.clone(), move |call| {
            let st = Arc::clone(&st);
            async move {
                let data = call.data().clone();
                let expected = data.get("expectedHost");
                let raw_path = data.get("path").and_then(Value::as_str).unwrap_or("");
                let validated_path = match validate_resource_path(raw_path) {
                    Ok(p) => p,
                    Err(e) => {
                        call.reject(e);
                        return;
                    }
                };
                let directory_query = match data
                    .get("directory")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(dir) => match validate_resource_path(dir) {
                        Ok(d) => Some(d),
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    },
                    None => None,
                };
                let (prefix, remote_headers) =
                    match data.get("remote").filter(|v| !v.is_null()) {
                        Some(target) => match remote_headers_and_prefix(target) {
                            Ok(pair) => pair,
                            Err(e) => {
                                call.reject(e);
                                return;
                            }
                        },
                        None => (String::new(), HashMap::new()),
                    };
                let (conn, tunnel) = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.verify_scope_and_tunnel(expected, true) {
                        Ok(pair) => pair,
                        Err(e) => {
                            call.reject(e);
                            return;
                        }
                    }
                };
                let filename = data
                    .get("filename")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| sanitize_file_name(&validated_path));
                let chosen_path = match tokio::task::spawn_blocking(move || {
                    let never = std::sync::atomic::AtomicBool::new(false);
                    choose_save_file_path(&filename, &never)
                })
                .await
                {
                    Ok(Ok(Some(p))) => p,
                    Ok(Ok(None)) => {
                        call.resolve(json!({
                            "saved": false,
                            "cancelled": true,
                        }));
                        return;
                    }
                    Ok(Err(e)) => {
                        call.reject(e);
                        return;
                    }
                    Err(e) => {
                        call.reject(format!("download_dialog_join: {e}"));
                        return;
                    }
                };
                let encoded_path = encode_uri_component(&validated_path);
                let dir_suffix = directory_query
                    .as_deref()
                    .map(|d| format!("&directory={}", encode_uri_component(d)))
                    .unwrap_or_default();
                let route = format!("{prefix}/api/fs/raw?path={encoded_path}{dir_suffix}");
                match stream_host_file_to_path(
                    &conn,
                    tunnel,
                    &route,
                    remote_headers,
                    chosen_path.clone(),
                )
                .await
                {
                    Ok(bytes) => call.resolve(json!({
                        "saved": true,
                        "path": chosen_path.to_string_lossy().to_string(),
                        "bytes": bytes,
                    })),
                    Err(e) => call.reject(e),
                }
            }
        });
    }

    // ---- Native View Export (offscreen isolated WebKit PDF & PNG long image) ----
    {
        let view_export = Arc::new(crate::view_export::ViewExportManager::new());
        host.handle("desktop.viewExport.capabilities", |call| {
            call.resolve(crate::view_export::capabilities_json());
        });
        {
            let manager = Arc::clone(&view_export);
            host.handle("desktop.viewExport.cancel", move |call| {
                let cancelled = call
                    .data()
                    .get("taskId")
                    .and_then(Value::as_str)
                    .map(|id| manager.cancel(id))
                    .unwrap_or(false);
                call.resolve(json!(cancelled));
            });
        }
        for (method, pdf) in [
            ("desktop.viewExport.exportPDF", true),
            ("desktop.viewExport.exportLongImage", false),
        ] {
            let manager = Arc::clone(&view_export);
            let host_progress = host.clone();
            handle_async(host, method, rt.clone(), move |call| {
                let manager = Arc::clone(&manager);
                let host_progress = host_progress.clone();
                async move {
                    let input = call.data().clone();
                    match manager
                        .run(input, pdf, move |payload| {
                            let _ = host_progress.send("desktop.viewExport.progress", payload);
                        })
                        .await
                    {
                        Ok(result) => call.resolve(json!({ "ok": true, "value": result })),
                        Err(err) => call.resolve(err.to_json()),
                    }
                }
            });
        }
    }

    // ---- SSH remote host management (direct local port-forwarding only; relay forbidden) ----
    handle_async(host, "desktop.ssh.discoverConfig", rt.clone(), |call| async move {
        match tokio::task::spawn_blocking(discover_ssh_config).await {
            Ok(entries) => call.resolve(json!({ "entries": entries })),
            Err(e) => call.reject(format!("ssh_discover_join: {e}")),
        }
    });
    {
        let ssh = Arc::clone(&ssh_manager);
        host.handle("desktop.ssh.list", move |call| {
            let (hosts, statuses) = ssh.list();
            call.resolve(json!({
                "hosts": hosts,
                "statuses": statuses,
            }));
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let srv = Arc::clone(&local_server);
        handle_async(host, "desktop.ssh.save", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let srv = Arc::clone(&srv);
            async move {
                let data = call.data().clone();
                let payload = data
                    .get("host")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or(data);
                let res = tokio::task::spawn_blocking(move || ssh.save_from_value(&payload))
                    .await
                    .map_err(|e| format!("ssh_save_join: {e}"))
                    .and_then(|r| r);
                match res {
                    Ok((saved, hosts)) => {
                        srv.notify_hosts_changed();
                        call.resolve(json!({
                            "host": saved,
                            "hosts": hosts,
                        }));
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let srv = Arc::clone(&local_server);
        let host_notify = host.clone();
        handle_async(host, "desktop.ssh.remove", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            let srv = Arc::clone(&srv);
            let host_notify = host_notify.clone();
            async move {
                let id = call
                    .data()
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if id.is_empty() {
                    call.reject("invalid_ssh_host");
                    return;
                }
                let conn_id = format!("ssh:{id}");
                let res = tokio::task::spawn_blocking(move || {
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.cancel_ssh_reconnect(&id);
                    }
                    let hosts = ssh.remove_host(&id)?;
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = guard.store.remove(&conn_id);
                    let old_tunnels = guard.stop_streams_for_host(&conn_id);
                    let has_pending = !guard.store.pending_retirements().is_empty();
                    let snap = guard.store.snapshot();
                    Ok::<_, String>((hosts, snap, old_tunnels, has_pending))
                })
                .await
                .map_err(|e| format!("ssh_remove_join: {e}"))
                .and_then(|r| r);
                match res {
                    Ok((hosts, snap, old_tunnels, has_pending)) => {
                        if !old_tunnels.is_empty() {
                            close_tunnels(&rt_clone, old_tunnels);
                        }
                        if has_pending {
                            let _ = host_notify.send("authorization.cache.pending", json!({}));
                        }
                        srv.notify_hosts_changed();
                        call.resolve(json!({
                            "hosts": hosts,
                            "snapshot": snap,
                        }));
                    }
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let srv = Arc::clone(&local_server);
        let host_notify = host.clone();
        handle_async(host, "desktop.ssh.connect", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            let srv = Arc::clone(&srv);
            let host_notify = host_notify.clone();
            async move {
                let args = call.data().clone();
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if id.is_empty() {
                    call.reject("invalid_ssh_host");
                    return;
                }
                let password = args
                    .get("password")
                    .and_then(Value::as_str)
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned);
                let select = args
                    .get("select")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let reuse_if_connected = args
                    .get("reuseIfConnected")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let conn_id = format!("ssh:{id}");
                {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard.cancel_ssh_reconnect(&id);
                }
                if reuse_if_connected
                    && password.is_none()
                    && let Some((_cfg, status, _local_url)) = ssh.healthy_active_tunnel(&id).await
                {
                    let reused = {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.store.get(&conn_id).is_some() {
                            if select {
                                let _ = guard.store.select(&conn_id);
                            }
                            guard
                                .store
                                .activate(&conn_id)
                                .ok()
                                .map(|(conn, scope)| (conn, scope, guard.store.snapshot()))
                        } else {
                            None
                        }
                    };
                    if let Some((conn, scope, snap)) = reused {
                        call.resolve(json!({
                            "status": status,
                            "connection": conn.public_value(),
                            "runtimeScope": scope,
                            "snapshot": snap,
                        }));
                        return;
                    }
                }
                let mut candidate_tokens: Vec<String> = Vec::new();
                if let Some(stored) = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .store
                        .get(&conn_id)
                        .map(|c| c.token.clone())
                        .filter(|t| !t.is_empty())
                } {
                    candidate_tokens.push(stored);
                }
                for legacy in lookup_legacy_ssh_tokens(&id) {
                    if !candidate_tokens.contains(&legacy) {
                        candidate_tokens.push(legacy);
                    }
                }

                let (cfg, local_url, token, remote_version) = match ssh
                    .establish_tunnel(&id, password.as_deref(), &candidate_tokens)
                    .await
                {
                    Ok(v) => v,
                    Err(e) => {
                        call.reject(e);
                        return;
                    }
                };

                let store_res = {
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.store.upsert_ssh(
                        &cfg.id,
                        cfg.label.clone(),
                        local_url.clone(),
                        token.clone(),
                        select,
                    ) {
                        Ok((conn, scope, credentials_changed)) => {
                            let old = if credentials_changed {
                                guard.stop_streams_for_host(&conn.id)
                            } else {
                                Vec::new()
                            };
                            let has_pending = !guard.store.pending_retirements().is_empty();
                            Ok((conn, scope, guard.store.snapshot(), old, has_pending))
                        }
                        Err(e) => Err(e),
                    }
                };

                match store_res {
                    Ok((conn, scope, snap, old_tunnels, has_pending)) => {
                        if !old_tunnels.is_empty() {
                            close_tunnels(&rt_clone, old_tunnels);
                        }
                        if has_pending {
                            let _ = host_notify.send("authorization.cache.pending", json!({}));
                        }
                        let status =
                            ssh.mark_connected(&id, &local_url, &conn.id, remote_version);
                        ssh.spawn_auto_check_if_enabled(id.clone(), token, rt_clone.clone());
                        srv.notify_hosts_changed();
                        call.resolve(json!({
                            "status": status,
                            "connection": conn.public_value(),
                            "runtimeScope": scope,
                            "snapshot": snap,
                        }));
                    }
                    Err(e) => {
                        let _ = ssh.disconnect(&id);
                        call.reject(e);
                    }
                }
            }
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        let srv = Arc::clone(&local_server);
        handle_async(host, "desktop.ssh.disconnect", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            let srv = Arc::clone(&srv);
            async move {
                let id = call
                    .data()
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if id.is_empty() {
                    call.reject("invalid_ssh_host");
                    return;
                }
                let conn_id = format!("ssh:{id}");
                let res = tokio::task::spawn_blocking(move || {
                    {
                        let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                        guard.cancel_ssh_reconnect(&id);
                    }
                    let status = ssh.disconnect(&id);
                    let mut guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = guard.store.disconnect(Some(&conn_id));
                    let old_tunnels = guard.stop_streams_for_host(&conn_id);
                    let snap = guard.store.snapshot();
                    (status, snap, old_tunnels)
                })
                .await;
                match res {
                    Ok((status, snap, old_tunnels)) => {
                        if !old_tunnels.is_empty() {
                            close_tunnels(&rt_clone, old_tunnels);
                        }
                        srv.notify_hosts_changed();
                        call.resolve(json!({
                            "status": status,
                            "snapshot": snap,
                        }));
                    }
                    Err(e) => call.reject(format!("ssh_disconnect_join: {e}")),
                }
            }
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        host.handle("desktop.ssh.status", move |call| {
            let id = call.data().get("id").and_then(Value::as_str);
            let statuses = ssh.status(id);
            call.resolve(json!({ "statuses": statuses }));
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        host.handle("desktop.ssh.logs", move |call| {
            let id = call
                .data()
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let lines = ssh.logs(id);
            call.resolve(json!({ "lines": lines }));
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        handle_async(host, "desktop.ssh.checkUpdate", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let st = Arc::clone(&st);
            async move {
                let args = call.data().clone();
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if id.is_empty() {
                    call.reject("invalid_ssh_host");
                    return;
                }
                let channel = args
                    .get("channel")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let conn_id = format!("ssh:{id}");
                let token = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .store
                        .get(&conn_id)
                        .map(|c| c.token.clone())
                        .unwrap_or_default()
                };
                match ssh.check_update(&id, channel, token).await {
                    Ok(outcome) => call.resolve(json!({
                        "status": outcome.status,
                        "remoteVersion": outcome.check.remote_version,
                        "targetVersion": outcome.check.target_version,
                        "updateAvailable": outcome.check.update_available,
                        "method": outcome.check.method,
                        "supported": outcome.check.supported,
                        "reason": outcome.check.reason,
                    })),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        handle_async(host, "desktop.ssh.upgrade", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            async move {
                let args = call.data().clone();
                let id = args
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if id.is_empty() {
                    call.reject("invalid_ssh_host");
                    return;
                }
                let target_version = args
                    .get("targetVersion")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let channel = args
                    .get("channel")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let conn_id = format!("ssh:{id}");
                let token = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .store
                        .get(&conn_id)
                        .map(|c| c.token.clone())
                        .unwrap_or_default()
                };
                match ssh.start_upgrade(&id, target_version, channel, token, rt_clone) {
                    Ok(status) => call.resolve(json!({ "status": status })),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
    {
        let ssh = Arc::clone(&ssh_manager);
        let st = Arc::clone(&state);
        let rt_clone = rt.clone();
        handle_async(host, "desktop.ssh.retryUpdate", rt.clone(), move |call| {
            let ssh = Arc::clone(&ssh);
            let st = Arc::clone(&st);
            let rt_clone = rt_clone.clone();
            async move {
                let id = call
                    .data()
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                if id.is_empty() {
                    call.reject("invalid_ssh_host");
                    return;
                }
                let conn_id = format!("ssh:{id}");
                let token = {
                    let guard = st.lock().unwrap_or_else(|e| e.into_inner());
                    guard
                        .store
                        .get(&conn_id)
                        .map(|c| c.token.clone())
                        .unwrap_or_default()
                };
                match ssh.retry_update(&id, token, rt_clone) {
                    Ok(status) => call.resolve(json!({ "status": status })),
                    Err(e) => call.reject(e),
                }
            }
        });
    }
}

fn is_speech_rate_only_body(body: Option<&Value>) -> bool {
    match body.and_then(Value::as_object) {
        Some(map) => map.len() == 1 && map.contains_key("speechRate"),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        collect_pasted_attachments, collect_pasted_attachments_classified, heic_filename_to_jpeg,
        is_heic_image, is_speech_rate_only_body, sanitize_attachment_filename,
        sniff_image_mime_from_header,
    };
    use serde_json::json;

    #[test]
    fn speech_rate_only_body_skips_invalidation() {
        assert!(is_speech_rate_only_body(Some(&json!({ "speechRate": 1.25 }))));
        assert!(!is_speech_rate_only_body(Some(&json!({
            "speechRate": 1.25,
            "voice": "zh_female_vv_uranus_bigtts"
        }))));
        assert!(!is_speech_rate_only_body(Some(&json!({ "apiKey": "secret" }))));
        assert!(!is_speech_rate_only_body(Some(&json!({}))));
        assert!(!is_speech_rate_only_body(None));
    }

    #[test]
    fn detects_and_renames_heic_attachments_for_jpeg_upload() {
        assert!(is_heic_image("image/heic", "photo.bin"));
        assert!(is_heic_image("IMAGE/HEIF", "photo"));
        assert!(is_heic_image("application/octet-stream", "IMG_001.HEIC"));
        assert!(!is_heic_image("image/png", "shot.png"));

        assert_eq!(heic_filename_to_jpeg("IMG_001.HEIC"), "IMG_001.jpg");
        assert_eq!(heic_filename_to_jpeg("live.heif"), "live.jpg");
        assert_eq!(heic_filename_to_jpeg("photo"), "photo.jpg");
        assert_eq!(heic_filename_to_jpeg("shot.png"), "shot.png");
    }

    #[test]
    fn sniffs_image_mime_for_extensionless_pasted_file_uri() {
        assert_eq!(
            sniff_image_mime_from_header(b"\x89PNG\r\n\x1a\n0000"),
            Some("image/png")
        );
        assert_eq!(
            sniff_image_mime_from_header(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some("image/jpeg")
        );
        assert_eq!(
            sniff_image_mime_from_header(b"RIFF\x00\x00\x00\x00WEBP"),
            Some("image/webp")
        );
        assert_eq!(sniff_image_mime_from_header(b"plain text"), None);

        let dir = std::env::temp_dir().join(format!("yuri-paste-sniff-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file_path = dir.join("clipboard_blob_01");
        std::fs::write(&file_path, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").expect("write png");
        let file_url = url::Url::from_file_path(&file_path).expect("file url").to_string();

        let staged = collect_pasted_attachments(&json!({
            "files": [],
            "uris": [file_url],
        }))
        .expect("collect pasted");
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].mime, "image/png");
        assert_eq!(
            sanitize_attachment_filename("clipboard_blob_01", &staged[0].mime),
            "clipboard_blob_01.png"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classifies_pasted_uris_into_small_raster_images_and_fallback_paths() {
        let dir = std::env::temp_dir().join(format!("yuri-paste-classify-{}", std::process::id()));
        let sub_dir = dir.join("folder");
        let _ = std::fs::create_dir_all(&sub_dir);

        let small_png = dir.join("small.png");
        let huge_png = dir.join("huge.png");
        let video_file = dir.join("demo.mp4");
        let empty_png = dir.join("empty.png");

        std::fs::write(&small_png, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR").expect("write small png");
        let mut huge_bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        huge_bytes.resize(64, 0);
        std::fs::write(&huge_png, &huge_bytes).expect("write huge png");
        std::fs::write(&video_file, b"ftypmp42").expect("write mp4");
        std::fs::write(&empty_png, b"").expect("write empty png");

        let to_url = |p: &std::path::Path| url::Url::from_file_path(p).expect("file url").to_string();
        let collected = collect_pasted_attachments_classified(&json!({
            "files": [],
            "uris": [
                to_url(&small_png),
                to_url(&huge_png),
                to_url(&video_file),
                to_url(&empty_png),
                to_url(&sub_dir),
            ],
            "imageOnlyUris": true,
            "imageMaxBytes": 32,
        }))
        .expect("classify pasted uris");

        assert_eq!(collected.staged.len(), 1);
        assert_eq!(collected.staged[0].path, small_png);
        assert_eq!(collected.staged[0].mime, "image/png");

        assert_eq!(collected.fallback_paths.len(), 4);
        assert_eq!(collected.fallback_paths[0].path, huge_png.to_string_lossy());
        assert!(!collected.fallback_paths[0].is_directory);
        assert_eq!(collected.fallback_paths[1].path, video_file.to_string_lossy());
        assert!(!collected.fallback_paths[1].is_directory);
        assert_eq!(collected.fallback_paths[2].path, empty_png.to_string_lossy());
        assert!(!collected.fallback_paths[2].is_directory);
        assert_eq!(collected.fallback_paths[3].path, sub_dir.to_string_lossy());
        assert!(collected.fallback_paths[3].is_directory);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn generation_wait_applies_to_local_and_single_hub_session_paths_only() {
        assert!(super::is_session_generate_path("/api/session/s/generate"));
        assert!(super::is_session_generate_path("/api/hosts/peer/api/session/s/generate?directory=%2Fwork"));
        assert!(!super::is_session_generate_path("/api/hosts/peer/api/session/s/prompt"));
        assert!(!super::is_session_generate_path("/api/hosts/peer/api/hosts/h/api/session/s/generate"));
        assert!(!super::is_session_generate_path("/api/hosts/peer?path=/api/session/s/generate"));
    }

    #[test]
    fn matches_only_session_message_page_paths_for_projection_header() {
        assert!(super::is_session_message_page_path("/api/session/ses_123/message"));
        assert!(super::is_session_message_page_path(
            "/api/session/ses_123/message?directory=%2Frepo&limit=20&order=desc"
        ));
        assert!(!super::is_session_message_page_path("/api/session/ses_123/message/msg_1"));
        assert!(!super::is_session_message_page_path("/api/session//message"));
        assert!(!super::is_session_message_page_path("/api/session/ses_123"));
    }

    #[test]
    fn relay_request_headers_allowlist_forwards_attachment_metadata_only() {
        let headers = super::extract_relay_request_headers(&json!({
            "contentType": "text/markdown",
            "headers": {
                "x-yuri-mime": "text/markdown",
                "x-yuri-content-length": "42",
                "x-yuri-sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "x-yuri-filename": "onboarding.md",
                "authorization": "Bearer secret-should-drop",
                "cookie": "yuri_ui=secret-should-drop",
                "x-yuri-target-instance": "should-drop",
            }
        }));
        assert_eq!(headers.get("content-type").map(String::as_str), Some("text/markdown"));
        assert_eq!(headers.get("x-yuri-mime").map(String::as_str), Some("text/markdown"));
        assert_eq!(headers.get("x-yuri-content-length").map(String::as_str), Some("42"));
        assert_eq!(
            headers.get("x-yuri-sha256").map(String::as_str),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(headers.get("x-yuri-filename").map(String::as_str), Some("onboarding.md"));
        assert!(!headers.contains_key("authorization"));
        assert!(!headers.contains_key("cookie"));
        assert!(!headers.contains_key("x-yuri-target-instance"));

        let sanitized = super::extract_relay_request_headers(&json!({
            "contentType": "text/plain\r\nX-Injected: 1",
            "headers": {
                "x-yuri-filename": "bad\nname.md",
                "x-yuri-sha256": ""
            }
        }));
        assert!(sanitized.is_empty());
    }

    #[test]
    fn stages_remote_non_image_file_uris_up_to_file_max_bytes_and_classifies_directories() {
        let dir = std::env::temp_dir().join(format!("yuri-remote-paste-{}", std::process::id()));
        let sub_dir = dir.join("folder");
        let _ = std::fs::create_dir_all(&sub_dir);
        let zip_path = dir.join("archive.zip");
        std::fs::write(&zip_path, b"PK\x03\x04hello-zip").expect("write zip");

        let to_url = |p: &std::path::Path| url::Url::from_file_path(p).expect("file url").to_string();
        let collected = collect_pasted_attachments_classified(&json!({
            "files": [],
            "uris": [to_url(&zip_path), to_url(&sub_dir)],
            "imageOnlyUris": false,
            "classifyUris": true,
            "fileMaxBytes": super::PROMPT_ATTACHMENT_UPLOAD_LIMIT,
        }))
        .expect("stage remote zip");

        assert_eq!(collected.staged.len(), 1);
        assert_eq!(collected.staged[0].path, zip_path);
        assert_eq!(collected.fallback_paths.len(), 1);
        assert!(collected.fallback_paths[0].is_directory);
        assert!(!collected.truncated);

        let capped = collect_pasted_attachments_classified(&json!({
            "files": [],
            "uris": [to_url(&zip_path), to_url(&zip_path), to_url(&zip_path)],
            "imageOnlyUris": false,
            "classifyUris": true,
            "fileMaxBytes": super::PROMPT_ATTACHMENT_UPLOAD_LIMIT,
            "maxCount": 2,
        }))
        .expect("stage capped remote zips");
        assert_eq!(capped.staged.len(), 2);
        assert!(capped.truncated);

        let too_large = collect_pasted_attachments_classified(&json!({
            "files": [],
            "uris": [to_url(&zip_path)],
            "imageOnlyUris": false,
            "classifyUris": true,
            "fileMaxBytes": 4,
        }));
        assert!(matches!(too_large, Err("attachment_too_large")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn streams_file_hash_and_http_put_with_exact_content_length() {
        use std::io::{Read, Write};
        let dir = std::env::temp_dir().join(format!("yuri-stream-put-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file_path = dir.join("payload.zip");
        let payload = vec![0x5a_u8; 200 * 1024 + 13];
        std::fs::write(&file_path, &payload).expect("write payload");

        let (size, digest) =
            super::hash_file_streaming(&file_path, super::PROMPT_ATTACHMENT_UPLOAD_LIMIT)
                .expect("stream hash");
        assert_eq!(size, payload.len() as u64);
        assert_eq!(digest, crate::resources::sha256_hex(&payload));

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let expected_len = payload.len();
        let expected_digest = digest.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut raw = Vec::new();
            let mut buf = [0u8; 8192];
            let header_end = loop {
                let n = stream.read(&mut buf).expect("read head");
                assert!(n > 0);
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&raw[..header_end]).to_ascii_lowercase();
            assert!(head.contains(&format!("content-length: {expected_len}\r\n")));
            assert!(head.contains(&format!("x-yuri-sha256: {expected_digest}\r\n")));
            let mut body = raw[header_end..].to_vec();
            while body.len() < expected_len {
                let n = stream.read(&mut buf).expect("read body");
                assert!(n > 0);
                body.extend_from_slice(&buf[..n]);
            }
            assert_eq!(body.len(), expected_len);
            let resp_body = format!(
                r#"{{"success":true,"path":"/tmp/yuri-prompt-attachments/{expected_digest}.zip","size":{expected_len},"sha256":"{expected_digest}"}}"#
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let conn = crate::store::SavedConnection {
            id: "ssh:box".to_owned(),
            label: "Box".to_owned(),
            url: format!("http://{addr}"),
            token: String::new(),
            last_used_at: 0.0,
            relay: None,
            ssh_host_id: Some("box".to_owned()),
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        let mut extra = std::collections::HashMap::new();
        extra.insert("content-type".to_owned(), "application/zip".to_owned());
        extra.insert("x-yuri-sha256".to_owned(), digest.clone());
        let rt = tokio::runtime::Runtime::new().expect("rt");
        let (status, _ct, resp_bytes) = rt
            .block_on(super::perform_http_put_file(
                &conn,
                "/api/fs/prompt-attachments/att-1?storage=temporary",
                file_path.clone(),
                size,
                extra,
            ))
            .expect("put file");
        server.join().expect("server join");
        assert_eq!(status, 200);
        let decoded: serde_json::Value = serde_json::from_slice(&resp_bytes).expect("json");
        assert_eq!(decoded["size"].as_u64(), Some(size));
        assert_eq!(decoded["sha256"].as_str(), Some(digest.as_str()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stream_host_file_to_path_downloads_large_files_above_32_mib_and_cleans_up_on_error() {
        use std::collections::HashMap;
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use crate::os::random_uuid;
        use crate::store::SavedConnection;

        assert_eq!(
            super::parse_content_range_total("bytes 0-1023/4096"),
            Some(4096)
        );
        assert_eq!(super::parse_content_range_total("bytes */0"), Some(0));
        assert_eq!(super::parse_content_range_total("bytes 0-10/*"), None);

        let dir = std::env::temp_dir().join(format!("yuri-stream-dl-{}", random_uuid()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        // 34 MiB > RESOURCE_BINARY_LIMIT (25 MiB) and > perform_http_raw 32 MiB cap.
        let total_bytes: usize = 34 * 1024 * 1024;
        let chunk = vec![0x5Au8; 1024 * 1024];

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut req_buf = [0u8; 4096];
                let n = stream.read(&mut req_buf).expect("read req");
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.contains("missing.mp4") {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    continue;
                }
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {total_bytes}\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(header.as_bytes()).expect("write header");
                for _ in 0..(total_bytes / chunk.len()) {
                    stream.write_all(&chunk).expect("write chunk");
                }
            }
        });

        let conn = SavedConnection {
            id: "ssh:box".to_owned(),
            label: "box".to_owned(),
            url: format!("http://127.0.0.1:{}", addr.port()),
            token: "tok".to_owned(),
            last_used_at: 0.0,
            relay: None,
            ssh_host_id: Some("box".to_owned()),
            editor_version: None,
            authorization_id: None,
            transport_id: None,
        };
        let rt = tokio::runtime::Runtime::new().expect("rt");

        // 1) Large 34 MiB streaming download succeeds without hitting 25 MiB / 32 MiB caps.
        let dest = dir.join("big-video.mp4");
        let written = rt
            .block_on(super::stream_host_file_to_path(
                &conn,
                None,
                "/api/fs/raw?path=%2Fremote%2Fbig-video.mp4",
                HashMap::new(),
                dest.clone(),
            ))
            .expect("stream download");
        assert_eq!(written, total_bytes as u64);
        assert_eq!(std::fs::metadata(&dest).expect("meta").len(), total_bytes as u64);

        // 2) HTTP 404 failure leaves destination untouched and removes any temp file.
        let existing = dir.join("keep.mp4");
        std::fs::write(&existing, b"original").expect("seed existing");
        let err = rt
            .block_on(super::stream_host_file_to_path(
                &conn,
                None,
                "/api/fs/raw?path=%2Fremote%2Fmissing.mp4",
                HashMap::new(),
                existing.clone(),
            ))
            .expect_err("expected 404");
        assert_eq!(err, "download_http_404");
        assert_eq!(std::fs::read(&existing).expect("read"), b"original");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .expect("readdir")
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().starts_with(".yuri-dl-"))
            .collect();
        assert!(leftovers.is_empty(), "temp download files were not cleaned up");

        server.join().expect("server join");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
