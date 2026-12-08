use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::thread;

use rusqlite::{Connection, OptionalExtension, params};
use tokio::sync::{mpsc, oneshot};

const BUSY_TIMEOUT_MS: u64 = 5_000;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenRecord {
    pub server_id: String,
    pub platform: String,
    pub updated_at: i64,
    pub bundle_id: Option<String>,
}

enum DbCmd {
    Upsert {
        token: String,
        record: TokenRecord,
        reply: oneshot::Sender<Result<(), String>>,
    },
    DeleteIfMatch {
        token: String,
        expected: TokenRecord,
        reply: oneshot::Sender<Result<bool, String>>,
    },
    Close {
        reply: oneshot::Sender<()>,
    },
}

pub struct TokenStore {
    cache: Arc<RwLock<HashMap<String, TokenRecord>>>,
    tx: mpsc::UnboundedSender<DbCmd>,
}

impl TokenStore {
    pub fn open(database_path: &str, max_tokens: usize) -> Result<Self, String> {
        if database_path.is_empty() || database_path.contains('\0') {
            return Err("Invalid database path".to_string());
        }
        let conn = if database_path == ":memory:" {
            Connection::open_in_memory().map_err(|e| format!("Failed to open sqlite: {e}"))?
        } else {
            let path = Path::new(database_path);
            if let Some(parent) = path.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create sqlite directory: {e}"))?;
            }
            Connection::open(path).map_err(|e| format!("Failed to open sqlite: {e}"))?
        };

        conn.execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = {BUSY_TIMEOUT_MS};
             {SCHEMA};"
        ))
        .map_err(|e| format!("Failed to initialize sqlite schema: {e}"))?;

        // Migrate legacy DBs missing bundle_id column.
        let has_bundle_id = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(push_tokens)")
                .map_err(|e| format!("Failed to inspect sqlite schema: {e}"))?;
            let names = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|e| format!("Failed to query table_info: {e}"))?;
            let mut found = false;
            for name in names {
                if name.map_err(|e| format!("table_info row error: {e}"))? == "bundle_id" {
                    found = true;
                    break;
                }
            }
            found
        };
        if !has_bundle_id {
            conn.execute_batch("ALTER TABLE push_tokens ADD COLUMN bundle_id TEXT")
                .map_err(|e| format!("Failed to add bundle_id column: {e}"))?;
        }

        // Warm up in-memory cache and enforce max_tokens capacity.
        let mut initial = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT token, server_id, platform, updated_at, bundle_id FROM push_tokens LIMIT ?1",
                )
                .map_err(|e| format!("Failed to query existing tokens: {e}"))?;
            let limit = (max_tokens as i64).saturating_add(1);
            let rows = stmt
                .query_map(params![limit], |row| {
                    let token: String = row.get(0)?;
                    let server_id: String = row.get(1)?;
                    let platform: String = row.get(2)?;
                    let updated_at: i64 = row.get(3)?;
                    let bundle_id: Option<String> = row.get(4)?;
                    let bundle_id = bundle_id.filter(|s| !s.is_empty());
                    Ok((
                        token,
                        TokenRecord {
                            server_id,
                            platform,
                            updated_at,
                            bundle_id,
                        },
                    ))
                })
                .map_err(|e| format!("Failed to read existing tokens: {e}"))?;
            for row in rows {
                let (token, record) = row.map_err(|e| format!("Token row decode error: {e}"))?;
                initial.insert(token, record);
                if initial.len() > max_tokens {
                    return Err("token capacity exceeded".to_string());
                }
            }
        }

        let cache = Arc::new(RwLock::new(initial));
        let (tx, mut rx) = mpsc::unbounded_channel::<DbCmd>();

        thread::Builder::new()
            .name("yuri-push-sqlite".to_string())
            .spawn(move || {
                while let Some(cmd) = rx.blocking_recv() {
                    match cmd {
                        DbCmd::Upsert {
                            token,
                            record,
                            reply,
                        } => {
                            let res = conn
                                .execute(
                                    "INSERT INTO push_tokens (token, server_id, platform, updated_at, bundle_id)
                                     VALUES (?1, ?2, ?3, ?4, ?5)
                                     ON CONFLICT(token) DO UPDATE SET
                                       server_id = excluded.server_id,
                                       platform = excluded.platform,
                                       updated_at = excluded.updated_at,
                                       bundle_id = excluded.bundle_id",
                                    params![
                                        token,
                                        record.server_id,
                                        record.platform,
                                        record.updated_at,
                                        record.bundle_id,
                                    ],
                                )
                                .map(|_| ())
                                .map_err(|e| e.to_string());
                            let _ = reply.send(res);
                        }
                        DbCmd::DeleteIfMatch {
                            token,
                            expected,
                            reply,
                        } => {
                            let res = conn
                                .execute(
                                    "DELETE FROM push_tokens WHERE token = ?1 AND server_id = ?2 AND platform = ?3 AND updated_at = ?4 AND bundle_id IS ?5",
                                    params![
                                        token,
                                        expected.server_id,
                                        expected.platform,
                                        expected.updated_at,
                                        expected.bundle_id,
                                    ],
                                )
                                .map(|affected| affected > 0)
                                .map_err(|e| e.to_string());
                            let _ = reply.send(res);
                        }
                        DbCmd::Close { reply } => {
                            let _: Result<Option<i64>, _> = conn
                                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                                .optional();
                            drop(conn);
                            let _ = reply.send(());
                            break;
                        }
                    }
                }
            })
            .map_err(|e| format!("Failed to spawn sqlite writer thread: {e}"))?;

        Ok(Self { cache, tx })
    }

    pub fn get(&self, token: &str) -> Option<TokenRecord> {
        self.cache
            .read()
            .ok()
            .and_then(|guard| guard.get(token).cloned())
    }

    pub fn count(&self) -> usize {
        self.cache.read().map(|guard| guard.len()).unwrap_or(0)
    }

    pub async fn upsert(&self, token: String, record: TokenRecord) -> Result<(), String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(DbCmd::Upsert {
                token: token.clone(),
                record: record.clone(),
                reply: reply_tx,
            })
            .map_err(|_| "store closed".to_string())?;
        reply_rx
            .await
            .map_err(|_| "store closed".to_string())??;
        if let Ok(mut guard) = self.cache.write() {
            guard.insert(token, record);
        }
        Ok(())
    }

    pub async fn delete_if_match(&self, token: &str, expected: &TokenRecord) -> Result<(), String> {
        {
            let guard = self
                .cache
                .read()
                .map_err(|_| "store poisoned".to_string())?;
            match guard.get(token) {
                Some(current) if current == expected => {}
                _ => return Ok(()),
            }
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(DbCmd::DeleteIfMatch {
                token: token.to_string(),
                expected: expected.clone(),
                reply: reply_tx,
            })
            .map_err(|_| "store closed".to_string())?;
        let deleted = reply_rx
            .await
            .map_err(|_| "store closed".to_string())??;
        if deleted
            && let Ok(mut guard) = self.cache.write()
            && guard.get(token) == Some(expected)
        {
            guard.remove(token);
        }
        Ok(())
    }

    pub async fn close(&self) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self.tx.send(DbCmd::Close { reply: reply_tx }).is_ok() {
            let _ = reply_rx.await;
        }
    }
}
