//! Preserves `NSTextField` alignment when `nsh-platform-macos` updates single-line
//! input text with an `NSAttributedString` that omits `NSParagraphStyleAttributeName`.
//!
//! In `nsh-platform-macos` 0.8.0 (`apply_field_text` and multiline placeholder setup),
//! unfocused fields call `setAlignment:` and then `setAttributedStringValue:` with an
//! attributed string containing only font, color, and optional kern. In AppKit, drawing
//! an `attributedStringValue` without a paragraph style falls back to
//! `NSParagraphStyle.defaultParagraphStyle` (`NSTextAlignmentNatural`, left in LTR),
//! causing right- or center-aligned inputs (such as Settings text and numeric fields)
//! to render left-aligned while idle and jump to their configured alignment on focus.

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};

    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, Imp, Sel};
    use objc2::{ClassType, sel};
    use objc2_app_kit::{
        NSLineBreakMode, NSMutableParagraphStyle, NSParagraphStyleAttributeName, NSTextAlignment,
        NSTextField, NSWritingDirection,
    };
    use objc2_foundation::{NSAttributedString, NSMutableAttributedString, NSRange};

    type SetAttributedStringValueImp =
        unsafe extern "C" fn(*mut NSTextField, Sel, *mut NSAttributedString);

    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static ORIG_SET_ATTRIBUTED_STRING_VALUE: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

    /// Returns a copy of `attr` carrying `align`, `direction`, and `line_break`
    /// when `attr` is non-empty, has no paragraph style of its own, and the field
    /// has a non-default alignment or writing direction.
    fn apply_field_paragraph_style(
        attr: &NSAttributedString,
        align: NSTextAlignment,
        direction: NSWritingDirection,
        line_break: Option<NSLineBreakMode>,
    ) -> Option<Retained<NSMutableAttributedString>> {
        let len = attr.length();
        if len == 0 {
            return None;
        }
        if align == NSTextAlignment::Natural && direction == NSWritingDirection::Natural {
            return None;
        }
        let mut effective = NSRange::new(0, 0);
        // SAFETY: `len > 0`, `0` is a valid UTF-16 index, and `NSParagraphStyleAttributeName`
        // is an immutable AppKit attribute key.
        let existing = unsafe {
            attr.attribute_atIndex_effectiveRange(
                NSParagraphStyleAttributeName,
                0,
                &mut effective,
            )
        };
        if existing.is_some() || effective.length != len {
            return None;
        }

        let paragraph = NSMutableParagraphStyle::new();
        paragraph.setAlignment(align);
        paragraph.setBaseWritingDirection(direction);
        if let Some(mode) = line_break {
            paragraph.setLineBreakMode(mode);
        }

        let mutable = NSMutableAttributedString::from_attributed_nsstring(attr);
        // SAFETY: `NSParagraphStyleAttributeName` takes an `NSParagraphStyle` value and
        // `0..len` is the exact bounds of `mutable`.
        unsafe {
            mutable.addAttribute_value_range(
                NSParagraphStyleAttributeName,
                &paragraph,
                NSRange::new(0, len),
            );
        }
        Some(mutable)
    }

    unsafe extern "C" fn hooked_set_attributed_string_value(
        this: *mut NSTextField,
        cmd: Sel,
        value: *mut NSAttributedString,
    ) {
        let orig_ptr = ORIG_SET_ATTRIBUTED_STRING_VALUE.load(Ordering::Acquire);
        if orig_ptr.is_null() {
            return;
        }
        // SAFETY: `orig_ptr` was obtained from `class_getInstanceMethod` /
        // `method_setImplementation` for `-[NSTextField setAttributedStringValue:]`.
        let orig: SetAttributedStringValueImp = unsafe { std::mem::transmute(orig_ptr) };

        if this.is_null() || value.is_null() {
            unsafe { orig(this, cmd, value) };
            return;
        }

        // SAFETY: AppKit invokes this Objective-C method with valid non-null `self` and
        // `NSAttributedString` arguments on the main thread.
        let field = unsafe { &*this };
        let attr = unsafe { &*value };

        let align = field.alignment();
        let direction = field.baseWritingDirection();
        if attr.length() == 0 {
            unsafe { orig(this, cmd, value) };
            // AppKit may reset cell alignment/writing direction when given an empty
            // attributed string without a paragraph style; restore the field's setting.
            if field.alignment() != align {
                field.setAlignment(align);
            }
            if field.baseWritingDirection() != direction {
                field.setBaseWritingDirection(direction);
            }
            return;
        }

        let line_break = field.cell().map(|cell| cell.lineBreakMode());
        if let Some(patched) = apply_field_paragraph_style(attr, align, direction, line_break) {
            if field.attributedStringValue().isEqualToAttributedString(&patched) {
                return;
            }
            let patched_ptr = Retained::as_ptr(&patched) as *mut NSAttributedString;
            unsafe { orig(this, cmd, patched_ptr) };
            return;
        }

        unsafe { orig(this, cmd, value) };
    }

    pub fn install() {
        if INSTALLED.swap(true, Ordering::AcqRel) {
            return;
        }
        let cls = NSTextField::class() as *const AnyClass as *mut AnyClass;
        let sel = sel!(setAttributedStringValue:);
        // SAFETY: `NSTextField` is a registered AppKit class and
        // `setAttributedStringValue:` is an existing `NSControl` instance method whose
        // ABI matches `SetAttributedStringValueImp`. We add the override directly on
        // `NSTextField` when inherited so unrelated `NSControl` subclasses are untouched.
        unsafe {
            let orig_method = objc2::ffi::class_getInstanceMethod(cls, sel);
            if orig_method.is_null() {
                log::warn!("NSTextField setAttributedStringValue: not found; skipping alignment hook");
                return;
            }
            let orig_imp = objc2::ffi::method_getImplementation(orig_method);
            let types = objc2::ffi::method_getTypeEncoding(orig_method);
            let Some(orig_fn) = orig_imp else {
                return;
            };
            ORIG_SET_ATTRIBUTED_STRING_VALUE.store(orig_fn as *mut c_void, Ordering::Release);

            let new_imp: Imp = std::mem::transmute::<SetAttributedStringValueImp, Imp>(
                hooked_set_attributed_string_value,
            );
            let added = objc2::ffi::class_addMethod(cls, sel, new_imp, types);
            if !added.as_bool()
                && let Some(prev) = objc2::ffi::method_setImplementation(orig_method, new_imp)
            {
                ORIG_SET_ATTRIBUTED_STRING_VALUE.store(prev as *mut c_void, Ordering::Release);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2::runtime::AnyObject;
        use objc2::{AnyThread, MainThreadMarker, MainThreadOnly, msg_send};
        use objc2_app_kit::{
            NSColor, NSFont, NSFontAttributeName, NSForegroundColorAttributeName,
            NSParagraphStyle,
        };
        use objc2_foundation::{NSMutableDictionary, NSPoint, NSRect, NSSize, NSString};

        fn unaligned_attributed(text: &str) -> Retained<NSAttributedString> {
            let font = NSFont::systemFontOfSize(13.0);
            let color = NSColor::whiteColor();
            let attrs = NSMutableDictionary::<objc2_foundation::NSAttributedStringKey, AnyObject>::new();
            // SAFETY: immutable AppKit attribute keys with documented value types.
            unsafe {
                attrs.insert(NSFontAttributeName, &font);
                attrs.insert(NSForegroundColorAttributeName, &color);
                NSAttributedString::initWithString_attributes(
                    NSAttributedString::alloc(),
                    &NSString::from_str(text),
                    Some(&attrs),
                )
            }
        }

        fn paragraph_style_of(attr: &NSAttributedString) -> Option<Retained<NSParagraphStyle>> {
            if attr.length() == 0 {
                return None;
            }
            let obj = unsafe {
                attr.attribute_atIndex_effectiveRange(
                    NSParagraphStyleAttributeName,
                    0,
                    ptr::null_mut(),
                )
            }?;
            obj.downcast::<NSParagraphStyle>().ok()
        }

        #[test]
        fn patches_unaligned_attributed_string_for_non_natural_alignment_and_rtl() {
            let raw = unaligned_attributed("Yuri");

            let patched = apply_field_paragraph_style(
                &raw,
                NSTextAlignment::Right,
                NSWritingDirection::Natural,
                Some(NSLineBreakMode::ByClipping),
            )
            .expect("right-aligned unstyled text must be patched");
            let para = paragraph_style_of(&patched).expect("paragraph style must be present");
            assert_eq!(para.alignment(), NSTextAlignment::Right);
            assert_eq!(para.baseWritingDirection(), NSWritingDirection::Natural);
            assert_eq!(para.lineBreakMode(), NSLineBreakMode::ByClipping);

            // Natural alignment + Natural direction leaves the string untouched.
            assert!(
                apply_field_paragraph_style(
                    &raw,
                    NSTextAlignment::Natural,
                    NSWritingDirection::Natural,
                    Some(NSLineBreakMode::ByClipping),
                )
                .is_none()
            );

            // RTL writing direction with Natural alignment is preserved.
            let rtl = apply_field_paragraph_style(
                &raw,
                NSTextAlignment::Natural,
                NSWritingDirection::RightToLeft,
                None,
            )
            .expect("RTL writing direction must be patched");
            let rtl_para = paragraph_style_of(&rtl).expect("RTL paragraph style must be present");
            assert_eq!(rtl_para.baseWritingDirection(), NSWritingDirection::RightToLeft);

            // Caller-provided paragraph style is never overwritten.
            let explicit = NSMutableAttributedString::from_attributed_nsstring(&raw);
            let center = NSMutableParagraphStyle::new();
            center.setAlignment(NSTextAlignment::Center);
            unsafe {
                explicit.addAttribute_value_range(
                    NSParagraphStyleAttributeName,
                    &center,
                    NSRange::new(0, explicit.length()),
                );
            }
            assert!(
                apply_field_paragraph_style(
                    &explicit,
                    NSTextAlignment::Right,
                    NSWritingDirection::Natural,
                    Some(NSLineBreakMode::ByClipping),
                )
                .is_none()
            );
        }

        /// Measures the horizontal pixel range `[min_x, max_x]` of drawn text in an
        /// offscreen `NSTextField` bitmap.
        fn rendered_ink_x_range(field: &NSTextField) -> Option<(usize, usize)> {
            let bounds = field.bounds();
            let rep: Option<Retained<AnyObject>> = unsafe {
                msg_send![field, bitmapImageRepForCachingDisplayInRect: bounds]
            };
            let rep = rep?;
            let _: () = unsafe {
                msg_send![field, cacheDisplayInRect: bounds, toBitmapImageRep: &*rep]
            };
            let width: isize = unsafe { msg_send![&*rep, pixelsWide] };
            let height: isize = unsafe { msg_send![&*rep, pixelsHigh] };
            let bytes_per_row: isize = unsafe { msg_send![&*rep, bytesPerRow] };
            let bits_per_pixel: isize = unsafe { msg_send![&*rep, bitsPerPixel] };
            let data: *const u8 = unsafe { msg_send![&*rep, bitmapData] };
            if data.is_null() || width <= 0 || height <= 0 || bits_per_pixel < 32 {
                return None;
            }
            let bpp = (bits_per_pixel / 8) as usize;
            let row_stride = bytes_per_row as usize;
            let mut min_x = usize::MAX;
            let mut max_x = 0usize;
            for y in 0..(height as usize) {
                for x in 0..(width as usize) {
                    let offset = y * row_stride + x * bpp;
                    // Check alpha channel (RGBA/BGRA -> byte 3).
                    let alpha = unsafe { *data.add(offset + 3) };
                    if alpha > 20 {
                        min_x = min_x.min(x);
                        max_x = max_x.max(x);
                    }
                }
            }
            (min_x <= max_x).then_some((min_x, max_x))
        }

        #[test]
        fn appkit_nstextfield_keeps_right_alignment_after_hook_install() {
            let Some(mtm) = MainThreadMarker::new() else {
                // AppKit view allocation requires the process main thread (`--test-threads=1`).
                return;
            };

            let field = NSTextField::initWithFrame(
                NSTextField::alloc(mtm),
                NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(160.0, 28.0)),
            );
            field.setBezeled(false);
            field.setBordered(false);
            field.setDrawsBackground(false);
            if let Some(cell) = field.cell() {
                cell.setScrollable(true);
                cell.setWraps(false);
                cell.setLineBreakMode(NSLineBreakMode::ByClipping);
            }

            // Simulate `nsh-platform-macos`: setAlignment(Right), then apply_field_text.
            field.setAlignment(NSTextAlignment::Right);
            let raw = unaligned_attributed("Yuri");

            let bitmap_width = |f: &NSTextField| -> usize {
                let width: isize = unsafe {
                    let rep: Retained<AnyObject> = msg_send![
                        f,
                        bitmapImageRepForCachingDisplayInRect: f.bounds()
                    ];
                    msg_send![&*rep, pixelsWide]
                };
                width as usize
            };

            // Before installing our hook, reproduce the exact AppKit bug:
            // `setAttributedStringValue:` with no paragraph style draws left-aligned.
            field.setAttributedStringValue(&raw);
            let width = bitmap_width(&field);
            let (before_min, before_max) = rendered_ink_x_range(&field)
                .expect("offscreen NSTextField bitmap should contain rendered glyphs");
            assert!(
                before_max < width / 2,
                "expected pre-fix unaligned attributed string to draw in left half of {width}px bitmap, got {before_min}..={before_max}"
            );

            // Install the swizzle (idempotent) and verify both attributes and rendered pixels.
            install();
            install();

            field.setAlignment(NSTextAlignment::Right);
            field.setAttributedStringValue(&raw);
            assert_eq!(field.alignment(), NSTextAlignment::Right);
            let stored = field.attributedStringValue();
            let para = paragraph_style_of(&stored).expect("hooked field must keep paragraph style");
            assert_eq!(para.alignment(), NSTextAlignment::Right);
            assert_eq!(para.lineBreakMode(), NSLineBreakMode::ByClipping);

            let (min_x, max_x) = rendered_ink_x_range(&field)
                .expect("offscreen NSTextField bitmap should contain rendered glyphs after fix");
            assert!(
                min_x > width / 2,
                "expected right-aligned ink in right half of {width}px bitmap, got {min_x}..={max_x}"
            );

            // Clearing to empty string and repopulating must preserve Right alignment.
            let empty = unaligned_attributed("");
            field.setAttributedStringValue(&empty);
            assert_eq!(field.alignment(), NSTextAlignment::Right);
            field.setStringValue(&NSString::from_str("100"));
            field.setAttributedStringValue(&unaligned_attributed("100"));
            let para_after_empty = paragraph_style_of(&field.attributedStringValue())
                .expect("repopulated field must keep paragraph style");
            assert_eq!(para_after_empty.alignment(), NSTextAlignment::Right);

            // Re-aligning to Center updates the stored paragraph style.
            field.setAlignment(NSTextAlignment::Center);
            field.setAttributedStringValue(&unaligned_attributed("100"));
            let para_center = paragraph_style_of(&field.attributedStringValue())
                .expect("re-aligned field must update paragraph style");
            assert_eq!(para_center.alignment(), NSTextAlignment::Center);
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos::install;

#[cfg(not(target_os = "macos"))]
pub fn install() {}
