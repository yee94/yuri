//! Native inline chip decoration bridge (`yuri.composer.inlineChips`) for desktop hosts.
//!
//! Mirrors the iOS (`ios/ComposerInlineChips.swift`) and Android
//! (`android/.../ComposerInlineChipBridge.java`) contract:
//! - The real multiline `Input` remains the only editor (logical text, selection, IME, undo,
//!   and drafts stay untouched).
//! - On macOS AppKit, the component resolves the sibling `NSTextView`, reserves icon advance
//!   with `.kern` + clear trigger color, overlays a non-interactive tinted `NSImageView` at the
//!   glyph position, tints the label range, and hides the trailing `]` on attachment citations.

use std::collections::{HashMap, VecDeque};
use std::io::Write;

use flate2::Compression;
use flate2::write::ZlibEncoder;
use serde_json::Value as JsonValue;

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const COMPONENT_NAME: &str = "yuri.composer.inlineChips";

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const MAX_ID_UTF16: usize = 256;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const MAX_TEXT_LENGTH: usize = 4_000_000;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const MAX_CHIPS: usize = 64;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const MAX_AVATAR_KEY_LEN: usize = 80;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const MAX_AVATAR_SVG_BYTES: usize = 65_536;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const AVATAR_RASTER_PX: u32 = 64;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const AVATAR_CACHE_MAX_ENTRIES: usize = 64;
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const AVATAR_CACHE_MAX_BYTES: usize = 2 * 1024 * 1024;

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chip {
    pub start: usize,
    pub end: usize,
    pub kind: String,
    pub icon: String,
    pub color: String,
    pub avatar_key: Option<String>,
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanConfig {
    pub owner_id: String,
    pub input_id: String,
    pub text_length: usize,
    pub chips: Vec<Chip>,
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn is_valid_kind(kind: &str) -> bool {
    matches!(
        kind,
        "file" | "directory" | "agent" | "skill" | "session" | "attachment" | "paste"
    )
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn is_valid_icon(icon: &str) -> bool {
    matches!(
        icon,
        "file"
            | "folder"
            | "ai-agent"
            | "book-open"
            | "chat-thread"
            | "file-image"
            | "attachment-2"
    )
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn is_valid_hex6(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn is_valid_avatar_key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_AVATAR_KEY_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'#' | b'.' | b'_' | b'-'))
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub struct AvatarCache<T> {
    entries: HashMap<String, (T, usize)>,
    order: VecDeque<String>,
    total_bytes: usize,
    max_entries: usize,
    max_bytes: usize,
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
impl<T> AvatarCache<T> {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_entries,
            max_bytes,
        }
    }

    pub fn contains(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }

    pub fn get(&mut self, key: &str) -> Option<&T> {
        if !self.entries.contains_key(key) {
            return None;
        }
        if let Some(pos) = self.order.iter().position(|existing| existing == key)
            && let Some(moved) = self.order.remove(pos)
        {
            self.order.push_back(moved);
        }
        self.entries.get(key).map(|(value, _)| value)
    }

    pub fn insert(&mut self, key: String, value: T, bytes: usize) -> bool {
        if self.max_entries == 0 || bytes > self.max_bytes {
            return false;
        }
        if let Some((_, old_bytes)) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
            if let Some(pos) = self.order.iter().position(|existing| existing == &key) {
                self.order.remove(pos);
            }
        }
        while self.entries.len() >= self.max_entries
            || self.total_bytes.saturating_add(bytes) > self.max_bytes
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some((_, evicted_bytes)) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.order.push_back(key.clone());
        self.entries.insert(key, (value, bytes));
        true
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn png_crc32(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &byte in chunk_type.iter().chain(data.iter()) {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320u32 & mask);
        }
    }
    !crc
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    let len = u32::try_from(data.len()).unwrap_or(0);
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    out.extend_from_slice(&png_crc32(chunk_type, data).to_be_bytes());
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn encode_rgba_png(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    let w = usize::try_from(width).ok()?;
    let h = usize::try_from(height).ok()?;
    let row_bytes = w.checked_mul(4)?;
    if rgba.len() != row_bytes.checked_mul(h)? {
        return None;
    }
    let mut raw = Vec::with_capacity(h.checked_mul(row_bytes + 1)?);
    for row in rgba.chunks_exact(row_bytes) {
        raw.push(0); // PNG filter type 0 (None)
        raw.extend_from_slice(row);
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&raw).ok()?;
    let idat = encoder.finish().ok()?;

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // 8-bit per channel
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    let mut png = Vec::with_capacity(8 + 25 + 12 + idat.len() + 12);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &idat);
    push_png_chunk(&mut png, b"IEND", &[]);
    Some(png)
}

/// Rasterizes an untrusted SVG avatar once into a crisp rounded-square RGBA PNG.
/// When `rounded` is true, applies an antialiased rounded-square alpha mask (`r = 20%`).
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn rasterize_avatar_png(svg: &str, size_px: u32, rounded: bool) -> Option<Vec<u8>> {
    if svg.is_empty() || svg.len() > MAX_AVATAR_SVG_BYTES || !(1..=256).contains(&size_px) {
        return None;
    }
    let raster = nsh_core::svg::rasterize(svg.as_bytes(), size_px).ok()?;
    let w = usize::try_from(raster.width).ok()?;
    let h = usize::try_from(raster.height).ok()?;
    if w == 0 || h == 0 || raster.pixels.len() != w.checked_mul(h)?.checked_mul(4)? {
        return None;
    }
    let radius = if rounded {
        (w.min(h) as f32) * 0.2
    } else {
        0.0
    };
    let half_w = w as f32 * 0.5;
    let half_h = h as f32 * 0.5;
    let inner_w = (half_w - radius).max(0.0);
    let inner_h = (half_h - radius).max(0.0);
    let mut straight = vec![0u8; raster.pixels.len()];
    for y in 0..h {
        let py = (y as f32 + 0.5 - half_h).abs() - inner_h;
        for x in 0..w {
            let idx = (y * w + x) * 4;
            let a_pre = raster.pixels[idx + 3];
            if a_pre == 0 {
                continue;
            }
            let coverage = if rounded {
                let px = (x as f32 + 0.5 - half_w).abs() - inner_w;
                let dist = px.max(0.0).hypot(py.max(0.0)) + px.max(py).min(0.0) - radius;
                (0.5 - dist).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let out_a = (f32::from(a_pre) * coverage).round().clamp(0.0, 255.0) as u8;
            if out_a == 0 {
                continue;
            }
            let a_u32 = u32::from(a_pre);
            let unpremul = |c: u8| -> u8 {
                ((u32::from(c) * 255 + a_u32 / 2) / a_u32).min(255) as u8
            };
            straight[idx] = unpremul(raster.pixels[idx]);
            straight[idx + 1] = unpremul(raster.pixels[idx + 1]);
            straight[idx + 2] = unpremul(raster.pixels[idx + 2]);
            straight[idx + 3] = out_a;
        }
    }
    encode_rgba_png(raster.width, raster.height, &straight)
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn lifted_pad_match_distance_sq(
    target: (f64, f64, f64, f64),
    candidate: (f64, f64, f64, f64),
) -> Option<f64> {
    let (tx, ty, tw, th) = target;
    let (cx, cy, cw, ch) = candidate;
    if tw <= 0.0 || th <= 0.0 || cw <= 0.0 || ch <= 0.0 {
        return None;
    }
    if (cw - tw).abs() > 4.0 || (ch - th).abs() > 4.0 {
        return None;
    }
    let dx = cx - tx;
    let dy = cy - ty;
    if dx.abs() > 32.0 || dy.abs() > 32.0 {
        return None;
    }
    Some(dx * dx + dy * dy)
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn parse_hex_rgba(value: &str) -> Option<(f64, f64, f64, f64)> {
    let hex = value.strip_prefix('#')?;
    if hex.len() != 6 && hex.len() != 8 {
        return None;
    }
    let num = u32::from_str_radix(hex, 16).ok()?;
    let rgba = if hex.len() == 8 {
        num
    } else {
        (num << 8) | 0xff
    };
    Some((
        f64::from((rgba >> 24) & 0xff) / 255.0,
        f64::from((rgba >> 16) & 0xff) / 255.0,
        f64::from((rgba >> 8) & 0xff) / 255.0,
        f64::from(rgba & 0xff) / 255.0,
    ))
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_non_neg_int(value: Option<&JsonValue>) -> Option<usize> {
    let val = value?;
    match val {
        JsonValue::Number(num) => {
            if let Some(u) = num.as_u64() {
                usize::try_from(u).ok()
            } else if let Some(i) = num.as_i64() {
                usize::try_from(i).ok()
            } else if let Some(f) = num.as_f64() {
                if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (usize::MAX as f64) {
                    Some(f as usize)
                } else {
                    None
                }
            } else {
                None
            }
        }
        JsonValue::String(s) => s.parse::<usize>().ok(),
        _ => None,
    }
}

/// Validates and parses the `config` prop JSON matching `ios/ComposerInlineChipPlan.swift`
/// and `android/.../ComposerInlineChipPlan.java`.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn parse_plan(value: Option<&JsonValue>) -> Option<PlanConfig> {
    let obj = value?.as_object()?;
    let owner_id = obj.get("ownerID")?.as_str()?;
    let input_id = obj.get("inputID")?.as_str()?;
    let owner_utf16 = owner_id.encode_utf16().count();
    let input_utf16 = input_id.encode_utf16().count();
    if owner_id.is_empty()
        || owner_utf16 > MAX_ID_UTF16
        || input_id.is_empty()
        || input_utf16 > MAX_ID_UTF16
    {
        return None;
    }
    let text_length = parse_non_neg_int(obj.get("textLength"))?;
    if text_length > MAX_TEXT_LENGTH {
        return None;
    }
    let rows = obj.get("chips")?.as_array()?;
    if rows.len() > MAX_CHIPS {
        return None;
    }
    let mut chips: Vec<Chip> = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(chip) = row.as_object() else {
            continue;
        };
        let Some(start) = parse_non_neg_int(chip.get("start")) else {
            continue;
        };
        let Some(end) = parse_non_neg_int(chip.get("end")) else {
            continue;
        };
        if end <= start || end > text_length || end - start < 2 {
            continue;
        }
        let Some(kind) = chip.get("kind").and_then(JsonValue::as_str) else {
            continue;
        };
        let Some(icon) = chip.get("icon").and_then(JsonValue::as_str) else {
            continue;
        };
        let Some(color) = chip.get("color").and_then(JsonValue::as_str) else {
            continue;
        };
        if !is_valid_kind(kind) || !is_valid_icon(icon) || !is_valid_hex6(color) {
            continue;
        }
        if chips.last().is_some_and(|prev| start < prev.end) {
            continue;
        }
        let avatar_key = chip
            .get("avatarKey")
            .and_then(JsonValue::as_str)
            .filter(|key| is_valid_avatar_key(key))
            .map(str::to_owned);
        chips.push(Chip {
            start,
            end,
            kind: kind.to_owned(),
            icon: icon.to_owned(),
            color: color.to_owned(),
            avatar_key,
        });
    }
    Some(PlanConfig {
        owner_id: owner_id.to_owned(),
        input_id: input_id.to_owned(),
        text_length,
        chips,
    })
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn chip_style_matches(a: &Chip, b: &Chip) -> bool {
    a.kind == b.kind
        && a.icon == b.icon
        && a.color == b.color
        && a.avatar_key == b.avatar_key
        && a.end.saturating_sub(a.start) == b.end.saturating_sub(b.start)
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn rect_differs(
    current: (f64, f64, f64, f64),
    next: (f64, f64, f64, f64),
    epsilon: f64,
) -> bool {
    (current.0 - next.0).abs() > epsilon
        || (current.1 - next.1).abs() > epsilon
        || (current.2 - next.2).abs() > epsilon
        || (current.3 - next.3).abs() > epsilon
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use std::cell::{Cell, OnceCell, RefCell};
    use std::collections::HashMap;
    use std::ptr::{self, NonNull};
    use std::rc::{Rc, Weak};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use block2::RcBlock;
    use dispatch2::{DispatchQueue, DispatchTime};
    use nsh_platform_macos::{ComponentContext, Components, NativeComponent};
    use objc2::rc::{Retained, Weak as ObjcWeak};
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2::{
        AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, Message, define_class, msg_send,
    };
    use objc2_app_kit::{
        NSAccessibility, NSColor, NSFont, NSFontAttributeName,
        NSForegroundColorAttributeName, NSImage, NSImageScaling, NSImageView, NSKernAttributeName,
        NSTextInputClient, NSTextStorage, NSTextStorageDidProcessEditingNotification, NSTextView,
        NSView, NSViewBoundsDidChangeNotification, NSViewFrameDidChangeNotification,
    };
    use objc2_foundation::{
        NSData, NSDictionary, NSMutableDictionary, NSNotFound, NSNotification,
        NSNotificationCenter, NSNumber, NSObjectProtocol, NSOperationQueue, NSPoint, NSRange,
        NSRect, NSSize, NSString,
    };
    use serde_json::Value as JsonValue;

    use super::{
        AVATAR_CACHE_MAX_BYTES, AVATAR_CACHE_MAX_ENTRIES, AVATAR_RASTER_PX, AvatarCache,
        COMPONENT_NAME, Chip, MAX_CHIPS, PlanConfig, chip_style_matches, is_valid_avatar_key,
        parse_hex_rgba, parse_plan, rasterize_avatar_png, rect_differs,
    };
    use crate::composer_inline_chip_icons::icon_base64;

    const MARKER_KEY: &str = "YuriComposerInlineChip";
    const ICON_AX_ID: &str = "yuri-inline-chip-icon";

    static NEXT_OWNER_ID: AtomicU64 = AtomicU64::new(1);

    thread_local! {
        static ICON_CACHE: RefCell<HashMap<String, Retained<NSImage>>> = RefCell::new(HashMap::new());
        static AVATAR_CACHE: RefCell<AvatarCache<Retained<NSImage>>> = RefCell::new(AvatarCache::new(
            AVATAR_CACHE_MAX_ENTRIES,
            AVATAR_CACHE_MAX_BYTES,
        ));
        static OWNERS: RefCell<HashMap<u64, Weak<RefCell<OwnerState>>>> = RefCell::new(HashMap::new());
    }

    fn marker_attr_key() -> Retained<NSString> {
        NSString::from_str(MARKER_KEY)
    }

    fn ns_color_from_hex(hex: &str) -> Option<Retained<NSColor>> {
        let (r, g, b, a) = parse_hex_rgba(hex)?;
        Some(NSColor::colorWithSRGBRed_green_blue_alpha(r, g, b, a))
    }

    fn template_icon(name: &str) -> Option<Retained<NSImage>> {
        ICON_CACHE.with(|cache| {
            let mut map = cache.borrow_mut();
            if let Some(existing) = map.get(name) {
                return Some(existing.clone());
            }
            let encoded = icon_base64(name)?;
            let bytes = STANDARD.decode(encoded).ok()?;
            let data = NSData::with_bytes(&bytes);
            let image = NSImage::initWithData(NSImage::alloc(), &data)?;
            image.setTemplate(true);
            map.insert(name.to_owned(), image.clone());
            Some(image)
        })
    }

    fn avatar_image(key: &str) -> Option<Retained<NSImage>> {
        AVATAR_CACHE.with(|cache| cache.borrow_mut().get(key).cloned())
    }

    fn ingest_avatars(value: Option<&JsonValue>) -> bool {
        let Some(map) = value.and_then(JsonValue::as_object) else {
            return false;
        };
        let mut inserted_any = false;
        for (key, svg_val) in map.iter().take(MAX_CHIPS) {
            if !is_valid_avatar_key(key) {
                continue;
            }
            let Some(svg) = svg_val.as_str() else {
                continue;
            };
            let already_cached = AVATAR_CACHE.with(|cache| cache.borrow().contains(key));
            if already_cached {
                continue;
            }
            let Some(png_bytes) = rasterize_avatar_png(svg, AVATAR_RASTER_PX, true) else {
                continue;
            };
            let data = NSData::with_bytes(&png_bytes);
            let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
                continue;
            };
            image.setTemplate(false);
            let cost = (AVATAR_RASTER_PX as usize)
                .saturating_mul(AVATAR_RASTER_PX as usize)
                .saturating_mul(4);
            let inserted = AVATAR_CACHE.with(|cache| cache.borrow_mut().insert(key.clone(), image, cost));
            if inserted {
                inserted_any = true;
            }
        }
        inserted_any
    }

    define_class!(
        #[unsafe(super(NSView))]
        #[thread_kind = MainThreadOnly]
        #[name = "YuriComposerInlineChipsRegistrationView"]
        #[ivars = OnceCell<u64>]
        struct RegistrationView;

        impl RegistrationView {
            #[unsafe(method(viewDidMoveToSuperview))]
            fn view_did_move_to_superview(&self) {
                // SAFETY: NSView's lifecycle notification method.
                let _: () = unsafe { msg_send![super(self), viewDidMoveToSuperview] };
                self.notify_changed();
            }

            #[unsafe(method(viewDidMoveToWindow))]
            fn view_did_move_to_window(&self) {
                // SAFETY: NSView's lifecycle notification method.
                let _: () = unsafe { msg_send![super(self), viewDidMoveToWindow] };
                self.notify_changed();
            }

            #[unsafe(method(layout))]
            fn layout(&self) {
                // SAFETY: NSView's layout method.
                let _: () = unsafe { msg_send![super(self), layout] };
                self.notify_changed();
            }

            #[unsafe(method(hitTest:))]
            fn hit_test(&self, _point: NSPoint) -> *mut NSView {
                ptr::null_mut()
            }

            #[unsafe(method(isAccessibilityElement))]
            fn is_accessibility_element(&self) -> bool {
                false
            }
        }
    );

    impl RegistrationView {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(OnceCell::new());
            // SAFETY: NSView's designated initializer on the main thread.
            unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] }
        }

        fn notify_changed(&self) {
            if let Some(&id) = self.ivars().get() {
                if let Some(rc) = owner_rc(id)
                    && let Ok(mut state) = rc.try_borrow_mut()
                {
                    state.retry_count = 0;
                }
                schedule(id);
            }
        }
    }

    define_class!(
        #[unsafe(super(NSImageView))]
        #[thread_kind = MainThreadOnly]
        #[name = "YuriComposerInlineChipIconView"]
        struct ChipIconView;

        impl ChipIconView {
            #[unsafe(method(hitTest:))]
            fn hit_test(&self, _point: NSPoint) -> *mut NSView {
                ptr::null_mut()
            }

            #[unsafe(method(isAccessibilityElement))]
            fn is_accessibility_element(&self) -> bool {
                false
            }
        }
    );

    impl ChipIconView {
        fn new_tinted(mtm: MainThreadMarker, image: &NSImage, color: &NSColor) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(());
            // SAFETY: NSImageView inherits NSView's designated initializer.
            let view: Retained<Self> =
                unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] };
            view.setImage(Some(image));
            view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
            view.setContentTintColor(Some(color));
            view.setAccessibilityIdentifier(Some(&NSString::from_str(ICON_AX_ID)));
            view
        }

        fn new_avatar(mtm: MainThreadMarker, image: &NSImage) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(());
            // SAFETY: NSImageView inherits NSView's designated initializer.
            let view: Retained<Self> =
                unsafe { msg_send![super(this), initWithFrame: NSRect::ZERO] };
            view.setImage(Some(image));
            view.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
            view.setContentTintColor(None);
            view.setAccessibilityIdentifier(Some(&NSString::from_str(ICON_AX_ID)));
            view
        }

        fn apply_tinted(&self, image: &NSImage, color: &NSColor) {
            self.setImage(Some(image));
            self.setContentTintColor(Some(color));
        }

        fn apply_avatar(&self, image: &NSImage) {
            self.setImage(Some(image));
            self.setContentTintColor(None);
        }
    }

    struct OwnerState {
        mtm: MainThreadMarker,
        registration: ObjcWeak<RegistrationView>,
        plan: Option<PlanConfig>,
        foreground: Option<Retained<NSColor>>,
        editor: Option<ObjcWeak<NSTextView>>,
        observers: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
        applied: Vec<Chip>,
        applied_font: Option<Retained<NSFont>>,
        applied_foreground: Option<Retained<NSColor>>,
        foreground_dirty: bool,
        avatar_dirty: bool,
        icon_views: Vec<Retained<ChipIconView>>,
        scheduled: bool,
        removed: bool,
        applying: Rc<Cell<bool>>,
        retry_count: u8,
        retry_gen: u64,
    }

    impl OwnerState {
        fn new(mtm: MainThreadMarker, registration: &RegistrationView) -> Self {
            Self {
                mtm,
                registration: ObjcWeak::new(registration),
                plan: None,
                foreground: None,
                editor: None,
                observers: Vec::new(),
                applied: Vec::new(),
                applied_font: None,
                applied_foreground: None,
                foreground_dirty: false,
                avatar_dirty: false,
                icon_views: Vec::new(),
                scheduled: false,
                removed: false,
                applying: Rc::new(Cell::new(false)),
                retry_count: 0,
                retry_gen: 0,
            }
        }

        fn detach_observers(&mut self) {
            let center = NSNotificationCenter::defaultCenter();
            for observer in self.observers.drain(..) {
                let obj: &AnyObject = AsRef::<AnyObject>::as_ref(&*observer);
                // SAFETY: observer tokens were registered with defaultCenter and removed on main thread.
                unsafe { center.removeObserver(obj) };
            }
        }

        fn remove_icons(&mut self) {
            for icon in self.icon_views.drain(..) {
                icon.removeFromSuperview();
            }
        }

        fn clear(&mut self) {
            let editor = self.editor.as_ref().and_then(ObjcWeak::load);
            if let Some(editor) = editor {
                // SAFETY: main-thread access to the editor's own textStorage.
                if let Some(storage) = unsafe { editor.textStorage() } {
                    let len = storage.length();
                    if !self.applied.is_empty() || has_any_marker(&storage, len) {
                        let base = self
                            .foreground
                            .clone()
                            .or_else(|| self.applied_foreground.clone())
                            .or_else(|| editor.textColor())
                            .unwrap_or_else(NSColor::labelColor);
                        let marker = marker_attr_key();
                        self.applying.set(true);
                        storage.beginEditing();
                        if len > 0 {
                            let all = NSRange::new(0, len);
                            // SAFETY: valid AppKit attribute keys and range within storage length.
                            unsafe {
                                storage.removeAttribute_range(NSKernAttributeName, all);
                                storage.removeAttribute_range(&marker, all);
                                storage.addAttribute_value_range(
                                    NSForegroundColorAttributeName,
                                    &base,
                                    all,
                                );
                            }
                        }
                        storage.endEditing();
                        if !editor.hasMarkedText() {
                            restore_typing_attributes(&editor, &base, &marker);
                        }
                        self.applying.set(false);
                    }
                }
            }
            self.applied.clear();
            self.applied_font = None;
            self.applied_foreground = None;
            self.retry_gen = self.retry_gen.wrapping_add(1);
            self.remove_icons();
        }

        fn resolve_editor(&self, plan: &PlanConfig) -> Option<Retained<NSTextView>> {
            let registration = self.registration.load()?;
            let window = registration.window()?;
            // SAFETY: superview queries on the main thread for views attached to window.
            let host = unsafe { registration.superview() }?;
            if host.window().as_deref() != Some(&*window) {
                return None;
            }
            // Walk up past any internal NSH Container NSView to find the owner with `owner_id`.
            let mut cursor = unsafe { host.superview() };
            let mut owner: Option<Retained<NSView>> = None;
            for _ in 0..4 {
                let Some(candidate) = cursor else {
                    break;
                };
                if candidate.window().as_deref() != Some(&*window) {
                    return None;
                }
                if candidate
                    .accessibilityIdentifier()
                    .is_some_and(|id| id.to_string() == plan.owner_id)
                {
                    owner = Some(candidate);
                    break;
                }
                cursor = unsafe { candidate.superview() };
            }
            let owner = owner?;
            let host_ptr: *const NSView = &*host;
            let mut matched_containers: Vec<Retained<NSView>> = Vec::new();
            collect_matching_id(&owner, host_ptr, &plan.input_id, &mut matched_containers);
            if matched_containers.len() != 1 {
                return None;
            }
            let container = &matched_containers[0];
            if container.window().as_deref() != Some(&*window) {
                return None;
            }
            let mut found = Vec::new();
            collect_text_views(container, &mut found);
            let editor = if found.len() == 1 {
                found.pop()?
            } else if found.is_empty() {
                // When any ancestor has a transform (e.g. `createDesktopSessionEntranceMotion`
                // on New Session or Chat), `nsh-platform-macos` lifts `input.pad` out of
                // `container` via `set_raised` directly above the transformed ancestor.
                resolve_lifted_editor(container, &window)?
            } else {
                return None;
            };
            if editor.window().as_deref() != Some(&*window) {
                return None;
            }
            Some(editor)
        }

        fn observe(&mut self, editor: &NSTextView, owner_id: u64) {
            self.detach_observers();
            let center = NSNotificationCenter::defaultCenter();
            let queue = NSOperationQueue::mainQueue();

            // SAFETY: main-thread access to the editor's own textStorage.
            if let Some(storage) = unsafe { editor.textStorage() } {
                let applying = Rc::clone(&self.applying);
                let block = RcBlock::new(move |_: NonNull<NSNotification>| {
                    if !applying.get() {
                        // Do NOT query `NSLayoutManager` synchronously here: AppKit delivers
                        // `NSTextStorageDidProcessEditingNotification` inside `processEditing`
                        // before layout managers finish synchronizing the edit, so calling
                        // `ensureLayoutForCharacterRange:` re-entrantly throws an uncaught
                        // UIFoundation `NSException` (`_fillGlyphHoleForCharacterRange:`).
                        schedule(owner_id);
                    }
                });
                // SAFETY: notification observer retained in self.observers and detached on drop/retire.
                let token = unsafe {
                    center.addObserverForName_object_queue_usingBlock(
                        Some(NSTextStorageDidProcessEditingNotification),
                        Some(&*storage),
                        Some(&queue),
                        &block,
                    )
                };
                self.observers.push(token);
            }

            editor.setPostsFrameChangedNotifications(true);
            editor.setPostsBoundsChangedNotifications(true);
            for name in [
                // SAFETY: immutable AppKit notification name statics.
                unsafe { NSViewFrameDidChangeNotification },
                unsafe { NSViewBoundsDidChangeNotification },
            ] {
                let applying = Rc::clone(&self.applying);
                let block = RcBlock::new(move |_: NonNull<NSNotification>| {
                    if !applying.get() {
                        schedule(owner_id);
                    }
                });
                // SAFETY: notification observer retained in self.observers and detached on drop/retire.
                let token = unsafe {
                    center.addObserverForName_object_queue_usingBlock(
                        Some(name),
                        Some(editor),
                        Some(&queue),
                        &block,
                    )
                };
                self.observers.push(token);
            }
        }

        fn is_applied(
            &self,
            editor: &NSTextView,
            storage: &NSTextStorage,
            chips: &[Chip],
            font: &NSFont,
            base: &NSColor,
            len: usize,
        ) -> bool {
            if self.applied.len() != chips.len() || self.icon_views.len() != chips.len() {
                return false;
            }
            if !self
                .applied_font
                .as_ref()
                .is_some_and(|f| f.isEqual(Some(font)))
            {
                return false;
            }
            if !self
                .applied_foreground
                .as_ref()
                .is_some_and(|c| c.isEqual(Some(base)))
            {
                return false;
            }
            let marker = marker_attr_key();
            if !has_markers_only_at_chips(storage, chips, len, &marker) {
                return false;
            }
            let ns_text = editor.string();
            let editor_ptr: *const NSView = &***editor;
            for (index, chip) in chips.iter().enumerate() {
                if !chip_style_matches(&self.applied[index], chip) {
                    return false;
                }
                // SAFETY: main-thread superview check on attached overlay view.
                let superview = unsafe { self.icon_views[index].superview() };
                if superview.is_none_or(|sv| !std::ptr::eq(&*sv, editor_ptr)) {
                    return false;
                }
                if chip.start >= len {
                    return false;
                }
                if chip.kind == "paste" {
                    // Tint-only chip: no hidden head or kern, just the chip color over the full range.
                    // SAFETY: chip.start < len == storage.length().
                    let fg = unsafe {
                        storage.attribute_atIndex_effectiveRange(
                            NSForegroundColorAttributeName,
                            chip.start,
                            ptr::null_mut(),
                        )
                    };
                    let want = ns_color_from_hex(&chip.color);
                    let tint_ok = fg
                        .as_deref()
                        .and_then(|obj| obj.downcast_ref::<NSColor>())
                        .is_some_and(|c| want.as_deref().is_some_and(|w| c.isEqual(Some(w))));
                    if !tint_ok {
                        return false;
                    }
                    continue;
                }
                // Also verify NSH didn't wipe foregroundColor (setTextColor:) or kern (apply_kern).
                // SAFETY: chip.start < len == storage.length().
                let fg = unsafe {
                    storage.attribute_atIndex_effectiveRange(
                        NSForegroundColorAttributeName,
                        chip.start,
                        ptr::null_mut(),
                    )
                };
                let clear_ok = fg
                    .as_deref()
                    .and_then(|obj| obj.downcast_ref::<NSColor>())
                    .is_some_and(|c| c.alphaComponent() < 0.01);
                if !clear_ok {
                    return false;
                }
                let head_len = head_length_for(&ns_text, chip, len);
                let kern_idx = chip.start + head_len - 1;
                if kern_idx >= len {
                    return false;
                }
                // SAFETY: kern_idx < len == storage.length().
                let has_kern = unsafe {
                    storage.attribute_atIndex_effectiveRange(
                        NSKernAttributeName,
                        kern_idx,
                        ptr::null_mut(),
                    )
                }
                .is_some();
                if !has_kern {
                    return false;
                }
                let citation = chip.kind == "attachment";
                let label_start = chip.start + head_len;
                let label_end = chip.end.saturating_sub(usize::from(citation));
                if label_end > label_start {
                    // SAFETY: label_start < label_end <= chip.end <= len == storage.length().
                    let label_fg = unsafe {
                        storage.attribute_atIndex_effectiveRange(
                            NSForegroundColorAttributeName,
                            label_start,
                            ptr::null_mut(),
                        )
                    };
                    let want = ns_color_from_hex(&chip.color);
                    let label_ok = label_fg
                        .as_deref()
                        .and_then(|obj| obj.downcast_ref::<NSColor>())
                        .is_some_and(|c| want.as_deref().is_some_and(|w| c.isEqual(Some(w))));
                    if !label_ok {
                        return false;
                    }
                }
                if citation {
                    let tail_idx = chip.end - 1;
                    // SAFETY: tail_idx < len == storage.length().
                    let tail_fg = unsafe {
                        storage.attribute_atIndex_effectiveRange(
                            NSForegroundColorAttributeName,
                            tail_idx,
                            ptr::null_mut(),
                        )
                    };
                    let tail_clear = tail_fg
                        .as_deref()
                        .and_then(|obj| obj.downcast_ref::<NSColor>())
                        .is_some_and(|c| c.alphaComponent() < 0.01);
                    if !tail_clear {
                        return false;
                    }
                    // SAFETY: tail_idx < len == storage.length().
                    let tail_kern = unsafe {
                        storage.attribute_atIndex_effectiveRange(
                            NSKernAttributeName,
                            tail_idx,
                            ptr::null_mut(),
                        )
                    }
                    .is_some();
                    if !tail_kern {
                        return false;
                    }
                }
            }
            true
        }

        fn position_icons(&self, editor: &NSTextView) {
            if editor.hasMarkedText() {
                return;
            }
            let starts: Vec<Option<usize>> = self
                .applied
                .iter()
                .map(|chip| (chip.kind != "paste").then_some(chip.start))
                .collect();
            self.position_icons_at(editor, &starts);
        }

        fn position_icons_from_markers(&self, editor: &NSTextView) {
            if self.applied.is_empty() || self.icon_views.len() != self.applied.len() {
                return;
            }
            // SAFETY: main-thread access to the editor's own textStorage.
            let Some(storage) = (unsafe { editor.textStorage() }) else {
                return;
            };
            let len = storage.length();
            if len == 0 {
                return;
            }
            let marker = marker_attr_key();
            let mut runs: Vec<(usize, usize, String)> = Vec::with_capacity(self.applied.len());
            let mut idx = 0usize;
            while idx < len {
                let mut effective = NSRange::new(0, 0);
                // SAFETY: idx < len == storage.length().
                let val = unsafe {
                    storage.attribute_atIndex_longestEffectiveRange_inRange(
                        &marker,
                        idx,
                        &mut effective,
                        NSRange::new(idx, len - idx),
                    )
                };
                if let Some(kind) = val
                    .as_deref()
                    .and_then(|obj| obj.downcast_ref::<NSString>())
                {
                    runs.push((effective.location, effective.length, kind.to_string()));
                }
                idx = effective
                    .location
                    .saturating_add(effective.length.max(1));
            }
            if runs.len() != self.applied.len() {
                return;
            }
            let mut starts: Vec<Option<usize>> = Vec::with_capacity(self.applied.len());
            for (chip, (loc, run_len, kind)) in self.applied.iter().zip(runs.iter()) {
                if *kind != chip.kind || *run_len != chip.end.saturating_sub(chip.start) {
                    return;
                }
                starts.push((chip.kind != "paste").then_some(*loc));
            }
            self.position_icons_at(editor, &starts);
        }

        fn position_icons_at(&self, editor: &NSTextView, starts: &[Option<usize>]) {
            // SAFETY: main-thread access to the text view's TextKit 1 layout manager & container.
            let (Some(layout), Some(storage)) = (
                unsafe { editor.layoutManager() },
                unsafe { editor.textStorage() },
            ) else {
                return;
            };
            let storage_len = storage.length();
            if let Some(max_start) = starts.iter().flatten().copied().max() {
                let ensure_len = max_start.saturating_add(1).min(storage_len);
                if ensure_len > 0 {
                    layout.ensureLayoutForCharacterRange(NSRange::new(0, ensure_len));
                }
            }
            let origin = editor.textContainerOrigin();
            let font = editor
                .font()
                .unwrap_or_else(|| NSFont::systemFontOfSize(14.0));
            let em = font.pointSize();
            let visual_center_above_baseline = (font.ascender() + font.descender()) / 2.0;
            for (index, maybe_start) in starts.iter().enumerate() {
                let Some(icon_view) = self.icon_views.get(index) else {
                    break;
                };
                let Some(start) = *maybe_start else {
                    if !icon_view.isHidden() {
                        icon_view.setHidden(true);
                    }
                    continue;
                };
                if start >= storage_len {
                    if !icon_view.isHidden() {
                        icon_view.setHidden(true);
                    }
                    continue;
                }
                // SAFETY: start < storage_len; actualCharacterRange is nullable.
                let glyph_range = unsafe {
                    layout.glyphRangeForCharacterRange_actualCharacterRange(
                        NSRange::new(start, 1),
                        ptr::null_mut(),
                    )
                };
                if glyph_range.location == NSNotFound as usize || glyph_range.length == 0 {
                    if !icon_view.isHidden() {
                        icon_view.setHidden(true);
                    }
                    continue;
                }
                // SAFETY: glyph_range.location is a valid glyph index from glyphRangeForCharacterRange.
                let line_rect = unsafe {
                    layout.lineFragmentRectForGlyphAtIndex_effectiveRange(
                        glyph_range.location,
                        ptr::null_mut(),
                    )
                };
                let glyph_loc = layout.locationForGlyphAtIndex(glyph_range.location);
                let x = origin.x + line_rect.origin.x + glyph_loc.x;
                let baseline_y = origin.y + line_rect.origin.y + glyph_loc.y;
                let y = baseline_y - visual_center_above_baseline - em / 2.0;
                let cur = icon_view.frame();
                if rect_differs(
                    (cur.origin.x, cur.origin.y, cur.size.width, cur.size.height),
                    (x, y, em, em),
                    0.25,
                ) {
                    icon_view.setFrame(NSRect::new(NSPoint::new(x, y), NSSize::new(em, em)));
                }
                if icon_view.isHidden() {
                    icon_view.setHidden(false);
                }
            }
        }
    }

    fn collect_matching_id(
        view: &NSView,
        skip_ptr: *const NSView,
        target_id: &str,
        out: &mut Vec<Retained<NSView>>,
    ) {
        for sub in view.subviews() {
            let sub_ptr: *const NSView = &*sub;
            if sub_ptr == skip_ptr {
                continue;
            }
            if sub
                .accessibilityIdentifier()
                .is_some_and(|id| id.to_string() == target_id)
            {
                out.push(sub);
                continue;
            }
            collect_matching_id(&sub, skip_ptr, target_id, out);
        }
    }

    fn collect_text_views(view: &NSView, out: &mut Vec<Retained<NSTextView>>) {
        if let Some(tv) = view.downcast_ref::<NSTextView>() {
            out.push(tv.retain());
            return;
        }
        for sub in view.subviews() {
            collect_text_views(&sub, out);
        }
    }

    fn resolve_lifted_editor(
        container: &NSView,
        window: &objc2_app_kit::NSWindow,
    ) -> Option<Retained<NSTextView>> {
        let target = container.convertRect_toView(container.bounds(), None);
        if target.size.width <= 0.0 || target.size.height <= 0.0 {
            return None;
        }
        let mut best: Option<(f64, Retained<NSTextView>)> = None;
        let mut anchor = container.retain();
        for _ in 0..24 {
            // SAFETY: main-thread superview walk within the attached window.
            let Some(parent) = (unsafe { anchor.superview() }) else {
                break;
            };
            if parent.window().as_deref() != Some(window) {
                break;
            }
            let anchor_ptr: *const NSView = &*anchor;
            let mut past_anchor = false;
            for sub in parent.subviews() {
                let sub_ptr: *const NSView = &*sub;
                if sub_ptr == anchor_ptr {
                    past_anchor = true;
                    continue;
                }
                if !past_anchor || sub.isHidden() {
                    continue;
                }
                // Raised input pads have no testID of their own and hold exactly one NSTextView.
                if sub
                    .accessibilityIdentifier()
                    .is_some_and(|id| !id.is_empty())
                {
                    continue;
                }
                let sib_rect = sub.convertRect_toView(sub.bounds(), None);
                let Some(dist_sq) = super::lifted_pad_match_distance_sq(
                    (
                        target.origin.x,
                        target.origin.y,
                        target.size.width,
                        target.size.height,
                    ),
                    (
                        sib_rect.origin.x,
                        sib_rect.origin.y,
                        sib_rect.size.width,
                        sib_rect.size.height,
                    ),
                ) else {
                    continue;
                };
                let mut found = Vec::new();
                collect_text_views(&sub, &mut found);
                if found.len() != 1 {
                    continue;
                }
                let tv = found.pop()?;
                if best.as_ref().is_none_or(|(prev, _)| dist_sq < *prev) {
                    best = Some((dist_sq, tv));
                }
            }
            anchor = parent;
        }
        best.map(|(_, tv)| tv)
    }

    fn head_length_for(ns_text: &NSString, chip: &Chip, len: usize) -> usize {
        if chip.kind == "attachment"
            && chip.start + 1 < len
            && ns_text.characterAtIndex(chip.start + 1) == 0x2003
        {
            2
        } else {
            1
        }
    }

    fn has_marker_in_range(storage: &NSTextStorage, range: NSRange, marker: &NSString) -> bool {
        let mut idx = range.location;
        let end = range.location.saturating_add(range.length);
        while idx < end {
            let mut effective = NSRange::new(0, 0);
            // SAFETY: idx < end <= storage.length().
            let val = unsafe {
                storage.attribute_atIndex_longestEffectiveRange_inRange(
                    marker,
                    idx,
                    &mut effective,
                    NSRange::new(idx, end - idx),
                )
            };
            if val.is_some() {
                return true;
            }
            idx = effective
                .location
                .saturating_add(effective.length.max(1));
        }
        false
    }

    fn has_any_marker(storage: &NSTextStorage, len: usize) -> bool {
        if len == 0 {
            return false;
        }
        let marker = marker_attr_key();
        has_marker_in_range(storage, NSRange::new(0, len), &marker)
    }

    fn has_markers_only_at_chips(
        storage: &NSTextStorage,
        chips: &[Chip],
        len: usize,
        marker: &NSString,
    ) -> bool {
        let mut cursor = 0usize;
        for chip in chips {
            if chip.start < cursor || chip.end > len || chip.start >= chip.end {
                return false;
            }
            if chip.start > cursor
                && has_marker_in_range(
                    storage,
                    NSRange::new(cursor, chip.start - cursor),
                    marker,
                )
            {
                return false;
            }
            let chip_len = chip.end - chip.start;
            let mut effective = NSRange::new(0, 0);
            // SAFETY: chip.start < chip.end <= len == storage.length().
            let val = unsafe {
                storage.attribute_atIndex_longestEffectiveRange_inRange(
                    marker,
                    chip.start,
                    &mut effective,
                    NSRange::new(chip.start, chip_len),
                )
            };
            let matches_chip = effective.location == chip.start
                && effective.length == chip_len
                && val
                    .as_deref()
                    .and_then(|obj| obj.downcast_ref::<NSString>())
                    .is_some_and(|s| s.to_string() == chip.kind);
            if !matches_chip {
                return false;
            }
            cursor = chip.end;
        }
        !(cursor < len
            && has_marker_in_range(storage, NSRange::new(cursor, len - cursor), marker))
    }

    fn sync_insertion_point_color(editor: &NSTextView, base: &NSColor) {
        if editor.insertionPointColor().isEqual(Some(base)) {
            return;
        }
        editor.setInsertionPointColor(Some(base));
    }

    fn restore_typing_attributes(editor: &NSTextView, base: &NSColor, marker: &NSString) {
        let current = editor.typingAttributes();
        // SAFETY: immutable AppKit attribute keys on the editor's typingAttributes dictionary.
        let fg_ok = unsafe {
            current
                .objectForKey(NSForegroundColorAttributeName)
                .and_then(|obj| obj.downcast_ref::<NSColor>().map(|c| c.isEqual(Some(base))))
                .unwrap_or(false)
        };
        // SAFETY: immutable AppKit attribute key lookup.
        let has_kern = unsafe { current.objectForKey(NSKernAttributeName) }.is_some();
        let has_marker = current.objectForKey(marker).is_some();
        if fg_ok && !has_kern && !has_marker {
            return;
        }
        let typing = NSMutableDictionary::dictionaryWithDictionary(&current);
        // SAFETY: standard AppKit attribute keys with valid value types.
        unsafe {
            typing.insert(NSForegroundColorAttributeName, base);
            typing.removeObjectForKey(NSKernAttributeName);
            typing.removeObjectForKey(marker);
            editor.setTypingAttributes(&typing);
        }
    }

    fn measure_width(text: &NSString, font: &NSFont) -> f64 {
        // SAFETY: immutable NSFontAttributeName key with NSFont value.
        let attrs = unsafe {
            NSDictionary::from_slices(
                &[NSFontAttributeName],
                &[AsRef::<AnyObject>::as_ref(font)],
            )
        };
        // SAFETY: NSStringDrawing's `sizeWithAttributes:` on NSString with a valid NSDictionary.
        let size: NSSize = unsafe { msg_send![text, sizeWithAttributes: &*attrs] };
        size.width
    }

    fn owner_rc(owner_id: u64) -> Option<Rc<RefCell<OwnerState>>> {
        OWNERS.with(|map| map.borrow().get(&owner_id).and_then(Weak::upgrade))
    }

    fn schedule(owner_id: u64) {
        let Some(rc) = owner_rc(owner_id) else {
            return;
        };
        {
            let Ok(mut state) = rc.try_borrow_mut() else {
                return;
            };
            if state.removed || state.scheduled {
                return;
            }
            state.scheduled = true;
        }
        DispatchQueue::main().exec_async(move || {
            reconcile(owner_id);
        });
    }

    fn retry_later(owner_id: u64) {
        const DELAYS_MS: [u64; 4] = [16, 48, 120, 240];
        let Some(rc) = owner_rc(owner_id) else {
            return;
        };
        let (delay_ms, retry_gen) = {
            let Ok(mut state) = rc.try_borrow_mut() else {
                return;
            };
            if state.removed {
                return;
            }
            let idx = usize::from(state.retry_count);
            if idx >= DELAYS_MS.len() {
                return;
            }
            state.retry_count += 1;
            (DELAYS_MS[idx], state.retry_gen)
        };
        let when = DispatchTime::NOW.time(Duration::from_millis(delay_ms).as_nanos() as i64);
        let _ = DispatchQueue::main().after(when, move || {
            let still_valid = owner_rc(owner_id)
                .and_then(|rc| rc.try_borrow().ok().map(|s| !s.removed && s.retry_gen == retry_gen))
                .unwrap_or(false);
            if still_valid {
                schedule(owner_id);
            }
        });
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum ReconcileOutcome {
        Noop,
        Retry,
        FastPath,
        Rewritten,
    }

    impl OwnerState {
        fn reconcile_with_editor(&mut self, found: &NSTextView, plan: &PlanConfig) -> ReconcileOutcome {
            if found.hasMarkedText() {
                self.position_icons_from_markers(found);
                return ReconcileOutcome::Noop;
            }

            let ns_text = found.string();
            let len = ns_text.length();
            if len != plan.text_length && !plan.chips.is_empty() {
                self.position_icons_from_markers(found);
                return ReconcileOutcome::Retry;
            }
            self.retry_count = 0;
            self.retry_gen = self.retry_gen.wrapping_add(1);

            let chips: Vec<Chip> = plan
                .chips
                .iter()
                .filter(|chip| {
                    if chip.end > len || chip.start >= chip.end {
                        return false;
                    }
                    let trigger = ns_text.characterAtIndex(chip.start);
                    if chip.kind == "attachment" || chip.kind == "paste" {
                        trigger == b'[' as u16 && ns_text.characterAtIndex(chip.end - 1) == b']' as u16
                    } else {
                        trigger == b'@' as u16
                    }
                })
                .cloned()
                .collect();

            if chips.is_empty() {
                self.clear();
                if self.foreground_dirty {
                    if let Some(base) = self.foreground.clone() {
                        let marker = marker_attr_key();
                        self.applying.set(true);
                        found.setTextColor(Some(&base));
                        sync_insertion_point_color(found, &base);
                        // SAFETY: main-thread access to the editor's own textStorage.
                        if let Some(storage) = unsafe { found.textStorage() } {
                            let current_len = storage.length();
                            if current_len > 0 {
                                storage.beginEditing();
                                let all = NSRange::new(0, current_len);
                                // SAFETY: valid AppKit attribute key and range within storage length.
                                unsafe {
                                    storage.addAttribute_value_range(
                                        NSForegroundColorAttributeName,
                                        &base,
                                        all,
                                    );
                                }
                                storage.endEditing();
                            }
                        }
                        restore_typing_attributes(found, &base, &marker);
                        self.applying.set(false);
                    }
                    self.foreground_dirty = false;
                }
                return ReconcileOutcome::Noop;
            }

            let font = found
                .font()
                .unwrap_or_else(|| NSFont::systemFontOfSize(14.0));
            let base = self
                .foreground
                .clone()
                .or_else(|| self.applied_foreground.clone())
                .or_else(|| found.textColor())
                .unwrap_or_else(NSColor::labelColor);

            // SAFETY: main-thread access to the editor's own textStorage.
            let Some(storage) = (unsafe { found.textStorage() }) else {
                return ReconcileOutcome::Noop;
            };

            if !self.avatar_dirty
                && chips.len() == plan.chips.len()
                && self.is_applied(found, &storage, &chips, &font, &base, len)
            {
                self.applied = chips;
                self.position_icons(found);
                return ReconcileOutcome::FastPath;
            }

            let em = font.pointSize();
            let marker = marker_attr_key();
            let clear_color = NSColor::clearColor();
            let close_bracket = NSString::from_str("]");
            let close_bracket_width = measure_width(&close_bracket, &font);

            self.applying.set(true);
            storage.beginEditing();
            let all = NSRange::new(0, len);
            // SAFETY: valid attribute keys and range within storage.
            unsafe {
                storage.removeAttribute_range(NSKernAttributeName, all);
                storage.removeAttribute_range(&marker, all);
                storage.addAttribute_value_range(NSForegroundColorAttributeName, &base, all);
            }

            let mut existing_icons = std::mem::take(&mut self.icon_views);
            let prev_applied = std::mem::take(&mut self.applied);
            let mut next_icons = Vec::with_capacity(chips.len());
            let mut next_applied = Vec::with_capacity(chips.len());
            let mtm = self.mtm;
            let editor_ptr: *const NSView = &***found;

            for chip in chips {
                let Some(color) = ns_color_from_hex(&chip.color) else {
                    continue;
                };
                let avatar_img = chip.avatar_key.as_deref().and_then(avatar_image);
                let out_idx = next_icons.len();
                let icon_view = if out_idx < existing_icons.len() {
                    let reused = existing_icons[out_idx].clone();
                    // SAFETY: main-thread superview check on attached overlay view.
                    let attached = unsafe { reused.superview() }
                        .is_some_and(|sv| std::ptr::eq(&*sv, editor_ptr));
                    if !attached {
                        found.addSubview(&reused);
                    }
                    let same_visual = !self.avatar_dirty
                        && prev_applied
                            .get(out_idx)
                            .is_some_and(|prev| chip_style_matches(prev, &chip));
                    if !same_visual {
                        if let Some(img) = avatar_img {
                            reused.apply_avatar(&img);
                        } else {
                            let Some(icon_img) = template_icon(&chip.icon) else {
                                continue;
                            };
                            reused.apply_tinted(&icon_img, &color);
                        }
                    }
                    reused
                } else {
                    let created = if let Some(img) = avatar_img {
                        ChipIconView::new_avatar(mtm, &img)
                    } else {
                        let Some(icon_img) = template_icon(&chip.icon) else {
                            continue;
                        };
                        ChipIconView::new_tinted(mtm, &icon_img, &color)
                    };
                    found.addSubview(&created);
                    created
                };

                if chip.kind == "paste" {
                    // Keeps `icon_views` index-aligned with `applied`; the view itself stays hidden.
                    let range = NSRange::new(chip.start, chip.end - chip.start);
                    let kind_ns = NSString::from_str(&chip.kind);
                    // SAFETY: range is within 0..len (filtered above).
                    unsafe {
                        storage.addAttribute_value_range(NSForegroundColorAttributeName, &color, range);
                        storage.addAttribute_value_range(&marker, &kind_ns, range);
                    }
                    if !icon_view.isHidden() {
                        icon_view.setHidden(true);
                    }
                    next_icons.push(icon_view);
                    next_applied.push(chip);
                    continue;
                }
                let citation = chip.kind == "attachment";
                let head_len = head_length_for(&ns_text, &chip, len);
                let head = NSRange::new(chip.start, head_len);
                let head_str = ns_text.substringWithRange(head);
                let trigger_width = measure_width(&head_str, &font);
                let kind_ns = NSString::from_str(&chip.kind);
                let head_kern = NSNumber::new_f64(em * 1.2 - trigger_width);

                // SAFETY: head and kern ranges are verified within 0..len.
                unsafe {
                    storage.addAttribute_value_range(NSForegroundColorAttributeName, &clear_color, head);
                    storage.addAttribute_value_range(&marker, &kind_ns, head);
                    storage.addAttribute_value_range(
                        NSKernAttributeName,
                        &head_kern,
                        NSRange::new(chip.start + head_len - 1, 1),
                    );
                }

                next_icons.push(icon_view);

                let label_start = chip.start + head_len;
                let label_end = chip.end.saturating_sub(usize::from(citation));
                if label_end > label_start {
                    let label_range = NSRange::new(label_start, label_end - label_start);
                    // SAFETY: label_range is within 0..len.
                    unsafe {
                        storage.addAttribute_value_range(
                            NSForegroundColorAttributeName,
                            &color,
                            label_range,
                        );
                        storage.addAttribute_value_range(&marker, &kind_ns, label_range);
                    }
                }
                if citation {
                    let tail = NSRange::new(chip.end - 1, 1);
                    let tail_kern = NSNumber::new_f64(-close_bracket_width);
                    // SAFETY: tail is within 0..len.
                    unsafe {
                        storage.addAttribute_value_range(
                            NSForegroundColorAttributeName,
                            &clear_color,
                            tail,
                        );
                        storage.addAttribute_value_range(NSKernAttributeName, &tail_kern, tail);
                        storage.addAttribute_value_range(&marker, &kind_ns, tail);
                    }
                }
                next_applied.push(chip);
            }

            if next_icons.len() < existing_icons.len() {
                for extra in existing_icons.drain(next_icons.len()..) {
                    extra.removeFromSuperview();
                }
            }

            storage.endEditing();
            // Do NOT call `found.setTextColor(Some(&base))` here: AppKit's `setTextColor:` overwrites
            // `NSForegroundColorAttributeName` across the entire `NSTextStorage` and wipes chip colors!
            sync_insertion_point_color(found, &base);
            restore_typing_attributes(found, &base, &marker);

            self.icon_views = next_icons;
            self.applied = next_applied;
            self.applied_font = Some(font);
            self.applied_foreground = Some(base);
            self.foreground_dirty = false;
            self.avatar_dirty = false;
            self.position_icons(found);
            self.applying.set(false);
            ReconcileOutcome::Rewritten
        }
    }

    fn reconcile(owner_id: u64) {
        let Some(rc) = owner_rc(owner_id) else {
            return;
        };
        let Ok(mut state) = rc.try_borrow_mut() else {
            return;
        };
        state.scheduled = false;
        if state.removed {
            return;
        }
        let Some(plan) = state.plan.clone() else {
            return;
        };
        if plan.chips.is_empty() && state.applied.is_empty() && !state.foreground_dirty {
            return;
        }

        let Some(found) = state.resolve_editor(&plan) else {
            drop(state);
            retry_later(owner_id);
            return;
        };

        let same_editor = state
            .editor
            .as_ref()
            .and_then(ObjcWeak::load)
            .is_some_and(|prev| std::ptr::eq(&*prev, &*found));
        if !same_editor {
            state.clear();
            state.editor = Some(ObjcWeak::new(&found));
            state.observe(&found, owner_id);
        }

        let outcome = state.reconcile_with_editor(&found, &plan);
        if outcome == ReconcileOutcome::Retry {
            drop(state);
            retry_later(owner_id);
        }
    }

    struct ComposerInlineChipsComponent {
        id: u64,
        registration: Retained<RegistrationView>,
        owner: Rc<RefCell<OwnerState>>,
    }

    impl ComposerInlineChipsComponent {
        fn new(_cx: ComponentContext) -> Self {
            let mtm = MainThreadMarker::new().expect("NativeComponent created on main thread");
            let id = NEXT_OWNER_ID.fetch_add(1, Ordering::Relaxed);
            let registration = RegistrationView::new(mtm);
            let owner = Rc::new(RefCell::new(OwnerState::new(mtm, &registration)));
            OWNERS.with(|map| {
                map.borrow_mut().insert(id, Rc::downgrade(&owner));
            });
            let _ = registration.ivars().set(id);
            Self {
                id,
                registration,
                owner,
            }
        }
    }

    impl Drop for ComposerInlineChipsComponent {
        fn drop(&mut self) {
            OWNERS.with(|map| {
                map.borrow_mut().remove(&self.id);
            });
            let mut state = self.owner.borrow_mut();
            state.removed = true;
            state.plan = None;
            state.clear();
            state.detach_observers();
            state.editor = None;
        }
    }

    impl NativeComponent for ComposerInlineChipsComponent {
        fn view(&self) -> Retained<NSView> {
            Retained::into_super(self.registration.clone())
        }

        fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
            let mut state = self.owner.borrow_mut();
            if state.removed {
                return;
            }
            match name {
                "config" => {
                    let next = parse_plan(value);
                    if state.plan == next {
                        return;
                    }
                    state.plan = next;
                    state.retry_count = 0;
                    state.retry_gen = state.retry_gen.wrapping_add(1);
                    if state.plan.is_none() {
                        state.clear();
                    }
                }
                "foreground" => {
                    let next = value.and_then(JsonValue::as_str).and_then(ns_color_from_hex);
                    let changed = match (&state.foreground, &next) {
                        (Some(a), Some(b)) => !a.isEqual(Some(&**b)),
                        (None, None) => false,
                        _ => true,
                    };
                    state.foreground = next;
                    if changed {
                        state.foreground_dirty = true;
                    }
                }
                "avatars" => {
                    if !ingest_avatars(value) {
                        return;
                    }
                    state.avatar_dirty = true;
                }
                _ => return,
            }
            let id = self.id;
            drop(state);
            schedule(id);
        }

        fn command(&mut self, name: &str, _args: &JsonValue) {
            if name != "retire" {
                return;
            }
            OWNERS.with(|map| {
                map.borrow_mut().remove(&self.id);
            });
            let mut state = self.owner.borrow_mut();
            if state.removed {
                return;
            }
            state.removed = true;
            state.plan = None;
            state.clear();
            state.detach_observers();
            state.editor = None;
        }
    }

    pub fn register(components: &Components) {
        components.register(
            COMPONENT_NAME,
            Rc::new(|cx| Box::new(ComposerInlineChipsComponent::new(cx))),
        );
    }

    #[cfg(test)]
    pub(crate) fn run_appkit_typing_stability_test(mtm: MainThreadMarker) {
        let editor = NSTextView::initWithFrame(
            NSTextView::alloc(mtm),
            NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(500.0, 100.0)),
        );
        editor.setRichText(false);
        let font = NSFont::systemFontOfSize(14.0);
        editor.setFont(Some(&font));
        let base = ns_color_from_hex("#212121").expect("base color");
        editor.setTextColor(Some(&base));

        let registration = RegistrationView::new(mtm);
        let mut state = OwnerState::new(mtm, &registration);
        state.foreground = Some(base.clone());

        // 1. Initial apply for " [shot.png] "
        editor.setString(&NSString::from_str(" [shot.png] "));
        let plan0 = PlanConfig {
            owner_id: "desktop-composer-editor".into(),
            input_id: "desktop-composer-input".into(),
            text_length: 12,
            chips: vec![Chip {
                start: 1,
                end: 11,
                kind: "attachment".into(),
                icon: "file-image".into(),
                color: "#0072c3".into(),
                avatar_key: None,
            }],
        };
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan0),
            ReconcileOutcome::Rewritten
        );
        assert_eq!(state.icon_views.len(), 1);
        let first_icon_ptr = Retained::as_ptr(&state.icon_views[0]);
        let initial_frame = state.icon_views[0].frame();

        // 2. Typing AFTER the chip must take FastPath without recreating icon views or moving frames.
        editor.setSelectedRange(NSRange::new(12, 0));
        unsafe {
            editor.insertText_replacementRange(
                &NSString::from_str("a"),
                NSRange::new(NSNotFound as usize, 0),
            );
        }
        let plan_after = PlanConfig {
            text_length: 13,
            ..plan0.clone()
        };
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_after),
            ReconcileOutcome::FastPath
        );
        assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);
        assert!(!rect_differs(
            (
                state.icon_views[0].frame().origin.x,
                state.icon_views[0].frame().origin.y,
                state.icon_views[0].frame().size.width,
                state.icon_views[0].frame().size.height,
            ),
            (
                initial_frame.origin.x,
                initial_frame.origin.y,
                initial_frame.size.width,
                initial_frame.size.height,
            ),
            0.25
        ));

        // 3. Typing BEFORE the chip shifts chip offsets, but NSTextStorage preserves attributes:
        // must take FastPath without stripping attributes or recreating icon views.
        editor.setSelectedRange(NSRange::new(0, 0));
        unsafe {
            editor.insertText_replacementRange(
                &NSString::from_str("hello"),
                NSRange::new(NSNotFound as usize, 0),
            );
        }
        let plan_shifted = PlanConfig {
            owner_id: "desktop-composer-editor".into(),
            input_id: "desktop-composer-input".into(),
            text_length: 18,
            chips: vec![Chip {
                start: 6,
                end: 16,
                kind: "attachment".into(),
                icon: "file-image".into(),
                color: "#0072c3".into(),
                avatar_key: None,
            }],
        };
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_shifted),
            ReconcileOutcome::FastPath
        );
        assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);
        assert!(state.icon_views[0].frame().origin.x > initial_frame.origin.x);

        // 4. Adding a second chip reuses the first icon view in place instead of tearing it down.
        editor.setSelectedRange(NSRange::new(18, 0));
        unsafe {
            editor.insertText_replacementRange(
                &NSString::from_str(" @a.ts"),
                NSRange::new(NSNotFound as usize, 0),
            );
        }
        let plan_two = PlanConfig {
            owner_id: "desktop-composer-editor".into(),
            input_id: "desktop-composer-input".into(),
            text_length: 24,
            chips: vec![
                plan_shifted.chips[0].clone(),
                Chip {
                    start: 19,
                    end: 24,
                    kind: "file".into(),
                    icon: "file".into(),
                    color: "#0072c3".into(),
                    avatar_key: None,
                },
            ],
        };
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_two),
            ReconcileOutcome::Rewritten
        );
        assert_eq!(state.icon_views.len(), 2);
        assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);

        // 5. External setTextColor wiping chip foreground triggers clean repair while keeping icons.
        editor.setTextColor(Some(&base));
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_two),
            ReconcileOutcome::Rewritten
        );
        assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_two),
            ReconcileOutcome::FastPath
        );

        // 6. Removing the second chip drains only the extra icon view and keeps the first.
        editor.setSelectedRange(NSRange::new(18, 6));
        unsafe {
            editor.insertText_replacementRange(
                &NSString::from_str(""),
                NSRange::new(18, 6),
            );
        }
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_shifted),
            ReconcileOutcome::Rewritten
        );
        assert_eq!(state.icon_views.len(), 1);
        assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);

        // 7. IME marked text before the chip repositions existing icons live without mutating storage.
        let before_ime_x = state.icon_views[0].frame().origin.x;
        editor.setSelectedRange(NSRange::new(0, 0));
        unsafe {
            let marked = NSString::from_str("nihao");
            let _: () = msg_send![
                &editor,
                setMarkedText: &*marked,
                selectedRange: NSRange::new(5, 0),
                replacementRange: NSRange::new(NSNotFound as usize, 0)
            ];
        }
        assert!(editor.hasMarkedText());
        assert_eq!(
            state.reconcile_with_editor(&editor, &plan_shifted),
            ReconcileOutcome::Noop
        );
        assert!(editor.hasMarkedText());
        assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);
        assert!(state.icon_views[0].frame().origin.x > before_ime_x);
    }

    #[cfg(test)]
    pub(crate) fn run_appkit_observer_reentrancy_test(mtm: MainThreadMarker) {
        let editor = NSTextView::initWithFrame(
            NSTextView::alloc(mtm),
            NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(500.0, 100.0)),
        );
        editor.setRichText(false);
        let font = NSFont::systemFontOfSize(14.0);
        editor.setFont(Some(&font));
        let base = ns_color_from_hex("#212121").expect("base color");
        editor.setTextColor(Some(&base));

        let owner_id = NEXT_OWNER_ID.fetch_add(1, Ordering::Relaxed);
        let registration = RegistrationView::new(mtm);
        let owner = Rc::new(RefCell::new(OwnerState::new(mtm, &registration)));
        OWNERS.with(|map| {
            map.borrow_mut().insert(owner_id, Rc::downgrade(&owner));
        });

        let plan0 = PlanConfig {
            owner_id: "desktop-composer-editor".into(),
            input_id: "desktop-composer-input".into(),
            text_length: 12,
            chips: vec![Chip {
                start: 1,
                end: 11,
                kind: "attachment".into(),
                icon: "file-image".into(),
                color: "#0072c3".into(),
                avatar_key: None,
            }],
        };

        editor.setString(&NSString::from_str(" [shot.png] "));
        let first_icon_ptr = {
            let mut state = owner.borrow_mut();
            state.foreground = Some(base.clone());
            state.plan = Some(plan0.clone());
            state.editor = Some(ObjcWeak::new(&editor));
            state.observe(&editor, owner_id);
            assert_eq!(
                state.reconcile_with_editor(&editor, &plan0),
                ReconcileOutcome::Rewritten
            );
            assert_eq!(state.icon_views.len(), 1);
            assert!(!state.scheduled);
            Retained::as_ptr(&state.icon_views[0])
        };

        // Reproduces the DisplayLink color sync crash (`-[NSTextView setTextColor:]`).
        // `NSTextStorageDidProcessEditingNotification` fires synchronously inside
        // `-[NSTextStorage processEditing]` before `NSLayoutManager` finishes synchronizing;
        // the observer must only schedule an async reconcile and never invoke layout.
        let alt = ns_color_from_hex("#222222").expect("alt color");
        editor.setTextColor(Some(&alt));
        assert!(
            owner.borrow().scheduled,
            "NSTextStorageDidProcessEditingNotification must schedule an async reconcile"
        );

        // Reconciling outside `processEditing` repairs chip colors cleanly and returns to FastPath.
        {
            let mut state = owner.borrow_mut();
            state.scheduled = false;
            assert_eq!(
                state.reconcile_with_editor(&editor, &plan0),
                ReconcileOutcome::Rewritten
            );
            assert_eq!(
                state.reconcile_with_editor(&editor, &plan0),
                ReconcileOutcome::FastPath
            );
            assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);
        }

        // Font change + setTextColor + prefix typing while observed must not re-enter layout.
        let font2 = NSFont::systemFontOfSize(15.0);
        editor.setFont(Some(&font2));
        editor.setTextColor(Some(&base));
        editor.setSelectedRange(NSRange::new(0, 0));
        unsafe {
            editor.insertText_replacementRange(
                &NSString::from_str("hi "),
                NSRange::new(NSNotFound as usize, 0),
            );
        }

        let plan_shifted = PlanConfig {
            text_length: 15,
            chips: vec![Chip {
                start: 4,
                end: 14,
                ..plan0.chips[0].clone()
            }],
            ..plan0
        };
        {
            let mut state = owner.borrow_mut();
            state.scheduled = false;
            assert_eq!(
                state.reconcile_with_editor(&editor, &plan_shifted),
                ReconcileOutcome::Rewritten
            );
            assert_eq!(state.icon_views.len(), 1);
            assert_eq!(Retained::as_ptr(&state.icon_views[0]), first_icon_ptr);
        }

        // IME marked text before the chip must not crash during notification and repositions
        // safely when reconciled outside `processEditing`.
        let before_ime_x = owner.borrow().icon_views[0].frame().origin.x;
        editor.setSelectedRange(NSRange::new(0, 0));
        unsafe {
            let marked = NSString::from_str("nihao");
            let _: () = msg_send![
                &editor,
                setMarkedText: &*marked,
                selectedRange: NSRange::new(5, 0),
                replacementRange: NSRange::new(NSNotFound as usize, 0)
            ];
        }
        assert!(editor.hasMarkedText());
        {
            let mut state = owner.borrow_mut();
            state.scheduled = false;
            assert_eq!(
                state.reconcile_with_editor(&editor, &plan_shifted),
                ReconcileOutcome::Noop
            );
            assert!(state.icon_views[0].frame().origin.x > before_ime_x);
            state.removed = true;
            state.clear();
            state.detach_observers();
            state.editor = None;
        }
        OWNERS.with(|map| {
            map.borrow_mut().remove(&owner_id);
        });
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use crate::composer_inline_chip_icons::icon_base64;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use nsh_platform_windows::{
        ComponentContext, Components, Decoration, DecorationPlan, InputIcon, NativeComponent,
    };
    use std::{cell::RefCell, rc::Rc};

    thread_local! {
        static ICONS: RefCell<AvatarCache<InputIcon>> = RefCell::new(AvatarCache::new(64, 64 * 96 * 96 * 4));
        static AVATARS: RefCell<AvatarCache<InputIcon>> = RefCell::new(AvatarCache::new(AVATAR_CACHE_MAX_ENTRIES, AVATAR_CACHE_MAX_BYTES));
    }

    fn icon(chip: &Chip, rgb: u32) -> Option<InputIcon> {
        if let Some(key) = &chip.avatar_key
            && let Some(image) = AVATARS.with(|c| c.borrow_mut().get(key).cloned())
        {
            return Some(image);
        }
        ICONS.with(|cache| {
            let key = format!("{}{}", chip.icon, chip.color);
            let mut cache = cache.borrow_mut();
            if let Some(image) = cache.get(&key) {
                return Some(image.clone());
            }
            let png = STANDARD.decode(icon_base64(&chip.icon)?).ok()?;
            let image = InputIcon::png(&png, Some(rgb))?;
            cache.insert(key, image.clone(), 96 * 96 * 4);
            Some(image)
        })
    }

    struct Registration {
        cx: ComponentContext,
        config: Option<PlanConfig>,
        plan: Option<Rc<DecorationPlan>>,
    }

    impl NativeComponent for Registration {
        fn input_decorations(&self) -> Option<Rc<DecorationPlan>> {
            self.plan.clone()
        }

        fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
            match name {
                "config" => {
                    let config = parse_plan(value).filter(|p| !p.chips.is_empty());
                    if self.config == config {
                        return;
                    }
                    self.config = config;
                }
                "avatars" => {
                    let Some(map) = value.and_then(JsonValue::as_object) else {
                        return;
                    };
                    for (key, svg) in map.iter().take(MAX_CHIPS) {
                        if !is_valid_avatar_key(key) || AVATARS.with(|c| c.borrow().contains(key)) {
                            continue;
                        }
                        if let Some(image) = svg
                            .as_str()
                            .and_then(|s| rasterize_avatar_png(s, AVATAR_RASTER_PX, true))
                            .and_then(|png| InputIcon::png(&png, None))
                        {
                            AVATARS.with(|c| {
                                c.borrow_mut().insert(
                                    key.clone(),
                                    image,
                                    4 * AVATAR_RASTER_PX.pow(2) as usize,
                                )
                            });
                        }
                    }
                    if self.config.is_none() {
                        return;
                    }
                }
                _ => return,
            }
            self.plan = self.config.as_ref().map(|p| {
                let spans = p
                    .chips
                    .iter()
                    .filter_map(|chip| {
                        let rgb =
                            u32::from_str_radix(chip.color.trim_start_matches('#'), 16).ok()?;
                        Some(Decoration {
                            start: chip.start,
                            end: chip.end,
                            rgb,
                            bracketed: matches!(chip.kind.as_str(), "attachment" | "paste"),
                            icon: if chip.kind == "paste" {
                                None
                            } else {
                                Some(icon(chip, rgb)?)
                            },
                        })
                    })
                    .collect();
                Rc::new(DecorationPlan {
                    length: p.text_length,
                    spans,
                })
            });
            self.cx.invalidate_decorated_input();
        }
    }

    pub fn register(components: &Components) {
        components.register(
            COMPONENT_NAME,
            Rc::new(|cx| {
                Box::new(Registration {
                    cx,
                    config: None,
                    plan: None,
                })
            }),
        );
    }
}

