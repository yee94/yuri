use std::path::Path;

use serde_json::{Map, Value, json};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopClientMetadata {
    pub version: String,
    pub build: String,
    pub updates_supported: bool,
    pub channels: Map<String, Value>,
}

impl Default for DesktopClientMetadata {
    fn default() -> Self {
        let version = std::env::var("YURI_NSH_CLIENT_VERSION")
            .ok()
            .map(|v| v.trim().trim_start_matches(['v', 'V']).to_owned())
            .filter(|v| !v.is_empty() && v != "0.0.0")
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
        Self {
            version,
            build: "1".to_owned(),
            updates_supported: false,
            channels: Map::new(),
        }
    }
}

impl DesktopClientMetadata {
    pub fn with_running_package(mut self, version: String, build: u64) -> Self {
        if !version.trim().is_empty() {
            self.version = version;
        }
        self.build = build.to_string();
        self
    }

    pub fn to_client_metadata_json(&self) -> Value {
        json!({
            "schemaVersion": 1,
            "version": self.version,
            "build": self.build,
            "updates": {
                "status": if self.updates_supported { "supported" } else { "unsupported" },
            },
        })
    }
}

/// Reads the shipped `assets/nsh-updater.json` from the desktop bundle directory.
/// Development runs without an updater config cleanly fall back to default metadata.
pub fn read_shipped_updater_metadata(bundle_dir: &Path) -> DesktopClientMetadata {
    let config_path = bundle_dir.join("assets").join("nsh-updater.json");
    let Ok(raw) = std::fs::read_to_string(&config_path) else {
        return DesktopClientMetadata::default();
    };
    parse_updater_metadata(&raw)
}

pub fn parse_updater_metadata(raw: &str) -> DesktopClientMetadata {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return DesktopClientMetadata::default();
    };
    let Some(obj) = val.as_object() else {
        return DesktopClientMetadata::default();
    };

    let mut meta = DesktopClientMetadata::default();
    if let Some(version) = obj.get("version").and_then(Value::as_str)
        && !version.trim().is_empty()
    {
        meta.version = version.trim().to_owned();
    }
    if let Some(build) = obj.get("build").and_then(Value::as_u64) {
        meta.build = build.to_string();
    } else if let Some(build) = obj.get("build").and_then(Value::as_str)
        && !build.trim().is_empty()
    {
        meta.build = build.trim().to_owned();
    }

    let has_public_key = obj
        .get("publicKey")
        .and_then(Value::as_str)
        .is_some_and(|k| !k.trim().is_empty());
    let has_url = obj
        .get("url")
        .and_then(Value::as_str)
        .is_some_and(|u| u.starts_with("https://"));
    let has_roots = obj
        .get("packages")
        .and_then(|p| p.get("roots"))
        .and_then(Value::as_array)
        .is_some_and(|roots| {
            roots
                .iter()
                .any(|r| r.as_str().is_some_and(|s| !s.trim().is_empty()))
        });
    meta.updates_supported = has_public_key && (has_url || has_roots);

    if let Some(channels) = obj.get("channels").and_then(Value::as_object) {
        for (name, url_val) in channels {
            if let Some(url) = url_val.as_str()
                && url.starts_with("https://")
            {
                meta.channels
                    .insert(name.clone(), Value::String(url.to_owned()));
            }
        }
    }

    meta
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_shipped_desktop_updater_config_and_channels() {
        let raw = r#"{
            "id": "com.yee94.yuri.nsh",
            "name": "Yuri",
            "version": "0.4.0-beta.36",
            "build": 1150,
            "url": "https://updates.example.com/nsh-ota/desktop/1/stable/latest.json",
            "channels": {
                "beta": "https://updates.example.com/nsh-ota/desktop/1/beta/latest.json",
                "insecure": "http://updates.example.com/insecure.json"
            },
            "publicKey": "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
            "packages": {
                "roots": ["AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI="],
                "source": "runtime"
            }
        }"#;

        let meta = parse_updater_metadata(raw);
        assert_eq!(meta.version, "0.4.0-beta.36");
        assert_eq!(meta.build, "1150");
        assert!(meta.updates_supported);
        assert_eq!(
            meta.channels.get("beta").and_then(Value::as_str),
            Some("https://updates.example.com/nsh-ota/desktop/1/beta/latest.json")
        );
        assert!(!meta.channels.contains_key("insecure"));

        let running = meta.with_running_package("0.4.0-beta.37".into(), 1155);
        assert_eq!(
            running.to_client_metadata_json(),
            json!({
                "schemaVersion": 1,
                "version": "0.4.0-beta.37",
                "build": "1155",
                "updates": { "status": "supported" },
            })
        );
    }

    #[test]
    fn missing_or_malformed_updater_config_defaults_to_unsupported() {
        let meta = parse_updater_metadata("not json");
        assert!(!meta.updates_supported);
        assert!(meta.channels.is_empty());
        assert_eq!(
            meta.to_client_metadata_json()["updates"]["status"],
            "unsupported"
        );
    }

    #[test]
    fn launch_attaches_shipped_updater_config_when_present() {
        let unique = format!(
            "yuri-nsh-desktop-ota-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );
        let dir = std::env::temp_dir().join(unique);
        let assets = dir.join("assets");
        let support = dir.join("support");
        std::fs::create_dir_all(&assets).expect("create assets");
        std::fs::create_dir_all(&support).expect("create support");

        let config_bytes = br#"{
            "id": "com.yee94.yuri.nsh",
            "name": "Yuri",
            "version": "0.4.0-beta.36",
            "build": 1150,
            "url": "https://updates.example.com/nsh-ota/desktop/1/stable/latest.json",
            "channels": {
                "beta": "https://updates.example.com/nsh-ota/desktop/1/beta/latest.json"
            },
            "publicKey": "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
            "packages": {
                "roots": ["AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI="],
                "source": "runtime"
            }
        }"#;
        std::fs::write(assets.join("nsh-updater.json"), config_bytes).expect("write updater config");

        let mut shipped = nsh_engine::Bundle::source("export default () => null;".to_owned());
        shipped.app_id = Some("com.yee94.yuri.nsh".to_owned());

        let launch = nsh_engine::updates::launch(
            shipped,
            &dir,
            Some(&support),
            &crate::platform::host_profile(),
        );
        assert!(launch.package.is_none());
        assert_eq!(launch.assets, assets);
        assert_eq!(
            launch.bundle.updater_config.as_deref(),
            Some(&config_bytes[..])
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
