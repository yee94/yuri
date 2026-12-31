use super::{SshHostConfig, home_dir, validate_ssh_host_config};
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashSet, fs, io, path::Path};

#[derive(Serialize)]
struct Entry {
    label: Option<String>,
    #[serde(flatten)]
    config: SshHostConfig,
}

#[derive(Default, Serialize)]
struct Catalog {
    hosts: Vec<Entry>,
    partial: bool,
    #[serde(skip)]
    visited: HashSet<std::path::PathBuf>,
}

impl Catalog {
    fn add(&mut self, config: SshHostConfig, label: Option<String>) {
        if validate_ssh_host_config(&config).is_err() {
            self.partial = true;
        } else if !self.hosts.iter().any(|h| h.config == config) {
            self.hosts.push(Entry { label, config });
        }
    }

    // Only read explicit destinations. OpenSSH resolves HostName, keys and Match rules at deployment.
    fn config(&mut self, base: &Path, file: &Path, depth: usize) {
        let path = match file.canonicalize() {
            Ok(path) => path,
            Err(e) => {
                self.partial |= e.kind() != io::ErrorKind::NotFound;
                return;
            }
        };
        if depth > 16 || self.visited.len() >= 512 {
            self.partial = true;
            return;
        }
        if !self.visited.insert(path.clone()) || !path.is_file() {
            return;
        }
        let Ok(text) = fs::read_to_string(path) else {
            self.partial = true;
            return;
        };
        for line in text.lines() {
            let line = line.split('#').next().unwrap_or_default().trim();
            let Some((key, args)) = line.split_once([' ', '\t', '=']) else {
                continue;
            };
            let args = args.trim_start().trim_start_matches('=');
            if key.eq_ignore_ascii_case("host") {
                for name in args.split_whitespace() {
                    let name = name.trim_matches('"');
                    if name.starts_with('!') || name.contains(['*', '?', '[']) {
                        continue;
                    }
                    self.add(
                        SshHostConfig {
                            host: name.into(),
                            user: None,
                            port: None,
                            proxy_jump: None,
                            identity_file: None,
                            remote_port: None,
                        },
                        None,
                    );
                }
            } else if key.eq_ignore_ascii_case("include") {
                for spec in args.split_whitespace() {
                    let spec = spec.trim_matches('"');
                    let include = match spec.strip_prefix("~/") {
                        Some(rest) => base.parent().unwrap_or(base).join(rest),
                        None => base.join(spec),
                    };
                    let pattern = include
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or_default();
                    if !pattern.contains(['*', '?']) {
                        self.config(base, &include, depth + 1);
                        continue;
                    }
                    let dir = include.parent().unwrap_or(base);
                    let entries = match fs::read_dir(dir) {
                        Ok(entries) => entries,
                        Err(e) => {
                            self.partial |= e.kind() != io::ErrorKind::NotFound;
                            continue;
                        }
                    };
                    let mut paths = entries
                        .flatten()
                        .filter(|e| {
                            let name = e.file_name();
                            let name = name.to_string_lossy();
                            (!name.starts_with('.') || pattern.starts_with('.'))
                                && matches_name(pattern.as_bytes(), name.as_bytes())
                        })
                        .map(|e| e.path())
                        .collect::<Vec<_>>();
                    paths.sort();
                    for path in paths {
                        self.config(base, &path, depth + 1);
                    }
                }
            }
        }
    }
}

fn matches_name(pattern: &[u8], name: &[u8]) -> bool {
    let (mut i, mut j, mut star) = (0, 0, None);
    while j < name.len() {
        if pattern.get(i) == Some(&b'*') {
            i += 1;
            star = Some((i, j));
        } else if pattern.get(i).is_some_and(|c| *c == b'?' || *c == name[j]) {
            i += 1;
            j += 1;
        } else if let Some((next, start)) = star {
            i = next;
            j = start + 1;
            star = Some((i, j));
        } else {
            return false;
        }
    }
    pattern[i..].iter().all(|c| *c == b'*')
}

fn collect(data: &Path, home: Option<&Path>) -> Catalog {
    let mut result = Catalog::default();
    match fs::read(data.join("ssh-hosts.json")) {
        Ok(bytes) => {
            let legacy = serde_json::from_slice::<Value>(&bytes).ok();
            if let Some(rows) = legacy.as_ref().and_then(|v| v["hosts"].as_array()) {
                for row in rows {
                    let label = row["label"].as_str().map(str::to_owned);
                    match serde_json::from_value(row.clone()) {
                        Ok(config) => result.add(config, label),
                        Err(_) => result.partial = true,
                    }
                }
            } else {
                result.partial = true;
            }
        }
        Err(e) => result.partial = e.kind() != io::ErrorKind::NotFound,
    }
    if let Some(home) = home {
        let base = home.join(".ssh");
        result.config(&base, &base.join("config"), 0);
    } else {
        result.partial = true;
    }
    result
}

pub fn saved_hosts() -> Value {
    serde_json::json!(collect(&crate::os::app_data_dir(), home_dir().as_deref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_explicit_aliases_and_saved_destinations_without_credentials() {
        let root = std::env::temp_dir().join(crate::os::random_uuid());
        let ssh = root.join(".ssh");
        fs::create_dir_all(ssh.join("config.d")).unwrap();
        fs::write(
            root.join("ssh-hosts.json"),
            r#"{"hosts":[{"host":"build","label":"Build","password":"ignored"},{"host":"-bad"}]}"#,
        )
        .unwrap();
        fs::write(
            ssh.join("config"),
            "Host * !skip *.example\nHost=build lab # comment\nInclude config.d/*.conf",
        )
        .unwrap();
        fs::write(
            ssh.join("config.d/app.conf"),
            "Include ~/.ssh/config\nHost studio\nHostName hidden",
        )
        .unwrap();
        let catalog = collect(&root, Some(&root));
        assert!(catalog.partial);
        let value = serde_json::json!(catalog);
        assert_eq!(
            value["hosts"],
            serde_json::json!([{"host":"build","label":"Build"},{"host":"lab","label":null},{"host":"studio","label":null}])
        );
        fs::remove_dir_all(root).unwrap();
    }
}
