use std::collections::{HashMap, VecDeque};

/// TTL-based replay guard matching `packages/relay-server/src/core.js` and `push/guard.js`.
#[derive(Debug, Clone)]
pub struct ReplayGuard {
    replay_ms: u64,
    max_entries: usize,
    entries: HashMap<String, u64>,
}

pub type PushReplayGuard = ReplayGuard;

impl ReplayGuard {
    pub fn new(replay_ms: u64, max_entries: usize) -> Self {
        Self {
            replay_ms,
            max_entries,
            entries: HashMap::new(),
        }
    }

    pub fn purge(&mut self, now_ms: u64) {
        self.entries.retain(|_, &mut expiry| expiry > now_ms);
    }

    pub fn has(&mut self, key: &str, now_ms: u64) -> bool {
        self.purge(now_ms);
        self.entries.contains_key(key)
    }

    /// Layer 1 check: returns true if `key` is already present or table is at capacity.
    pub fn is_full_or_contains(&mut self, key: &str, now_ms: u64) -> bool {
        self.purge(now_ms);
        self.entries.contains_key(key) || self.entries.len() >= self.max_entries
    }

    pub fn remember(&mut self, key: String, now_ms: u64) -> bool {
        self.purge(now_ms);
        if self.entries.len() >= self.max_entries && !self.entries.contains_key(&key) {
            return false;
        }
        self.entries
            .insert(key, now_ms.saturating_add(self.replay_ms));
        true
    }

    pub fn insert_unchecked(&mut self, key: String, now_ms: u64) {
        self.entries
            .insert(key, now_ms.saturating_add(self.replay_ms));
    }

    pub fn forget(&mut self, key: &str) {
        self.entries.remove(key);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Exports non-expired `(key, expires_at_ms)` entries for hibernation persistence.
    pub fn export_entries(&mut self, now_ms: u64) -> Vec<(String, u64)> {
        self.purge(now_ms);
        self.entries.iter().map(|(k, &v)| (k.clone(), v)).collect()
    }

    /// Restores non-expired `(key, expires_at_ms)` entries up to `max_entries`.
    pub fn restore_entries(&mut self, entries: Vec<(String, u64)>, now_ms: u64) {
        self.purge(now_ms);
        for (key, expiry) in entries {
            if expiry <= now_ms {
                continue;
            }
            if self.entries.len() >= self.max_entries && !self.entries.contains_key(&key) {
                break;
            }
            self.entries.insert(key, expiry);
        }
    }
}

#[derive(Debug, Clone)]
struct AdmissionRecord {
    count: usize,
    until: u64,
}

/// Fixed-window admission rate limiter matching Layer 1 `core.js`.
#[derive(Debug, Clone)]
pub struct AdmissionGuard {
    window_ms: u64,
    max_entries: usize,
    entries: HashMap<String, AdmissionRecord>,
}

impl AdmissionGuard {
    pub fn new(window_ms: u64, max_entries: usize) -> Self {
        Self {
            window_ms,
            max_entries,
            entries: HashMap::new(),
        }
    }

    pub fn purge(&mut self, now_ms: u64) {
        self.entries.retain(|_, record| record.until > now_ms);
    }

    pub fn admit(&mut self, key: &str, cap: usize, now_ms: u64) -> bool {
        self.purge(now_ms);
        if let Some(record) = self.entries.get_mut(key) {
            record.count += 1;
            return record.count <= cap;
        }
        if self.entries.len() >= self.max_entries {
            return false;
        }
        let record = AdmissionRecord {
            count: 1,
            until: now_ms.saturating_add(self.window_ms),
        };
        let allowed = record.count <= cap;
        self.entries.insert(key.to_string(), record);
        allowed
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Sliding-window rate limiter matching `packages/relay-server/src/push/guard.js`.
#[derive(Debug, Clone)]
pub struct SlidingWindowLimiter {
    window_ms: u64,
    max_count: usize,
    max_entries: usize,
    entries: HashMap<String, VecDeque<u64>>,
}

impl SlidingWindowLimiter {
    pub fn new(window_ms: u64, max_count: usize, max_entries: usize) -> Self {
        Self {
            window_ms,
            max_count,
            max_entries,
            entries: HashMap::new(),
        }
    }

    fn prune_queue(queue: &mut VecDeque<u64>, cutoff: i128) {
        while let Some(&front) = queue.front() {
            if (front as i128) <= cutoff {
                queue.pop_front();
            } else {
                break;
            }
        }
    }

    fn purge(&mut self, cutoff: i128) {
        self.entries.retain(|_, queue| {
            Self::prune_queue(queue, cutoff);
            !queue.is_empty()
        });
    }

    pub fn allow(&mut self, key: &str, now_ms: u64) -> bool {
        let cutoff = (now_ms as i128) - (self.window_ms as i128);
        if let Some(queue) = self.entries.get_mut(key) {
            Self::prune_queue(queue, cutoff);
            if !queue.is_empty() {
                if queue.len() >= self.max_count {
                    return false;
                }
                queue.push_back(now_ms);
                return true;
            }
            self.entries.remove(key);
        }

        if self.entries.len() >= self.max_entries {
            self.purge(cutoff);
            if self.entries.len() >= self.max_entries {
                return false;
            }
        }

        if self.max_count == 0 {
            return false;
        }
        let mut queue = VecDeque::with_capacity(1);
        queue.push_back(now_ms);
        self.entries.insert(key.to_string(), queue);
        true
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}
