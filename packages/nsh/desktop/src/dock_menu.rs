//! macOS Dock right-click menu. NSH has no Dock menu API, so the host adds
//! `applicationDockMenu:` to the application delegate and reports clicks to JS.

use nsh_engine::HostChannel;

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::RefCell;

    use dispatch2::DispatchQueue;
    use nsh_engine::HostChannel;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{
        DefinedClass, MainThreadMarker, MainThreadOnly, define_class, ffi, msg_send, sel,
    };
    use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
    use objc2_foundation::{NSObject, NSString};
    use serde::Deserialize;
    use serde_json::json;

    #[derive(Deserialize)]
    struct Item {
        /// Absent for a separator.
        id: Option<String>,
        #[serde(default)]
        label: String,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements and the class has no Drop.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = HostChannel]
        struct DockMenuTarget;

        impl DockMenuTarget {
            #[unsafe(method(dockMenuItem:))]
            fn dock_menu_item(&self, sender: &NSMenuItem) {
                let id = sender
                    .representedObject()
                    .and_then(|value| value.downcast::<NSString>().ok());
                if let Some(id) = id {
                    let _ = self
                        .ivars()
                        .send("desktop.dockMenu", json!({ "id": id.to_string() }));
                }
            }
        }
    );

    thread_local! {
        // Menu items hold their target weakly, so both are kept alive together.
        static DOCK: RefCell<Option<(Retained<NSMenu>, Retained<DockMenuTarget>)>> =
            const { RefCell::new(None) };
    }

    extern "C-unwind" fn application_dock_menu(
        _this: &AnyObject,
        _cmd: Sel,
        _app: &AnyObject,
    ) -> *mut NSMenu {
        DOCK.with_borrow(|dock| {
            dock.as_ref().map_or(std::ptr::null_mut(), |(menu, _)| {
                Retained::autorelease_return(menu.clone())
            })
        })
    }

    fn set_menu(host: HostChannel, items: Vec<Item>) -> Result<(), &'static str> {
        let mtm = MainThreadMarker::new().ok_or("not_main_thread")?;
        let delegate = NSApplication::sharedApplication(mtm)
            .delegate()
            .ok_or("missing_app_delegate")?;
        let delegate: &AnyObject = delegate.as_ref();
        let class: *const AnyClass = delegate.class();

        let target = DockMenuTarget::alloc(mtm).set_ivars(host);
        // SAFETY: NSObject's `init` is valid for this subclass.
        let target: Retained<DockMenuTarget> = unsafe { msg_send![super(target), init] };
        let menu = NSMenu::new(mtm);
        for item in items {
            let Some(id) = item.id else {
                menu.addItem(&NSMenuItem::separatorItem(mtm));
                continue;
            };
            // SAFETY: `dockMenuItem:` is implemented by the target set below.
            let entry = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    NSMenuItem::alloc(mtm),
                    &NSString::from_str(&item.label),
                    Some(sel!(dockMenuItem:)),
                    &NSString::from_str(""),
                )
            };
            // SAFETY: the target outlives the menu (see `DOCK`), and the
            // represented object is the NSString the action reads back.
            unsafe {
                entry.setTarget(Some(&target));
                entry.setRepresentedObject(Some(&NSString::from_str(&id)));
            }
            menu.addItem(&entry);
        }
        DOCK.set(Some((menu, target)));

        // SAFETY: the signature matches `- (NSMenu *)applicationDockMenu:(NSApplication *)`.
        // Adding is a no-op once the delegate class already has the method.
        unsafe {
            let imp: Imp = std::mem::transmute::<
                extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> *mut NSMenu,
                Imp,
            >(application_dock_menu);
            ffi::class_addMethod(
                class.cast_mut(),
                sel!(applicationDockMenu:),
                imp,
                c"@@:@".as_ptr(),
            );
        }
        Ok(())
    }

    pub fn install(host: &HostChannel) {
        let events = host.clone();
        host.handle("desktop.dockMenu.set", move |call| {
            let Some(items) = call
                .data()
                .get("items")
                .and_then(|value| Vec::<Item>::deserialize(value).ok())
            else {
                call.reject("expected_dock_menu_items");
                return;
            };
            let events = events.clone();
            DispatchQueue::main().exec_async(move || match set_menu(events, items) {
                Ok(()) => call.resolve(json!(true)),
                Err(error) => call.reject(error),
            });
        });
    }
}

#[cfg(target_os = "macos")]
pub fn install(host: &HostChannel) {
    macos::install(host);
}

#[cfg(not(target_os = "macos"))]
pub fn install(_host: &HostChannel) {}
