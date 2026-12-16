//! Real macOS main-thread AppKit regression tests for `composer_inline_chips`.
//!
//! Rust's default `libtest` harness executes every `#[test]` on a spawned worker thread even
//! with `--test-threads=1`, which prevents real `NSTextView` / `NSLayoutManager` testing.
//! Running with `harness = false` executes `main()` directly on the process main thread.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/composer_inline_chip_icons.rs"]
mod composer_inline_chip_icons;

#[cfg(target_os = "macos")]
#[allow(dead_code, unused_imports)]
#[path = "../src/composer_inline_chips.rs"]
mod composer_inline_chips;

#[cfg(target_os = "macos")]
fn main() {
    let mtm = objc2::MainThreadMarker::new()
        .expect("harness = false must run on the process main thread");
    let _app = objc2_app_kit::NSApplication::sharedApplication(mtm);

    composer_inline_chips::macos::run_appkit_typing_stability_test(mtm);
    composer_inline_chips::macos::run_appkit_observer_reentrancy_test(mtm);
}
