use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=native/macos_remote_desktop.m");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let source = manifest_dir.join("native/macos_remote_desktop.m");
    let object = out_dir.join("macos_remote_desktop.o");
    let archive = out_dir.join("libyuri_macos_remote_desktop.a");

    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| "aarch64".to_owned());
    let clang_arch = match target_arch.as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => other,
    };

    let mut clang = Command::new("clang");
    clang
        .arg("-fobjc-arc")
        .arg("-O3")
        .arg("-Wall")
        .arg("-Wextra")
        .arg("-Wno-unused-parameter")
        .arg("-arch")
        .arg(clang_arch)
        .arg("-mmacosx-version-min=12.3")
        .arg("-c")
        .arg(&source)
        .arg("-o")
        .arg(&object);

    if let Ok(sdk) = env::var("SDKROOT")
        && !sdk.trim().is_empty()
    {
        clang.arg("-isysroot").arg(sdk);
    }

    let status = clang
        .status()
        .expect("Failed to execute clang for native/macos_remote_desktop.m");
    assert!(
        status.success(),
        "clang failed compiling native/macos_remote_desktop.m"
    );

    let ar_status = Command::new("ar")
        .arg("rcs")
        .arg(&archive)
        .arg(&object)
        .status()
        .expect("Failed to execute ar for libyuri_macos_remote_desktop.a");
    assert!(
        ar_status.success(),
        "ar failed creating libyuri_macos_remote_desktop.a"
    );

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=yuri_macos_remote_desktop");
    // Weak-link ScreenCaptureKit so binary stays loadable even if inspected on older macOS;
    // runtime checks @available(macOS 12.3, *).
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    for framework in [
        "AppKit",
        "ApplicationServices",
        "CoreGraphics",
        "CoreImage",
        "CoreMedia",
        "CoreVideo",
        "Foundation",
        "IOKit",
        "ImageIO",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