#[cfg(target_os = "macos")]
pub fn register(components: &nsh_platform_macos::Components) {
    macos::register(components);
}

#[cfg(target_os = "windows")]
pub fn register(components: &nsh_platform_windows::Components) {
    windows_impl::register(components);
}

#[cfg(test)]
mod tests {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use serde_json::json;

    use super::{
        AvatarCache, Chip, PlanConfig, is_valid_avatar_key, parse_hex_rgba, parse_plan,
        rasterize_avatar_png,
    };
    use crate::composer_inline_chip_icons::{ALL_ICON_NAMES, icon_base64};

    #[test]
    fn plan_checks_match_ios_and_android_contract() {
        let valid = json!({
            "ownerID": "desktop-composer-editor",
            "inputID": "desktop-composer-input",
            "textLength": 40,
            "chips": [
                { "start": 0, "end": 9, "kind": "file", "icon": "file", "color": "#112233" },
                { "start": 10, "end": 12, "kind": "skill", "icon": "book-open", "color": "#ff8800" },
                { "start": 13, "end": 26, "kind": "attachment", "icon": "file-image", "color": "#4c9df3" },
                { "start": 27, "end": 35, "kind": "agent", "icon": "ai-agent", "color": "#4c9df3", "avatarKey": "agent:general:#d4a373" },
            ]
        });
        let config = parse_plan(Some(&valid)).expect("valid config");
        assert_eq!(
            config,
            PlanConfig {
                owner_id: "desktop-composer-editor".into(),
                input_id: "desktop-composer-input".into(),
                text_length: 40,
                chips: vec![
                    Chip {
                        start: 0,
                        end: 9,
                        kind: "file".into(),
                        icon: "file".into(),
                        color: "#112233".into(),
                        avatar_key: None,
                    },
                    Chip {
                        start: 10,
                        end: 12,
                        kind: "skill".into(),
                        icon: "book-open".into(),
                        color: "#ff8800".into(),
                        avatar_key: None,
                    },
                    Chip {
                        start: 13,
                        end: 26,
                        kind: "attachment".into(),
                        icon: "file-image".into(),
                        color: "#4c9df3".into(),
                        avatar_key: None,
                    },
                    Chip {
                        start: 27,
                        end: 35,
                        kind: "agent".into(),
                        icon: "ai-agent".into(),
                        color: "#4c9df3".into(),
                        avatar_key: Some("agent:general:#d4a373".into()),
                    },
                ],
            }
        );

        let inactive = json!({ "ownerID": "o", "inputID": "i", "textLength": 20, "chips": [] });
        let parsed_inactive = parse_plan(Some(&inactive)).expect("inactive config");
        assert!(parsed_inactive.chips.is_empty());
        assert_eq!(parsed_inactive.text_length, 20);

        assert!(parse_plan(None).is_none());
        assert!(parse_plan(Some(&json!({ "ownerID": "", "inputID": "i", "textLength": 1, "chips": [] }))).is_none());
        assert!(parse_plan(Some(&json!({ "ownerID": "o", "inputID": "i", "textLength": true, "chips": [] }))).is_none());
        assert!(parse_plan(Some(&json!({ "ownerID": "o", "inputID": "i", "textLength": 1.5, "chips": [] }))).is_none());

        let over_cap: Vec<_> = (0..65)
            .map(|_| json!({ "start": 0, "end": 2, "kind": "file", "icon": "file", "color": "#000000" }))
            .collect();
        assert!(parse_plan(Some(&json!({ "ownerID": "o", "inputID": "i", "textLength": 10, "chips": over_cap }))).is_none());

        let mixed_invalid = json!({
            "ownerID": "o",
            "inputID": "i",
            "textLength": 20,
            "chips": [
                { "start": 5, "end": 5, "kind": "file", "icon": "file", "color": "#000000" },
                { "start": 6, "end": 21, "kind": "file", "icon": "file", "color": "#000000" },
                { "start": 0, "end": 3, "kind": "unknown", "icon": "file", "color": "#000000" },
                { "start": 4, "end": 7, "kind": "file", "icon": "unknown", "color": "#000000" },
                { "start": 8, "end": 11, "kind": "file", "icon": "file", "color": "red" },
                { "start": 12, "end": 15, "kind": "agent", "icon": "ai-agent", "color": "#00ff00", "avatarKey": "bad key with spaces" },
                { "start": 14, "end": 18, "kind": "file", "icon": "file", "color": "#00ff00" },
            ]
        });
        let filtered = parse_plan(Some(&mixed_invalid)).expect("filtered plan");
        assert_eq!(filtered.chips.len(), 1);
        assert_eq!(filtered.chips[0].kind, "agent");
        assert_eq!(filtered.chips[0].avatar_key, None);
    }

