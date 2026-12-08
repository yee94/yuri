use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use p256::SecretKey;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::pkcs8::DecodePrivateKey;
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;
use yuri_relay_core::{PushEnv, encode_b64url};

use crate::config::{ApnsAppConfig, ApnsConfig};
use crate::now_ms;

const APNS_PRODUCTION_HOST: &str = "https://api.push.apple.com";
const APNS_SANDBOX_HOST: &str = "https://api.sandbox.push.apple.com";
const JWT_TTL_MS: u64 = 50 * 60 * 1000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_RESPONSE_BYTES: usize = 4_096;

#[derive(Debug, Clone, Copy)]
pub struct ApnsSendOutcome {
    pub ok: bool,
    pub drop: bool,
}

#[derive(Debug, Clone)]
pub struct ApnsSendInput<'a> {
    pub token: &'a str,
    pub bundle_id: &'a str,
    pub env: PushEnv,
    pub payload: &'a Value,
    pub collapse_id: Option<&'a str>,
    pub is_live_activity: bool,
}

#[derive(Serialize)]
struct JwtHeader<'a> {
    alg: &'static str,
    kid: &'a str,
}

#[derive(Serialize)]
struct JwtClaims<'a> {
    iss: &'a str,
    iat: u64,
}

struct CachedJwt {
    token: String,
    issued_at_ms: u64,
}

const SESSION_TTL_MS: u64 = 30 * 60 * 1000;

struct ManagedClient {
    client: Client,
    created_at_ms: u64,
}

struct AppClient {
    bundle_id: String,
    key_id: String,
    team_id: String,
    signing_key: SigningKey,
    cached_jwt: Mutex<Option<CachedJwt>>,
    sandbox_client: Mutex<ManagedClient>,
    production_client: Mutex<ManagedClient>,
    endpoint_override: Option<String>,
}

impl AppClient {
    fn build_http_client() -> Result<Client, String> {
        Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .pool_idle_timeout(Duration::from_secs(30 * 60))
            .pool_max_idle_per_host(8)
            .http2_adaptive_window(true)
            .build()
            .map_err(|e| format!("Failed to build APNs HTTP client: {e}"))
    }

    fn new(app: &ApnsAppConfig, endpoint_override: Option<String>) -> Result<Self, String> {
        let secret_key = SecretKey::from_pkcs8_pem(&app.p8)
            .map_err(|_| "Invalid APNs key".to_string())?;
        let signing_key = SigningKey::from(&secret_key);
        let now = now_ms();

        Ok(Self {
            bundle_id: app.bundle_id.clone(),
            key_id: app.key_id.clone(),
            team_id: app.team_id.clone(),
            signing_key,
            cached_jwt: Mutex::new(None),
            sandbox_client: Mutex::new(ManagedClient {
                client: Self::build_http_client()?,
                created_at_ms: now,
            }),
            production_client: Mutex::new(ManagedClient {
                client: Self::build_http_client()?,
                created_at_ms: now,
            }),
            endpoint_override,
        })
    }

    fn sign_jwt(&self, now: u64) -> String {
        let header_json = serde_json::to_vec(&JwtHeader {
            alg: "ES256",
            kid: &self.key_id,
        })
        .expect("serializable JWT header");
        let claims_json = serde_json::to_vec(&JwtClaims {
            iss: &self.team_id,
            iat: now / 1000,
        })
        .expect("serializable JWT claims");

        let header_b64 = encode_b64url(&header_json);
        let claims_b64 = encode_b64url(&claims_json);
        let signing_input = format!("{header_b64}.{claims_b64}");

        let signature: Signature = self.signing_key.sign(signing_input.as_bytes());
        let sig_bytes = signature.to_bytes();
        let sig_b64 = encode_b64url(sig_bytes.as_slice());

        format!("{signing_input}.{sig_b64}")
    }

    fn get_jwt(&self, force: bool) -> String {
        let now = now_ms();
        let mut guard = self.cached_jwt.lock().expect("jwt mutex");
        if !force
            && let Some(cached) = guard.as_ref()
            && now.saturating_sub(cached.issued_at_ms) < JWT_TTL_MS
        {
            return cached.token.clone();
        }
        let token = self.sign_jwt(now);
        *guard = Some(CachedJwt {
            token: token.clone(),
            issued_at_ms: now,
        });
        token
    }

    fn base_url(&self, env: PushEnv) -> &str {
        if let Some(override_url) = self.endpoint_override.as_deref() {
            return override_url;
        }
        match env {
            PushEnv::Production => APNS_PRODUCTION_HOST,
            PushEnv::Sandbox => APNS_SANDBOX_HOST,
        }
    }

