use super::MAX_CLIPBOARD_BYTES;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::time::Instant;
#[cfg(test)]
use tests::board as platform_rd;

const CHUNK: usize = 48 * 1024;
const MAX_PNG: usize = 8 * 1024 * 1024;

#[cfg(all(not(test), any(target_os = "macos", target_os = "windows")))]
mod platform_rd {
    pub use super::super::platform_rd::{clipboard_get, clipboard_set};
    unsafe extern "C" {
        fn yuri_rd_clipboard_png(out_len: *mut usize) -> *mut u8;
        fn yuri_rd_clipboard_set_png(bytes: *const u8, len: usize) -> bool;
        fn yuri_rd_clipboard_revision() -> u64;
        fn yuri_rd_free_bytes(ptr: *mut std::ffi::c_void);
    }

    pub fn revision() -> u64 {
        unsafe { yuri_rd_clipboard_revision() }
    }
    pub fn png() -> Option<Vec<u8>> {
        let mut len = 0;
        let ptr = unsafe { yuri_rd_clipboard_png(&mut len) };
        if ptr.is_null() {
            return None;
        }
        unsafe {
            let bytes = std::slice::from_raw_parts(ptr, len).to_vec();
            yuri_rd_free_bytes(ptr.cast());
            Some(bytes)
        }
    }
    pub fn set_png(bytes: &[u8]) -> bool {
        unsafe { yuri_rd_clipboard_set_png(bytes.as_ptr(), bytes.len()) }
    }
}

#[cfg(all(not(test), not(any(target_os = "macos", target_os = "windows"))))]
mod platform_rd {
    pub use super::super::platform_rd::{clipboard_get, clipboard_set};
    pub fn revision() -> u64 {
        0
    }
    pub fn png() -> Option<Vec<u8>> {
        None
    }
    pub fn set_png(_: &[u8]) -> bool {
        false
    }
}

pub fn revision() -> u64 {
    platform_rd::revision()
}

fn valid_png(bytes: &[u8]) -> bool {
    if bytes.len() < 33 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        return false;
    }
    let w = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let h = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    (1..=16384).contains(&w) && (1..=16384).contains(&h) && w * h <= 32_000_000
}

pub struct Content {
    png: bool,
    bytes: Vec<u8>,
}

impl Content {
    pub fn read() -> Option<Self> {
        if let Some(bytes) = platform_rd::png() {
            return valid_png(&bytes).then_some(Self { png: true, bytes });
        }
        Self::text()
    }

    pub fn text() -> Option<Self> {
        Some(Self {
            png: false,
            bytes: platform_rd::clipboard_get()?.into_bytes(),
        })
    }

    pub fn write(&self) -> bool {
        if self.png {
            valid_png(&self.bytes) && platform_rd::set_png(&self.bytes)
        } else {
            std::str::from_utf8(&self.bytes).is_ok_and(platform_rd::clipboard_set)
        }
    }

    pub fn frames(&self, id: u64, paste: u8) -> impl DoubleEndedIterator<Item = Value> {
        self.bytes.chunks(CHUNK).enumerate().map(move |(index, part)| {
            json!({"type":"clipboard", "action":"chunk", "id":id, "offset":index * CHUNK,
                "total":self.bytes.len(), "png":self.png, "paste":paste, "data":STANDARD.encode(part)})
        })
    }
}

struct Partial {
    id: u64,
    total: usize,
    paste: u8,
    started: Instant,
    content: Content,
}

#[derive(Default)]
pub struct Receiver(Option<Partial>);

