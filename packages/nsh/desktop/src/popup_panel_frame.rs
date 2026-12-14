//! Prevents AppKit from clamping `nsh-platform-macos`'s `NshPopupPanel` down to
//! `screen.visibleFrame()` when the transparent shadow/motion margin extends above
//! the menu bar (or past other screen edges).
//!
//! In `nsh-platform-macos` (`popup.rs`), every anchored overlay (`beyond_root = true`)
//! is hosted in a borderless `NSPanel` (`NshPopupPanel`) expanded symmetrically around
//! the overlay frame by `margin(view)` (e.g. `my = 96pt` in dark mode for a `44pt` blur
//! `boxShadow` + `12pt` `MOTION_ROOM`). For top-titlebar popovers placed at `y = 44pt`,
//! `area.origin.y` becomes `-52pt`. Because `NshPopupPanel` does not override
//! `-[NSWindow constrainFrameRect:toScreen:]`, AppKit pushes the panel down to the
//! bottom of the menu bar while `PopupHost`'s bounds origin still offsets content by
//! `my`, dropping the visible popover by `52pt`.
//!
//! `nsh-core` has already constrained the overlay's own frame to `screen.visibleFrame()`,
//! so only the transparent shadow/motion margin extends beyond it. Returning `rect`
//! unchanged for `NshPopupPanel` (while forwarding every other `NSPanel` subclass to
//! the original implementation) preserves exact anchored placement.

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, c_void};
    use std::ptr;
    use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};

    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::sel;
    use objc2_foundation::NSRect;

    type ConstrainFrameRectImp =
        unsafe extern "C" fn(*mut AnyObject, Sel, NSRect, *mut AnyObject) -> NSRect;

    const POPUP_PANEL_CLASS_NAME: &[u8] = b"NshPopupPanel";

    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static ORIG_CONSTRAIN_FRAME_RECT: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

    /// Returns `true` when `cls` is `NshPopupPanel` (or a runtime subclass such as
    /// `NSKVONotifying_NshPopupPanel` whose superclass chain passes through it).
    unsafe fn is_nsh_popup_panel_class(mut cls: *const AnyClass) -> bool {
        while !cls.is_null() {
            let name = unsafe { objc2::ffi::class_getName(cls) };
            if !name.is_null() {
                // SAFETY: `class_getName` returns a NUL-terminated static C string owned
                // by the Objective-C runtime.
                let bytes = unsafe { CStr::from_ptr(name) }.to_bytes();
                if bytes == POPUP_PANEL_CLASS_NAME {
                    return true;
                }
                if bytes == b"NSPanel" || bytes == b"NSWindow" {
                    return false;
                }
            }
            cls = unsafe { objc2::ffi::class_getSuperclass(cls) };
        }
        false
    }

    /// Returns `true` when `obj` is an instance of `NshPopupPanel` (including any
    /// runtime KVO subclass whose superclass chain passes through `NshPopupPanel`).
    unsafe fn is_nsh_popup_panel(obj: *mut AnyObject) -> bool {
        if obj.is_null() {
            return false;
        }
        let cls = unsafe { objc2::ffi::object_getClass(obj.cast()) };
        unsafe { is_nsh_popup_panel_class(cls) }
    }

    unsafe extern "C" fn hooked_constrain_frame_rect(
        this: *mut AnyObject,
        cmd: Sel,
        rect: NSRect,
        screen: *mut AnyObject,
    ) -> NSRect {
        if unsafe { is_nsh_popup_panel(this) } {
            return rect;
        }
        let orig_ptr = ORIG_CONSTRAIN_FRAME_RECT.load(Ordering::Acquire);
        if orig_ptr.is_null() {
            return rect;
        }
        // SAFETY: `orig_ptr` was obtained from `class_getInstanceMethod` /
        // `method_setImplementation` for `-[NSPanel constrainFrameRect:toScreen:]`.
        let orig: ConstrainFrameRectImp = unsafe { std::mem::transmute(orig_ptr) };
        unsafe { orig(this, cmd, rect, screen) }
    }

    pub fn install() {
        if INSTALLED.swap(true, Ordering::AcqRel) {
            return;
        }
        let Some(cls) = AnyClass::get(c"NSPanel") else {
            log::warn!("NSPanel class not found; skipping popup panel frame hook");
            return;
        };
        let cls = cls as *const AnyClass as *mut AnyClass;
        let sel = sel!(constrainFrameRect:toScreen:);
        // SAFETY: `NSPanel` is a registered AppKit class and
        // `constrainFrameRect:toScreen:` is an existing `NSWindow` instance method
        // whose ABI matches `ConstrainFrameRectImp`. Installing on `NSPanel` avoids
        // affecting plain `NSWindow` subclasses and catches lazily-registered
        // `NshPopupPanel` instances on first open.
        unsafe {
            let orig_method = objc2::ffi::class_getInstanceMethod(cls, sel);
            if orig_method.is_null() {
                log::warn!(
                    "NSPanel constrainFrameRect:toScreen: not found; skipping popup panel frame hook"
                );
                return;
            }
            let orig_imp = objc2::ffi::method_getImplementation(orig_method);
            let types = objc2::ffi::method_getTypeEncoding(orig_method);
            let Some(orig_fn) = orig_imp else {
                return;
            };
            ORIG_CONSTRAIN_FRAME_RECT.store(orig_fn as *mut c_void, Ordering::Release);

            let new_imp: Imp =
                std::mem::transmute::<ConstrainFrameRectImp, Imp>(hooked_constrain_frame_rect);
            let added = objc2::ffi::class_addMethod(cls, sel, new_imp, types);
            if !added.as_bool()
                && let Some(prev) = objc2::ffi::method_setImplementation(orig_method, new_imp)
            {
                ORIG_CONSTRAIN_FRAME_RECT.store(prev as *mut c_void, Ordering::Release);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2::rc::Retained;
        use objc2::{MainThreadMarker, msg_send};
        use objc2_app_kit::{NSApplication, NSBackingStoreType, NSWindow, NSWindowStyleMask};
        use objc2_foundation::{NSPoint, NSSize};

        fn ensure_test_subclass(name: &CStr, superclass: &AnyClass) -> &'static AnyClass {
            if let Some(existing) = AnyClass::get(name) {
                return existing;
            }
            // SAFETY: Registering a test-only subclass with no extra ivars.
            unsafe {
                let raw = objc2::ffi::objc_allocateClassPair(
                    superclass as *const AnyClass,
                    name.as_ptr(),
                    0,
                );
                assert!(!raw.is_null(), "objc_allocateClassPair({name:?}) failed");
                objc2::ffi::objc_registerClassPair(raw);
            }
            AnyClass::get(name).expect("test subclass must be registered")
        }

        fn ensure_test_popup_panel_class() -> &'static AnyClass {
            let superclass = AnyClass::get(c"NSPanel").expect("NSPanel must exist");
            ensure_test_subclass(c"NshPopupPanel", superclass)
        }

        #[test]
        fn installs_nspanel_override_and_matches_popup_panel_hierarchy_only() {
            let nswindow_cls = AnyClass::get(c"NSWindow").expect("NSWindow must exist");
            let nspanel_cls = AnyClass::get(c"NSPanel").expect("NSPanel must exist");
            let popup_cls = ensure_test_popup_panel_class();
            let kvo_popup_cls = ensure_test_subclass(c"YuriTestKvoNshPopupPanel", popup_cls);
            let other_panel_cls = ensure_test_subclass(c"YuriTestOtherPanel", nspanel_cls);

            assert!(unsafe { is_nsh_popup_panel_class(popup_cls as *const AnyClass) });
            assert!(unsafe { is_nsh_popup_panel_class(kvo_popup_cls as *const AnyClass) });
            assert!(!unsafe { is_nsh_popup_panel_class(nspanel_cls as *const AnyClass) });
            assert!(!unsafe { is_nsh_popup_panel_class(other_panel_cls as *const AnyClass) });
            assert!(!unsafe { is_nsh_popup_panel_class(nswindow_cls as *const AnyClass) });
            assert!(!unsafe { is_nsh_popup_panel_class(ptr::null()) });

            install();
            install();

            let sel = sel!(constrainFrameRect:toScreen:);
            let panel_method =
                unsafe { objc2::ffi::class_getInstanceMethod(nspanel_cls as *const AnyClass as *mut AnyClass, sel) };
            assert!(!panel_method.is_null());
            let installed_imp = unsafe { objc2::ffi::method_getImplementation(panel_method) }
                .expect("installed IMP must exist");
            let expected_imp: Imp = unsafe {
                std::mem::transmute::<ConstrainFrameRectImp, Imp>(hooked_constrain_frame_rect)
            };
            assert!(std::ptr::fn_addr_eq(installed_imp, expected_imp));
            assert!(!ORIG_CONSTRAIN_FRAME_RECT.load(Ordering::Acquire).is_null());

            // Verify the hook returns `rect` unchanged for an `NshPopupPanel` instance
            // without touching AppKit's window server.
            let raw_popup: *mut AnyObject = unsafe { msg_send![popup_cls, alloc] };
            assert!(!raw_popup.is_null());
            let requested = NSRect::new(NSPoint::new(100.0, 950.0), NSSize::new(608.0, 480.0));
            let result = unsafe { hooked_constrain_frame_rect(raw_popup, sel, requested, ptr::null_mut()) };
            assert_eq!(result, requested);
            let _: () = unsafe { msg_send![raw_popup, release] };
        }

        fn alloc_borderless_panel(cls: &AnyClass) -> Retained<NSWindow> {
            let style = NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel;
            let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(100.0, 100.0));
            // SAFETY: `cls` is `NSPanel` or a direct subclass of `NSPanel`, initialized
            // on the main thread with AppKit's designated `NSWindow` initializer.
            let panel: Retained<NSWindow> = unsafe {
                let raw: *mut NSWindow = msg_send![cls, alloc];
                let init: *mut NSWindow = msg_send![
                    raw,
                    initWithContentRect: rect,
                    styleMask: style,
                    backing: NSBackingStoreType::Buffered,
                    defer: false
                ];
                let panel = Retained::from_raw(init).expect("initWithContentRect returned nil");
                panel.setReleasedWhenClosed(false);
                panel
            };
            panel
        }

        #[test]
        fn appkit_popup_panel_preserves_frame_extending_into_menu_bar_while_plain_panel_clamps() {
            let Some(mtm) = MainThreadMarker::new() else {
                // AppKit window allocation requires the process main thread (`--test-threads=1`).
                return;
            };
            let _app = NSApplication::sharedApplication(mtm);

            let Some(screen_cls) = AnyClass::get(c"NSScreen") else {
                return;
            };
            // SAFETY: Querying `+[NSScreen mainScreen]` on the main thread after `NSApplication` init.
            let screen: *mut AnyObject = unsafe { msg_send![screen_cls, mainScreen] };
            let (visible, menu_bar_height) = if screen.is_null() {
                (
                    NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1440.0, 900.0)),
                    0.0,
                )
            } else {
                let visible: NSRect = unsafe { msg_send![screen, visibleFrame] };
                let full: NSRect = unsafe { msg_send![screen, frame] };
                let bar = (full.origin.y + full.size.height)
                    - (visible.origin.y + visible.size.height);
                (visible, bar)
            };

            let popup_cls = ensure_test_popup_panel_class();
            let plain_cls = AnyClass::get(c"NSPanel").expect("NSPanel must exist");
            let popup_panel = alloc_borderless_panel(popup_cls);
            let plain_panel = alloc_borderless_panel(plain_cls);

            assert!(unsafe { is_nsh_popup_panel(Retained::as_ptr(&popup_panel) as *mut AnyObject) });
            assert!(!unsafe {
                is_nsh_popup_panel(Retained::as_ptr(&plain_panel) as *mut AnyObject)
            });

            // Replicate a dark-mode top-titlebar popover whose 96pt shadow margin
            // pushes the NSPanel 52pt above `visibleFrame.maxY`.
            let panel_height = 480.0;
            let overshoot_top = 52.0;
            let requested = NSRect::new(
                NSPoint::new(
                    visible.origin.x + 100.0,
                    visible.origin.y + visible.size.height - panel_height + overshoot_top,
                ),
                NSSize::new(608.0, panel_height),
            );

            // Before install, verify AppKit clamps `NshPopupPanel` down whenever a menu bar exists.
            if menu_bar_height > 0.0 {
                let before: NSRect = unsafe {
                    msg_send![&*popup_panel, constrainFrameRect: requested, toScreen: screen]
                };
                assert!(
                    (before.origin.y - (requested.origin.y - overshoot_top)).abs() < 1.0,
                    "expected pre-fix AppKit constrainFrameRect to drop popup by {overshoot_top}pt: requested={requested:?}, before={before:?}"
                );
            }

            // Install (idempotent) and verify `NshPopupPanel` keeps its exact requested frame
            // while unrelated `NSPanel` instances retain standard AppKit clamping.
            install();
            install();

            let after_popup: NSRect = unsafe {
                msg_send![&*popup_panel, constrainFrameRect: requested, toScreen: screen]
            };
            assert_eq!(after_popup, requested);

            popup_panel.setFrame_display(requested, false);
            assert_eq!(popup_panel.frame(), requested);

            if menu_bar_height > 0.0 {
                let after_plain: NSRect = unsafe {
                    msg_send![&*plain_panel, constrainFrameRect: requested, toScreen: screen]
                };
                assert!(
                    after_plain.origin.y < requested.origin.y,
                    "expected plain NSPanel to remain constrained by AppKit: requested={requested:?}, after_plain={after_plain:?}"
                );
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos::install;

#[cfg(not(target_os = "macos"))]
pub fn install() {}

#[cfg(all(test, yuri_scaled_overlay_anchors))]
mod overlay_anchor_zoom_tests {
    use nsh_core::geometry::{Points, Size, point, px};
    use nsh_core::overlay::{Align, OverlayAnchor, Placement};
    use nsh_core::{ApproxTextEngine, Core, Op, OverlayProp, Prop, ROOT_ID, Style, StylePatch, StyleValue, Tag};

    fn style_op(id: u32, pairs: &[(&str, StyleValue<'_>)]) -> Op {
        let mut style = Box::<Style>::default();
        let mut patch = StylePatch::default();
        for &(k, v) in pairs {
            patch.set(&mut style, k, v).unwrap();
        }
        Op::SetStyle { id, style, patch }
    }

    #[test]
    fn anchored_overlays_scale_trigger_bounds_under_scroll_zoom() {
        let mut c = Core::new(
            ApproxTextEngine,
            Size::new(Points(1280.0), Points(800.0)),
        );
        let n = StyleValue::Number;
        for (id, tag, parent, style) in [
            (2, Tag::Scroll, ROOT_ID, &[("width", n(1280.0)), ("height", n(800.0))][..]),
            (5, Tag::View, 2, &[("marginLeft", n(10.0)), ("width", n(240.0)), ("height", n(200.0))][..]),
            (
                3,
                Tag::View,
                5,
                &[
                    ("marginTop", n(40.0)),
                    ("marginLeft", n(10.0)),
                    ("width", n(200.0)),
                    ("height", n(50.0)),
                    ("paddingLeft", n(8.0)),
                    ("paddingRight", n(8.0)),
                ][..],
            ),
            (4, Tag::View, 3, &[("width", n(184.0)), ("height", n(30.0))][..]),
            (6, Tag::Overlay, 3, &[("width", n(280.0)), ("height", n(160.0))][..]),
            (7, Tag::Overlay, 3, &[("width", n(280.0)), ("height", n(160.0))][..]),
            (8, Tag::Overlay, 3, &[("width", n(280.0)), ("height", n(160.0))][..]),
        ] {
            c.apply(Op::Create { id, tag }).unwrap();
            c.apply(style_op(id, style)).unwrap();
            c.apply(Op::Insert {
                parent,
                child: id,
                before: None,
            })
            .unwrap();
        }
        for (id, anchor) in [
            (6, OverlayAnchor::Node(3)),
            (7, OverlayAnchor::Content(3)),
            (8, OverlayAnchor::Beside { node: 3, edges: 5 }),
        ] {
            c.apply(Op::SetProp {
                id,
                prop: Prop::Overlay(OverlayProp::Anchor(anchor)),
            })
            .unwrap();
            c.apply(Op::SetProp {
                id,
                prop: Prop::Overlay(OverlayProp::Placement(Placement::Right)),
            })
            .unwrap();
            c.apply(Op::SetProp {
                id,
                prop: Prop::Overlay(OverlayProp::Align(Align::Start)),
            })
            .unwrap();
            c.apply(Op::SetProp {
                id,
                prop: Prop::Overlay(OverlayProp::Offset(px(8.0))),
            })
            .unwrap();
        }
        let _ = c.commit();
        // Unzoomed baseline: trigger x=20..220 (edges x=10..250).
        assert_eq!(c.measure(6).unwrap().page, point(px(228.0), px(40.0)));
        assert_eq!(c.measure(7).unwrap().page, point(px(228.0), px(40.0)));
        assert_eq!(c.measure(8).unwrap().page, point(px(258.0), px(40.0)));

        // Zoom in 1.2x: trigger visual x=24..264, y=48 (edges x=12..300).
        c.set_zoom(2, 1.2);
        let _ = c.commit();
        assert_eq!(c.measure(6).unwrap().page, point(px(272.0), px(48.0)));
        assert_eq!(c.measure(7).unwrap().page, point(px(272.0), px(48.0)));
        assert_eq!(c.measure(8).unwrap().page, point(px(308.0), px(48.0)));

        // Zoom out 0.8x: trigger visual x=16..176, y=32 (edges x=8..200).
        c.set_zoom(2, 0.8);
        let _ = c.commit();
        assert_eq!(c.measure(6).unwrap().page, point(px(184.0), px(32.0)));
        assert_eq!(c.measure(7).unwrap().page, point(px(184.0), px(32.0)));
        assert_eq!(c.measure(8).unwrap().page, point(px(208.0), px(32.0)));
    }
}
