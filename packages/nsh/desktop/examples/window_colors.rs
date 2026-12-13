#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    use nsh_platform_macos::{
        self as platform,
        objc2::{
            MainThreadMarker, MainThreadOnly, Message,
            rc::Retained,
            runtime::{AnyClass, NSObjectProtocol},
        },
        objc2_app_kit::{
            NSAccessibility, NSAppearanceCustomization, NSApplication, NSBackingStoreType, NSView,
            NSWindow, NSWindowStyleMask,
        },
        objc2_foundation::{NSDate, NSPoint, NSRect, NSRunLoop, NSSize},
    };
    fn find(v: &NSView, id: &str) -> Option<Retained<NSView>> {
        if v.accessibilityIdentifier()
            .is_some_and(|s| s.to_string() == id)
        {
            return Some(v.retain());
        }
        v.subviews().iter().find_map(|c| find(&c, id))
    }
    fn glass(v: &NSView, class: &AnyClass) -> Option<Retained<NSView>> {
        if v.isKindOfClass(class) {
            return Some(v.retain());
        }
        v.subviews().iter().find_map(|child| glass(&child, class))
    }
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let mtm = MainThreadMarker::new().unwrap();
    platform::set_ui_sets(vec![nsh_base::registry()]);
    let app = NSApplication::sharedApplication(mtm);
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            NSRect::new(NSPoint::new(80., 80.), NSSize::new(860., 640.)),
            NSWindowStyleMask::Borderless,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    let surface = platform::AppView::new(
        mtm,
        platform::AppOptions {
            size: (860, 640),
            background: true,
            limits: platform::Limits::standalone(),
            ..Default::default()
        },
    );
    let root = surface.view();
    window.setContentView(Some(&root));
    let bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/target/window-colors/bundle.nshc"
    ))
    .unwrap();
    // SAFETY: only load the local test bundle built from the repository fixture.
    let mut bundle = unsafe { platform::Bundle::bytecode(bytes) };
    let capabilities = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/target/window-colors/capabilities.json"
    ))
    .unwrap();
    bundle.policy.declared = Some(
        nsh_engine::Capabilities::from_json(&serde_json::from_str(&capabilities).unwrap()).unwrap(),
    );
    surface.load(platform::App::Js(bundle));
    window.orderBack(None);
    NSRunLoop::currentRunLoop().runUntilDate(&NSDate::dateWithTimeIntervalSinceNow(1.5));
    root.displayIfNeeded();
    let bounds = root.bounds();
    let rep = root.bitmapImageRepForCachingDisplayInRect(bounds).unwrap();
    root.cacheDisplayInRect_toBitmapImageRep(bounds, &rep);
    let scale = rep.pixelsWide() as f64 / bounds.size.width;
    let png = unsafe {
        rep.representationUsingType_properties(
            platform::objc2_app_kit::NSBitmapImageFileType::PNG,
            &platform::objc2_foundation::NSDictionary::new(),
        )
    }
    .unwrap();
    std::fs::write(
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/target/window-colors/result.png"
        ),
        png.to_vec(),
    )
    .unwrap();
    for name in ["light", "dark"] {
        let panel = find(&root, name).unwrap();
        assert_eq!(
            panel.effectiveAppearance().name().to_string(),
            if name == "light" {
                "NSAppearanceNameAqua"
            } else {
                "NSAppearanceNameDarkAqua"
            }
        );
        let popup = app
            .windows()
            .iter()
            .filter_map(|w| w.contentView())
            .find(|v| find(v, &format!("{name}-popup")).is_some())
            .expect("mounted popup");
        let label = find(&popup, &format!("{name}-popup")).unwrap();
        assert_eq!(
            label.effectiveAppearance().name(),
            panel.effectiveAppearance().name()
        );
        for suffix in ["sidebar", "composer"] {
            let card = find(&panel, &format!("{name}-{suffix}")).unwrap();
            assert_eq!(
                card.effectiveAppearance().name(),
                panel.effectiveAppearance().name()
            );
            if let Some(class) = AnyClass::get(c"NSGlassEffectView") {
                let child = glass(&card, class).expect("native glass effect");
                assert_eq!(
                    child.effectiveAppearance().name(),
                    panel.effectiveAppearance().name()
                );
            }
        }
        for suffix in ["message", "sample", "code", "diff"] {
            let v = find(&root, &format!("{name}-{suffix}")).unwrap();
            let r = v.convertRect_toView(v.bounds(), Some(&root));
            let top = if root.isFlipped() {
                r.origin.y
            } else {
                bounds.size.height - r.origin.y - r.size.height
            };
            let mut pixels = 0;
            let height = if suffix == "message" {
                32.0
            } else {
                r.size.height
            };
            // Count the caption alone, excluding the attachment chip and thumbnail.
            let left = if suffix == "message" {
                r.origin.x + r.size.width - 130.0
            } else {
                r.origin.x
            };
            for y in (top * scale) as isize..((top + height) * scale) as isize {
                for x in (left * scale) as isize..((r.origin.x + r.size.width) * scale) as isize {
                    if let Some(c) = rep.colorAtX_y(x, y) {
                        if c.alphaComponent() > 0.8
                            && (if name == "light" {
                                c.redComponent() < 0.4
                            } else {
                                c.redComponent() > 0.65
                            })
                        {
                            pixels += 1;
                        }
                    }
                }
            }
            let total = (r.origin.x + r.size.width - left) * height * scale * scale;
            assert!(
                pixels > 50 && (pixels as f64) < total * 0.4,
                "{name}-{suffix}: {pixels} foreground pixels of {total}"
            );
            println!("{name}-{suffix}: {pixels} foreground pixels");
        }
    }
    window.orderOut(None);
}