impl Receiver {
    pub fn accept(&mut self, frame: &Value) -> Option<(Content, u8)> {
        // A missing, malformed or reordered part invalidates the whole transfer.
        let previous = self.0.take();
        let id = frame["id"].as_u64()?;
        let total = usize::try_from(frame["total"].as_u64()?).ok()?;
        let offset = usize::try_from(frame["offset"].as_u64()?).ok()?;
        let png = frame["png"].as_bool()?;
        let paste = u8::try_from(frame["paste"].as_u64()?).ok()?;
        if !matches!(paste, 0 | 2 | 3 | 8 | 9)
            || offset >= total
            || total > if png { MAX_PNG } else { MAX_CLIPBOARD_BYTES }
        {
            return None;
        }
        let mut part = if offset == 0 {
            Partial {
                id,
                total,
                paste,
                started: Instant::now(),
                content: Content {
                    png,
                    bytes: Vec::new(),
                },
            }
        } else {
            previous?
        };
        if part.started.elapsed().as_secs() >= 30
            || part.id != id
            || part.total != total
            || part.paste != paste
            || part.content.png != png
            || part.content.bytes.len() != offset
        {
            return None;
        }
        let encoded = frame["data"].as_str()?;
        if encoded.len() > CHUNK * 4 / 3 {
            return None;
        }
        let bytes = STANDARD.decode(encoded).ok()?;
        if bytes.len() != CHUNK.min(total - offset) {
            return None;
        }
        part.content.bytes.extend_from_slice(&bytes);
        if part.content.bytes.len() == total {
            return Some((part.content, paste));
        }
        self.0 = Some(part);
        None
    }
}

#[derive(Default)]
pub struct Viewer {
    pub enabled: bool,
    pub legacy_get: Option<tokio::time::Instant>,
    serial: u64,
    pending: Option<(u64, Instant)>,
    remote_revision: Option<u64>,
    rx: Receiver,
}

impl Viewer {
    pub fn send(&mut self, mut msg: Value, windows: bool, mut send: impl FnMut(&Value) -> bool) {
        let primary = if windows { 2 } else { 8 };
        let mods = msg["modifiers"].as_u64().unwrap_or(0) as u8;
        let shortcut = msg["type"] == "keyEvent"
            && msg["action"] == "down"
            && mods & !1 == primary
            && msg["repeat"] != true;
        let manual = msg["type"] == "clipboard" && msg["action"] == "sync";
        if shortcut && (msg["code"] == "KeyC" || msg["code"] == "KeyX") {
            self.request();
            if self.enabled {
                msg["copyId"] = json!(self.serial);
            } else {
                self.legacy_get =
                    Some(tokio::time::Instant::now() + std::time::Duration::from_millis(120));
            }
        } else if manual || (shortcut && msg["code"] == "KeyV") {
            // A quick remote copy followed by paste must keep the original remote formats.
            let current = revision();
            if !manual
                && (self.remote_revision == Some(current)
                    || self
                        .pending
                        .is_some_and(|(rev, at)| at.elapsed().as_secs() < 2 && rev == current))
            {
                send(&msg);
                return;
            }
            self.pending = None;
            self.legacy_get = None;
            self.remote_revision = None;
            self.serial += 1;
            if self.enabled {
                if let Some(content) = Content::read() {
                    for frame in content.frames(self.serial, if manual { 0 } else { mods }) {
                        if !send(&frame) {
                            break;
                        }
                    }
                    return;
                }
                // Unsupported or oversized local content must never paste stale remote data.
                if !manual {
                    return;
                }
            } else if let Some(text) = platform_rd::clipboard_get()
                && (!send(&json!({"type":"clipboard", "action":"set", "text":text})) || manual)
            {
                return;
            }
            if manual {
                self.request();
                msg = json!({"type":"clipboard", "action":"get"});
                if self.enabled {
                    msg["id"] = json!(self.serial);
                }
            }
        } else if msg["type"] == "clipboard" && msg["action"] == "get" {
            self.request();
            if self.enabled {
                msg["id"] = json!(self.serial);
            }
        }
        send(&msg);
    }

    fn request(&mut self) {
        self.serial += 1;
        self.rx = Receiver::default();
        self.remote_revision = None;
        self.pending = Some((revision(), Instant::now()));
    }

    pub fn receive(&mut self, frame: &Value) {
        let Some((rev, at)) = self.pending else {
            return;
        };
        if at.elapsed().as_secs() >= 30 {
            self.pending = None;
            return;
        }
        let content = if self.enabled {
            if frame["id"] != self.serial || frame["action"] != "chunk" {
                return;
            }
            let Some((content, 0)) = self.rx.accept(frame) else {
                return;
            };
            content
        } else {
            let Some(text) = frame["text"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= MAX_CLIPBOARD_BYTES)
            else {
                return;
            };
            Content {
                png: false,
                bytes: text.as_bytes().to_vec(),
            }
        };
        self.pending = None;
        if revision() == rev && content.write() {
            self.remote_revision = Some(revision());
        }
    }
}

