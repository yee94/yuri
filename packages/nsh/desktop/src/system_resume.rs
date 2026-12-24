//! System wake and network-path recovery observer for the native desktop host.
//!
//! On macOS, observes `NSWorkspaceDidWakeNotification` and `Network.framework`'s
//! `nw_path_monitor` to detect sleep/wake and network interface transitions (Wi-Fi/VPN/hotspot
//! switches or offline -> online recovery). Rapid bursts (e.g. wake followed by Wi-Fi association)
//! are coalesced before notifying the bridge to reset half-open sockets and reconnect remote hosts.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::runtime::Handle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NetworkPathState {
    pub satisfied: bool,
    pub interface_mask: u8,
}

/// Returns true when a network path transition represents a newly reachable or switched route
/// that invalidates existing remote TCP/WebSocket connections.
pub fn should_trigger_network_resume(
    prev: Option<NetworkPathState>,
    next: NetworkPathState,
) -> bool {
    let Some(prev) = prev else {
        // Initial snapshot on startup establishes baseline without triggering recovery.
        return false;
    };
    next.satisfied && (!prev.satisfied || prev.interface_mask != next.interface_mask)
}

#[derive(Clone)]
pub struct ResumeCoalescer {
    rt: Handle,
    delay: Duration,
    state: Arc<Mutex<CoalescerState>>,
    callback: Arc<dyn Fn(&'static str) + Send + Sync>,
}

struct CoalescerState {
    pending_reason: Option<&'static str>,
    generation: u64,
}

impl ResumeCoalescer {
    pub fn new(
        rt: Handle,
        delay: Duration,
        callback: Arc<dyn Fn(&'static str) + Send + Sync>,
    ) -> Self {
        Self {
            rt,
            delay,
            state: Arc::new(Mutex::new(CoalescerState {
                pending_reason: None,
                generation: 0,
            })),
            callback,
        }
    }

    pub fn notify(&self, reason: &'static str) {
        let generation = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.generation = guard.generation.wrapping_add(1);
            // Preserve "wake" if a wake notification and network-up event land in the same burst.
            if guard.pending_reason != Some("wake") || reason == "wake" {
                guard.pending_reason = Some(reason);
            }
            guard.generation
        };
        let state = Arc::clone(&self.state);
        let callback = Arc::clone(&self.callback);
        let delay = self.delay;
        self.rt.spawn(async move {
            tokio::time::sleep(delay).await;
            let fired_reason = {
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                if guard.generation != generation {
                    return;
                }
                guard.pending_reason.take()
            };
            if let Some(r) = fired_reason {
                callback(r);
            }
        });
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;
    use std::ptr::NonNull;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue, NSString};
    use tokio::runtime::Handle;

    use super::{NetworkPathState, ResumeCoalescer, should_trigger_network_resume};

    type NwPathMonitorRef = *mut c_void;
    type NwPathRef = *mut c_void;
    type DispatchQueueRef = *mut c_void;

    const NW_PATH_STATUS_SATISFIED: i32 = 1;
    const NW_INTERFACE_TYPE_WIFI: i32 = 1;
    const NW_INTERFACE_TYPE_CELLULAR: i32 = 2;
    const NW_INTERFACE_TYPE_WIRED: i32 = 3;
    const NW_INTERFACE_TYPE_OTHER: i32 = 0;

    #[link(name = "Network", kind = "framework")]
    unsafe extern "C" {
        fn nw_path_monitor_create() -> NwPathMonitorRef;
        fn nw_path_monitor_set_queue(monitor: NwPathMonitorRef, queue: DispatchQueueRef);
        fn nw_path_monitor_set_update_handler(monitor: NwPathMonitorRef, handler: *const c_void);
        fn nw_path_monitor_start(monitor: NwPathMonitorRef);
        fn nw_path_get_status(path: NwPathRef) -> i32;
        fn nw_path_uses_interface_type(path: NwPathRef, interface_type: i32) -> bool;
    }

    unsafe extern "C" {
        fn dispatch_queue_create(label: *const std::ffi::c_char, attr: *const c_void)
            -> DispatchQueueRef;
    }

    struct InstalledMonitors {
        _wake_token: usize,
        _nw_monitor: usize,
        _nw_queue: usize,
    }

    static INSTALLED: OnceLock<InstalledMonitors> = OnceLock::new();