    fn client_for(&self, env: PushEnv) -> Client {
        let slot = match env {
            PushEnv::Production => &self.production_client,
            PushEnv::Sandbox => &self.sandbox_client,
        };
        let now = now_ms();
        let mut guard = slot.lock().expect("apns client mutex");
        if now.saturating_sub(guard.created_at_ms) >= SESSION_TTL_MS
            && let Ok(fresh) = Self::build_http_client()
        {
            *guard = ManagedClient {
                client: fresh,
                created_at_ms: now,
            };
        }
        guard.client.clone()
    }

    async fn dispatch(&self, input: &ApnsSendInput<'_>, force_jwt: bool) -> DispatchOutcome {
        let jwt = self.get_jwt(force_jwt);
        let url = format!("{}/3/device/{}", self.base_url(input.env), input.token);
        let topic = if input.is_live_activity {
            format!("{}.push-type.liveactivity", self.bundle_id)
        } else {
            self.bundle_id.clone()
        };
        let push_type = if input.is_live_activity {
            "liveactivity"
        } else {
            "alert"
        };

        let body_bytes = match serde_json::to_vec(input.payload) {
            Ok(b) => b,
            Err(_) => return DispatchOutcome::Failed,
        };

        let mut req = self
            .client_for(input.env)
            .post(&url)
            .header("authorization", format!("bearer {jwt}"))
            .header("apns-topic", topic)
            .header("apns-push-type", push_type)
            .header("apns-priority", "10")
            .header("content-type", "application/json")
            .body(body_bytes);

        if !input.is_live_activity
            && let Some(collapse_id) = input.collapse_id
            && !collapse_id.is_empty()
        {
            req = req.header("apns-collapse-id", collapse_id);
        }

        let mut resp = match req.send().await {
            Ok(r) => r,
            Err(_) => return DispatchOutcome::Failed,
        };

        let status = resp.status().as_u16();
        if status == 200 {
            return DispatchOutcome::Ok;
        }

        let mut collected = Vec::new();
        while collected.len() < MAX_RESPONSE_BYTES {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let take = (MAX_RESPONSE_BYTES - collected.len()).min(chunk.len());
                    collected.extend_from_slice(&chunk[..take]);
                }
                _ => break,
            }
        }

        let reason = serde_json::from_slice::<Value>(&collected)
            .ok()
            .and_then(|v| v.get("reason").and_then(|r| r.as_str()).map(str::to_string))
            .unwrap_or_default();

        if reason == "ExpiredProviderToken" {
            return DispatchOutcome::Expired;
        }
        if status == 410
            || matches!(
                reason.as_str(),
                "BadDeviceToken" | "Unregistered" | "DeviceTokenNotForTopic"
            )
        {
            return DispatchOutcome::Drop;
        }
        DispatchOutcome::Failed
    }

    async fn send(&self, input: &ApnsSendInput<'_>) -> ApnsSendOutcome {
        match self.dispatch(input, false).await {
            DispatchOutcome::Ok => ApnsSendOutcome {
                ok: true,
                drop: false,
            },
            DispatchOutcome::Drop => ApnsSendOutcome {
                ok: false,
                drop: true,
            },
            DispatchOutcome::Failed => ApnsSendOutcome {
                ok: false,
                drop: false,
            },
            DispatchOutcome::Expired => match self.dispatch(input, true).await {
                DispatchOutcome::Ok => ApnsSendOutcome {
                    ok: true,
                    drop: false,
                },
                DispatchOutcome::Drop => ApnsSendOutcome {
                    ok: false,
                    drop: true,
                },
                DispatchOutcome::Failed | DispatchOutcome::Expired => ApnsSendOutcome {
                    ok: false,
                    drop: false,
                },
            },
        }
    }
}

enum DispatchOutcome {
    Ok,
    Drop,
    Expired,
    Failed,
}

pub struct ApnsProvider {
    default_bundle_id: String,
    apps: HashMap<String, AppClient>,
}

impl ApnsProvider {
    pub fn new(config: &ApnsConfig) -> Result<Self, String> {
        let mut apps = HashMap::new();
        for app in config.all_apps() {
            let client = AppClient::new(app, config.endpoint_override.clone())?;
            apps.insert(app.bundle_id.clone(), client);
        }
        Ok(Self {
            default_bundle_id: config.primary.bundle_id.clone(),
            apps,
        })
    }

    pub fn default_bundle_id(&self) -> &str {
        &self.default_bundle_id
    }

    pub async fn send(&self, input: ApnsSendInput<'_>) -> ApnsSendOutcome {
        let Some(app) = self.apps.get(input.bundle_id) else {
            return ApnsSendOutcome {
                ok: false,
                drop: false,
            };
        };
        app.send(&input).await
    }
}