#[derive(Default)]
pub struct Host {
    pub rx: Receiver,
    pub pending: Option<(u64, u64, Instant)>,
}

impl Host {
    pub fn poll_copy(&mut self) -> Option<(u64, Content)> {
        let (id, rev, start) = self.pending?;
        if start.elapsed().as_secs() >= 2 {
            self.pending = None;
            return None;
        }
        if revision() == rev {
            return None;
        }
        self.pending = None;
        Some((id, Content::read()?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) mod board {
        use std::cell::{Cell, RefCell};
        thread_local! {
            static TEXT: RefCell<String> = const { RefCell::new(String::new()) };
            static REV: Cell<u64> = const { Cell::new(0) };
        }
        pub fn revision() -> u64 {
            REV.get()
        }
        pub fn clipboard_get() -> Option<String> {
            Some(TEXT.with_borrow(Clone::clone))
        }
        pub fn clipboard_set(s: &str) -> bool {
            TEXT.set(s.to_owned());
            REV.set(REV.get() + 1);
            true
        }
        pub fn png() -> Option<Vec<u8>> {
            None
        }
        pub fn set_png(_: &[u8]) -> bool {
            false
        }
    }

    #[test]
    fn shortcuts_keep_order_and_ignore_late_copies() {
        for (windows, mods) in [(true, 2), (false, 8)] {
            let mut viewer = Viewer {
                enabled: true,
                ..Default::default()
            };
            let key = |code: &str| json!({"type":"keyEvent", "action":"down", "code":code, "modifiers":mods});
            board::clipboard_set("本机");
            viewer.send(key("KeyV"), windows, |frame| {
                let (item, paste) = Receiver::default().accept(frame).unwrap();
                assert_eq!(item.bytes, "本机".as_bytes());
                assert_eq!(paste, mods);
                true
            });
            let mut copy_id = 0;
            viewer.send(key("KeyC"), windows, |frame| {
                copy_id = frame["copyId"].as_u64().unwrap();
                true
            });
            viewer.send(key("KeyV"), windows, |frame| {
                assert_eq!(frame, &key("KeyV"));
                true
            });
            let remote = Content {
                png: false,
                bytes: "远端".as_bytes().into(),
            };
            viewer.receive(&remote.frames(copy_id, 0).next().unwrap());
            assert_eq!(board::clipboard_get().unwrap(), "远端");
            viewer.send(key("KeyX"), windows, |frame| {
                copy_id = frame["copyId"].as_u64().unwrap();
                true
            });
            board::clipboard_set("新内容");
            viewer.receive(&remote.frames(copy_id, 0).next().unwrap());
            assert_eq!(board::clipboard_get().unwrap(), "新内容");
        }
    }

    #[test]
    fn transfer_requires_contiguous_complete_frames() {
        for (png, size) in [(false, MAX_CLIPBOARD_BYTES), (true, MAX_PNG)] {
            let item = Content {
                png,
                bytes: vec![42; size],
            };
            let mut rx = Receiver::default();
            let mut frames = item.frames(7, 8).peekable();
            while let Some(frame) = frames.next() {
                assert!(frame.to_string().len() < super::super::MAX_JSON_FRAME_BYTES);
                let result = rx.accept(&frame);
                if frames.peek().is_none() {
                    let (received, paste) = result.unwrap();
                    assert_eq!(paste, 8);
                    assert_eq!(received.bytes, item.bytes);
                } else {
                    assert!(result.is_none());
                }
            }
            let mut frames = item.frames(8, 0);
            let mut first = frames.next().unwrap();
            let last = frames.next_back().unwrap();
            assert!(rx.accept(&last).is_none());
            first["total"] = json!(size + 1);
            assert!(rx.accept(&first).is_none());
            assert!(rx.0.is_none());
        }
        assert!(!valid_png(b"not a png"));
    }
}