    pub fn install(rt: Handle, on_resume: Arc<dyn Fn(&'static str) + Send + Sync>) {
        let coalescer = ResumeCoalescer::new(rt, Duration::from_millis(500), on_resume);

        let _ = INSTALLED.get_or_init(|| {
            let wake_token = install_wake_observer(coalescer.clone());
            let (nw_monitor, nw_queue) = install_network_path_monitor(coalescer);
            InstalledMonitors {
                _wake_token: wake_token,
                _nw_monitor: nw_monitor,
                _nw_queue: nw_queue,
            }
        });
    }

    fn install_wake_observer(coalescer: ResumeCoalescer) -> usize {
        unsafe {
            let Some(ws_cls) = AnyClass::get(c"NSWorkspace") else {
                return 0;
            };
            let ws: Option<Retained<AnyObject>> = msg_send![ws_cls, sharedWorkspace];
            let Some(ws) = ws else {
                return 0;
            };
            let center: Option<Retained<NSNotificationCenter>> =
                msg_send![&*ws, notificationCenter];
            let Some(center) = center else {
                return 0;
            };
            let name = NSString::from_str("NSWorkspaceDidWakeNotification");
            let block = RcBlock::new(move |_notif: NonNull<NSNotification>| {
                coalescer.notify("wake");
            });
            let queue = NSOperationQueue::mainQueue();
            let observer = center.addObserverForName_object_queue_usingBlock(
                Some(&name),
                None,
                Some(&queue),
                &block,
            );
            let raw = Retained::into_raw(observer) as usize;
            std::mem::forget(block);
            raw
        }
    }

    fn install_network_path_monitor(coalescer: ResumeCoalescer) -> (usize, usize) {
        unsafe {
            let monitor = nw_path_monitor_create();
            if monitor.is_null() {
                return (0, 0);
            }
            let label = c"com.yee94.yuri.network-monitor";
            let queue = dispatch_queue_create(label.as_ptr(), std::ptr::null());
            if queue.is_null() {
                return (0, 0);
            }
            let last_state: Arc<Mutex<Option<NetworkPathState>>> = Arc::new(Mutex::new(None));
            let handler = RcBlock::new(move |path: NwPathRef| {
                if path.is_null() {
                    return;
                }
                let satisfied = nw_path_get_status(path) == NW_PATH_STATUS_SATISFIED;
                let mut mask = 0u8;
                if nw_path_uses_interface_type(path, NW_INTERFACE_TYPE_WIFI) {
                    mask |= 1 << 0;
                }
                if nw_path_uses_interface_type(path, NW_INTERFACE_TYPE_WIRED) {
                    mask |= 1 << 1;
                }
                if nw_path_uses_interface_type(path, NW_INTERFACE_TYPE_CELLULAR) {
                    mask |= 1 << 2;
                }
                if nw_path_uses_interface_type(path, NW_INTERFACE_TYPE_OTHER) {
                    mask |= 1 << 3;
                }
                let next = NetworkPathState {
                    satisfied,
                    interface_mask: mask,
                };
                let should_fire = {
                    let mut guard = last_state.lock().unwrap_or_else(|e| e.into_inner());
                    let trigger = should_trigger_network_resume(*guard, next);
                    *guard = Some(next);
                    trigger
                };
                if should_fire {
                    coalescer.notify("network");
                }
            });
            nw_path_monitor_set_update_handler(monitor, (&*handler as *const _) as *const c_void);
            nw_path_monitor_set_queue(monitor, queue);
            nw_path_monitor_start(monitor);
            std::mem::forget(handler);
            (monitor as usize, queue as usize)
        }
    }
}

pub fn install(rt: Handle, on_resume: Arc<dyn Fn(&'static str) + Send + Sync>) {
    #[cfg(target_os = "macos")]
    {
        macos::install(rt, on_resume);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (rt, on_resume);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_transition_ignores_initial_and_triggers_on_recovery_or_interface_switch() {
        let wifi = NetworkPathState {
            satisfied: true,
            interface_mask: 0b0001,
        };
        let offline = NetworkPathState {
            satisfied: false,
            interface_mask: 0,
        };
        let wired = NetworkPathState {
            satisfied: true,
            interface_mask: 0b0010,
        };

        assert!(!should_trigger_network_resume(None, wifi));
        assert!(!should_trigger_network_resume(Some(wifi), wifi));
        assert!(!should_trigger_network_resume(Some(wifi), offline));
        assert!(should_trigger_network_resume(Some(offline), wifi));
        assert!(should_trigger_network_resume(Some(wifi), wired));
    }

    #[tokio::test]
    async fn coalescer_merges_wake_and_network_burst_preferring_wake() {
        let fired = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let sink = Arc::clone(&fired);
        let coalescer = ResumeCoalescer::new(
            Handle::current(),
            Duration::from_millis(60),
            Arc::new(move |reason| {
                sink.lock().unwrap().push(reason);
            }),
        );

        coalescer.notify("wake");
        tokio::time::sleep(Duration::from_millis(20)).await;
        coalescer.notify("network");
        tokio::time::sleep(Duration::from_millis(120)).await;

        assert_eq!(*fired.lock().unwrap(), vec!["wake"]);

        coalescer.notify("network");
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(*fired.lock().unwrap(), vec!["wake", "network"]);
    }
}