    #[test]
    fn avatar_key_cache_and_svg_rasterizer_enforce_bounds() {
        assert!(is_valid_avatar_key("agent:general:#d4a373"));
        assert!(is_valid_avatar_key("agent:h_deadbeef:#112233"));
        assert!(!is_valid_avatar_key(""));
        assert!(!is_valid_avatar_key("agent:bad space:#112233"));
        assert!(!is_valid_avatar_key(&"a".repeat(81)));

        let mut cache = AvatarCache::new(2, 32);
        assert!(!cache.insert("too-big".into(), 0u8, 64));
        assert!(cache.insert("k1".into(), 1u8, 16));
        assert!(cache.insert("k2".into(), 2u8, 16));
        assert_eq!(cache.get("k1"), Some(&1)); // touch k1 so k2 becomes oldest
        assert!(cache.insert("k3".into(), 3u8, 16));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.total_bytes(), 32);
        assert!(cache.contains("k1"));
        assert!(!cache.contains("k2"));
        assert!(cache.contains("k3"));

        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#22aa66"/></svg>"##;
        let png = rasterize_avatar_png(svg, 64, true).expect("rasterized avatar PNG");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(&png[16..20], &64u32.to_be_bytes());
        assert_eq!(&png[20..24], &64u32.to_be_bytes());
        assert!(rasterize_avatar_png("", 64, true).is_none());
        assert!(rasterize_avatar_png("<svg><rect", 64, true).is_none());
        assert!(rasterize_avatar_png(&"x".repeat(65_537), 64, true).is_none());
    }

    #[test]
    fn hex_rgba_and_icons_decode_cleanly() {
        assert_eq!(parse_hex_rgba("#000000"), Some((0.0, 0.0, 0.0, 1.0)));
        assert_eq!(parse_hex_rgba("#ff00ff"), Some((1.0, 0.0, 1.0, 1.0)));
        assert_eq!(parse_hex_rgba("#ffffff00"), Some((1.0, 1.0, 1.0, 0.0)));
        assert_eq!(parse_hex_rgba("red"), None);
        assert_eq!(parse_hex_rgba("#fff"), None);

        assert_eq!(ALL_ICON_NAMES.len(), 7);
        for name in ALL_ICON_NAMES {
            let b64 = icon_base64(name).expect("icon exists");
            let bytes = STANDARD.decode(b64).expect("valid base64");
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "{name} must be a PNG");
        }
    }

    #[test]
    fn lifted_pad_matcher_accepts_entrance_offset_and_rejects_unrelated_rects() {
        use super::lifted_pad_match_distance_sq;

        assert_eq!(
            lifted_pad_match_distance_sq((100.0, 200.0, 520.0, 44.0), (100.0, 200.0, 520.0, 44.0)),
            Some(0.0)
        );
        // Entrance motion translateY offset (~6pt) still matches while size stays identical.
        assert_eq!(
            lifted_pad_match_distance_sq((100.0, 200.0, 520.0, 44.0), (100.0, 206.0, 520.0, 44.0)),
            Some(36.0)
        );
        // Unrelated sidebar search input (different width/origin) is rejected.
        assert_eq!(
            lifted_pad_match_distance_sq((100.0, 200.0, 520.0, 44.0), (12.0, 40.0, 220.0, 32.0)),
            None
        );
        // Zero-sized rects are rejected.
        assert_eq!(
            lifted_pad_match_distance_sq((100.0, 200.0, 0.0, 44.0), (100.0, 200.0, 0.0, 44.0)),
            None
        );
    }

    #[test]
    fn chip_style_and_rect_diff_helpers_detect_only_material_changes() {
        use super::{chip_style_matches, rect_differs};

        let a = Chip {
            start: 1,
            end: 11,
            kind: "attachment".into(),
            icon: "file-image".into(),
            color: "#0072c3".into(),
            avatar_key: None,
        };
        let shifted = Chip {
            start: 6,
            end: 16,
            ..a.clone()
        };
        let resized = Chip {
            start: 6,
            end: 17,
            ..a.clone()
        };
        let recolored = Chip {
            color: "#112233".into(),
            ..a.clone()
        };
        assert!(chip_style_matches(&a, &shifted));
        assert!(!chip_style_matches(&a, &resized));
        assert!(!chip_style_matches(&a, &recolored));

        assert!(!rect_differs((10.0, 2.0, 14.0, 14.0), (10.1, 2.1, 14.0, 14.0), 0.25));
        assert!(rect_differs((10.0, 2.0, 14.0, 14.0), (12.0, 2.0, 14.0, 14.0), 0.25));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn appkit_inline_chips_stay_on_fast_path_across_suffix_and_prefix_typing() {
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            super::macos::run_appkit_typing_stability_test(mtm);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn appkit_text_storage_observer_does_not_reenter_layout_on_set_text_color() {
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            super::macos::run_appkit_observer_reentrancy_test(mtm);
        }
    }
}
