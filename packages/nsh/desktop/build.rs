use std::env;
use std::path::PathBuf;
use std::process::Command;

fn embed_windows_icon() {
    println!("cargo:rerun-if-changed=../scripts/windows-app.rc");
    println!("cargo:rerun-if-changed=../scripts/windows-installer.ico");
    println!("cargo:rerun-if-env-changed=RC");
    // Cargo can locate MSVC even outside a Developer Command Prompt, where
    // the Windows SDK tools aren't necessarily on PATH.
    let rc = env::var_os("RC")
        .map(PathBuf::from)
        .or_else(|| {
            let kits = PathBuf::from(env::var_os("ProgramFiles(x86)")?).join("Windows Kits/10/bin");
            std::fs::read_dir(kits)
                .ok()?
                .flatten()
                .map(|dir| dir.path().join("x64/rc.exe"))
                .filter(|path| path.is_file())
                .max()
        })
        .unwrap_or_else(|| "rc.exe".into());
    let resource = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("windows-app.res");
    let status = Command::new(rc)
        .current_dir("../scripts")
        .arg("/fo")
        .arg(&resource)
        .arg("windows-app.rc")
        .status()
        .expect("Windows SDK rc.exe required to embed the Yuri icon (or set RC)");
    assert!(status.success(), "failed to compile the Yuri Windows icon");
    println!("cargo:rustc-link-arg={}", resource.display());
}

fn main() {
    println!("cargo::rustc-check-cfg=cfg(yuri_scaled_overlay_anchors)");
    println!("cargo:rerun-if-env-changed=YURI_SCALED_OVERLAY_ANCHORS");
    if env::var("YURI_SCALED_OVERLAY_ANCHORS").as_deref() == Ok("1") {
        println!("cargo::rustc-cfg=yuri_scaled_overlay_anchors");
    }
    println!("cargo::rustc-check-cfg=cfg(yuri_terminal_cell_press)");
    println!("cargo:rerun-if-env-changed=YURI_TERMINAL_CELL_PRESS");
    if env::var("YURI_TERMINAL_CELL_PRESS").as_deref() == Ok("1") {
        println!("cargo::rustc-cfg=yuri_terminal_cell_press");
    }
    println!("cargo:rerun-if-changed=native/macos_remote_desktop.m");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" {
        return embed_windows_icon();
    }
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
