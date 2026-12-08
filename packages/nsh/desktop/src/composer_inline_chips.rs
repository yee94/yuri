//! Native inline chip decoration bridge (`yuri.composer.inlineChips`) for desktop hosts.
//!
//! Mirrors the iOS (`ios/ComposerInlineChips.swift`) and Android
//! (`android/.../ComposerInlineChipBridge.java`) contract:
//! - The real multiline `Input` remains the only editor (logical text, selection, IME, undo,
//!   and drafts stay untouched).
//! - On macOS AppKit, the component resolves the sibling `NSTextView`, reserves icon advance
//!   with `.kern` + clear trigger color, overlays a non-interactive tinted `NSImageView` at the
//!   glyph position, tints the label range, and hides the trailing `]` on attachment citations.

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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chip {
    pub start: usize,
    pub end: usize,
    pub kind: String,
    pub icon: String,
    pub color: String,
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
        "file" | "directory" | "agent" | "skill" | "session" | "attachment"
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
        chips.push(Chip {
            start,
            end,
            kind: kind.to_owned(),
            icon: icon.to_owned(),
            color: color.to_owned(),
        });
    }
    Some(PlanConfig {
        owner_id: owner_id.to_owned(),
        input_id: input_id.to_owned(),
        text_length,
        chips,
    })
}

#[cfg(target_os = "macos")]
mod macos {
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

    use super::{COMPONENT_NAME, Chip, PlanConfig, parse_hex_rgba, parse_plan};
    use crate::composer_inline_chip_icons::icon_base64;

    const MARKER_KEY: &str = "YuriComposerInlineChip";
    const ICON_AX_ID: &str = "yuri-inline-chip-icon";

    static NEXT_OWNER_ID: AtomicU64 = AtomicU64::new(1);

    thread_local! {
        static ICON_CACHE: RefCell<HashMap<String, Retained<NSImage>>> = RefCell::new(HashMap::new());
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
        fn new(mtm: MainThreadMarker, image: &NSImage, color: &NSColor) -> Retained<Self> {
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
    }

    struct OwnerState {
        mtm: MainThreadMarker,
        registration: ObjcWeak<RegistrationView>,
        plan: Option<PlanConfig>,
        foreground: Option<Retained<NSColor>>,
        editor: Option<ObjcWeak<NSTextView>>,
        observers: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
        applied: Vec<Chip>,
        applied_length: isize,
        applied_font: Option<Retained<NSFont>>,
        applied_foreground: Option<Retained<NSColor>>,
        foreground_dirty: bool,
        icon_views: Vec<Retained<ChipIconView>>,
        scheduled: bool,
        removed: bool,
        applying: Rc<Cell<bool>>,
        retry_count: u8,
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
                applied_length: -1,
                applied_font: None,
                applied_foreground: None,
                foreground_dirty: false,
                icon_views: Vec::new(),
                scheduled: false,
                removed: false,
                applying: Rc::new(Cell::new(false)),
                retry_count: 0,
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
            self.applied_length = -1;
            self.applied_font = None;
            self.applied_foreground = None;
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
            if self.applied_length != len as isize
                || self.applied.len() != chips.len()
                || self.icon_views.len() != chips.len()
            {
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
            let ns_text = editor.string();
            let editor_ptr: *const NSView = &***editor;
            for (index, chip) in chips.iter().enumerate() {
                if self.applied[index] != *chip {
                    return false;
                }
                // SAFETY: main-thread superview check on attached overlay view.
                let superview = unsafe { self.icon_views[index].superview() };
                if superview.is_none_or(|sv| (&*sv as *const NSView) != editor_ptr) {
                    return false;
                }
                if chip.start >= len {
                    return false;
                }
                // SAFETY: chip.start < len == storage.length().
                let mark = unsafe {
                    storage.attribute_atIndex_effectiveRange(&marker, chip.start, ptr::null_mut())
                };
                let mark_ok = mark
                    .as_deref()
                    .and_then(|obj| obj.downcast_ref::<NSString>())
                    .is_some_and(|s| s.to_string() == chip.kind);
                if !mark_ok {
                    return false;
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
            }
            true
        }

        fn position_icons(&self, editor: &NSTextView) {
            if editor.hasMarkedText() {
                return;
            }
            // SAFETY: main-thread access to the text view's TextKit 1 layout manager & container.
            let (Some(layout), Some(container), Some(storage)) = (
                unsafe { editor.layoutManager() },
                unsafe { editor.textContainer() },
                unsafe { editor.textStorage() },
            ) else {
                return;
            };
            layout.ensureLayoutForTextContainer(&container);
            let origin = editor.textContainerOrigin();
            let font = editor
                .font()
                .unwrap_or_else(|| NSFont::systemFontOfSize(14.0));
            let em = font.pointSize();
            let visual_center_above_baseline = (font.ascender() + font.descender()) / 2.0;
            let storage_len = storage.length();
            for (index, chip) in self.applied.iter().enumerate() {
                let Some(icon_view) = self.icon_views.get(index) else {
                    break;
                };
                if chip.start >= storage_len {
                    icon_view.setHidden(true);
                    continue;
                }
                // SAFETY: chip.start < storage_len; actualCharacterRange is nullable.
                let glyph_range = unsafe {
                    layout.glyphRangeForCharacterRange_actualCharacterRange(
                        NSRange::new(chip.start, 1),
                        ptr::null_mut(),
                    )
                };
                if glyph_range.location == NSNotFound as usize || glyph_range.length == 0 {
                    icon_view.setHidden(true);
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
                icon_view.setFrame(NSRect::new(NSPoint::new(x, y), NSSize::new(em, em)));
                icon_view.setHidden(false);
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

    fn has_any_marker(storage: &NSTextStorage, len: usize) -> bool {
        if len == 0 {
            return false;
        }
        let marker = marker_attr_key();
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
            if val.is_some() {
                return true;
            }
            idx = effective
                .location
                .saturating_add(effective.length.max(1));
        }
        false
    }

    fn restore_typing_attributes(editor: &NSTextView, base: &NSColor, marker: &NSString) {
        let current = editor.typingAttributes();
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
        let delay_ms = {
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
            DELAYS_MS[idx]
        };
        let when = DispatchTime::NOW.time(Duration::from_millis(delay_ms).as_nanos() as i64);
        let _ = DispatchQueue::main().after(when, move || {
            schedule(owner_id);
        });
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

        if found.hasMarkedText() {
            return;
        }

        let ns_text = found.string();
        let len = ns_text.length();
        if len != plan.text_length && !plan.chips.is_empty() {
            drop(state);
            retry_later(owner_id);
            return;
        }
        state.retry_count = 0;

        let chips: Vec<Chip> = plan
            .chips
            .iter()
            .filter(|chip| {
                if chip.end > len || chip.start >= chip.end {
                    return false;
                }
                let trigger = ns_text.characterAtIndex(chip.start);
                if chip.kind == "attachment" {
                    trigger == b'[' as u16 && ns_text.characterAtIndex(chip.end - 1) == b']' as u16
                } else {
                    trigger == b'@' as u16
                }
            })
            .cloned()
            .collect();

        if chips.is_empty() {
            state.clear();
            if state.foreground_dirty {
                if let Some(base) = state.foreground.clone() {
                    let marker = marker_attr_key();
                    state.applying.set(true);
                    found.setTextColor(Some(&base));
                    found.setInsertionPointColor(Some(&base));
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
                    restore_typing_attributes(&found, &base, &marker);
                    state.applying.set(false);
                }
                state.foreground_dirty = false;
            }
            return;
        }

        let font = found
            .font()
            .unwrap_or_else(|| NSFont::systemFontOfSize(14.0));
        let base = state
            .foreground
            .clone()
            .or_else(|| state.applied_foreground.clone())
            .or_else(|| found.textColor())
            .unwrap_or_else(NSColor::labelColor);

        // SAFETY: main-thread access to the editor's own textStorage.
        let Some(storage) = (unsafe { found.textStorage() }) else {
            return;
        };

        if chips.len() == plan.chips.len()
            && state.is_applied(&found, &storage, &chips, &font, &base, len)
        {
            state.position_icons(&found);
            return;
        }

        let em = font.pointSize();
        let marker = marker_attr_key();
        let clear_color = NSColor::clearColor();
        let close_bracket = NSString::from_str("]");
        let close_bracket_width = measure_width(&close_bracket, &font);

        state.applying.set(true);
        storage.beginEditing();
        let all = NSRange::new(0, len);
        // SAFETY: valid attribute keys and range within storage.
        unsafe {
            storage.removeAttribute_range(NSKernAttributeName, all);
            storage.removeAttribute_range(&marker, all);
            storage.addAttribute_value_range(NSForegroundColorAttributeName, &base, all);
        }
        state.remove_icons();
        let mut next_applied = Vec::with_capacity(chips.len());
        let mtm = state.mtm;

        for chip in chips {
            let Some(color) = ns_color_from_hex(&chip.color) else {
                continue;
            };
            let Some(icon_img) = template_icon(&chip.icon) else {
                continue;
            };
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

            let icon_view = ChipIconView::new(mtm, &icon_img, &color);
            found.addSubview(&icon_view);
            state.icon_views.push(icon_view);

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

        storage.endEditing();
        // Do NOT call `found.setTextColor(Some(&base))` here: AppKit's `setTextColor:` overwrites
        // `NSForegroundColorAttributeName` across the entire `NSTextStorage` and wipes chip colors!
        found.setInsertionPointColor(Some(&base));
        restore_typing_attributes(&found, &base, &marker);

        state.applied = next_applied;
        state.applied_length = len as isize;
        state.applied_font = Some(font);
        state.applied_foreground = Some(base);
        state.foreground_dirty = false;
        state.position_icons(&found);
        state.applying.set(false);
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
                    state.plan = parse_plan(value);
                    state.retry_count = 0;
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
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use std::rc::Rc;

    use nsh_platform_windows::{ComponentContext, Components, NativeComponent};
    use serde_json::Value as JsonValue;

    use super::COMPONENT_NAME;

    /// Windowless RichEdit inputs are internal to `nsh-platform-windows`, so the
    /// decoration registration is a safe no-op on Windows while keeping the
    /// shared `<NativeComposerInlineChips>` component registered without warnings.
    struct NoopInlineChipsComponent;

    impl NativeComponent for NoopInlineChipsComponent {
        fn set_prop(&mut self, _name: &str, _value: Option<&JsonValue>) {}
    }

    pub fn register(components: &Components) {
        components.register(
            COMPONENT_NAME,
            Rc::new(|_cx: ComponentContext| Box::new(NoopInlineChipsComponent)),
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

    use super::{Chip, PlanConfig, parse_hex_rgba, parse_plan};
    use crate::composer_inline_chip_icons::{ALL_ICON_NAMES, icon_base64};

    #[test]
    fn plan_checks_match_ios_and_android_contract() {
        let valid = json!({
            "ownerID": "desktop-composer-editor",
            "inputID": "desktop-composer-input",
            "textLength": 28,
            "chips": [
                { "start": 0, "end": 9, "kind": "file", "icon": "file", "color": "#112233" },
                { "start": 10, "end": 12, "kind": "skill", "icon": "book-open", "color": "#ff8800" },
                { "start": 13, "end": 26, "kind": "attachment", "icon": "file-image", "color": "#4c9df3" },
            ]
        });
        let config = parse_plan(Some(&valid)).expect("valid config");
        assert_eq!(
            config,
            PlanConfig {
                owner_id: "desktop-composer-editor".into(),
                input_id: "desktop-composer-input".into(),
                text_length: 28,
                chips: vec![
                    Chip {
                        start: 0,
                        end: 9,
                        kind: "file".into(),
                        icon: "file".into(),
                        color: "#112233".into(),
                    },
                    Chip {
                        start: 10,
                        end: 12,
                        kind: "skill".into(),
                        icon: "book-open".into(),
                        color: "#ff8800".into(),
                    },
                    Chip {
                        start: 13,
                        end: 26,
                        kind: "attachment".into(),
                        icon: "file-image".into(),
                        color: "#4c9df3".into(),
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
                { "start": 12, "end": 15, "kind": "agent", "icon": "ai-agent", "color": "#00ff00" },
                { "start": 14, "end": 18, "kind": "file", "icon": "file", "color": "#00ff00" },
            ]
        });
        let filtered = parse_plan(Some(&mixed_invalid)).expect("filtered plan");
        assert_eq!(filtered.chips.len(), 1);
        assert_eq!(filtered.chips[0].kind, "agent");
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
}
