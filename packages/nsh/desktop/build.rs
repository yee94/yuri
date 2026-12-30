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

#[cfg(target_os = "windows")]
fn find_msvc_tool(tool_name: &str) -> PathBuf {
    if let Some(vc_dir) = env::var_os("VCToolsInstallDir") {
        let candidate = PathBuf::from(vc_dir).join("bin/Hostx64/x64").join(tool_name);
        if candidate.is_file() {
            return candidate;
        }
    }
    if let Some(pf86) = env::var_os("ProgramFiles(x86)") {
        let vswhere = PathBuf::from(pf86).join("Microsoft Visual Studio/Installer/vswhere.exe");
        if vswhere.is_file()
            && let Ok(output) = Command::new(vswhere)
                .args([
                    "-latest",
                    "-products",
                    "*",
                    "-requires",
                    "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
                    "-property",
                    "installationPath",
                ])
                .output()
            && output.status.success()
        {
            let install = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            if !install.is_empty() {
                let tools_root = PathBuf::from(install).join("VC/Tools/MSVC");
                if let Ok(entries) = std::fs::read_dir(tools_root)
                    && let Some(found) = entries
                        .flatten()
                        .map(|d| d.path().join("bin/Hostx64/x64").join(tool_name))
                        .filter(|p| p.is_file())
                        .max()
                {
                    return found;
                }
            }
        }
    }
    PathBuf::from(tool_name)
}

#[cfg(target_os = "windows")]
fn find_msvc_include_dirs(cxx: &std::path::Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push_if_dir = |p: PathBuf| {
        if p.is_dir() && !dirs.contains(&p) {
            dirs.push(p);
        }
    };
    if let Some(vc_dir) = env::var_os("VCToolsInstallDir") {
        push_if_dir(PathBuf::from(vc_dir).join("include"));
    }
    if let Some(vc_root) = cxx
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
    {
        push_if_dir(vc_root.join("include"));
    }
    if let Some(pf86) = env::var_os("ProgramFiles(x86)") {
        let kits_include = PathBuf::from(pf86).join("Windows Kits/10/Include");
        if let Ok(entries) = std::fs::read_dir(kits_include)
            && let Some(sdk_ver) = entries
                .flatten()
                .map(|d| d.path())
                .filter(|p| p.join("um/winsock2.h").is_file() && p.join("ucrt/stdio.h").is_file())
                .max()
        {
            for sub in ["ucrt", "um", "shared", "winrt", "cppwinrt"] {
                push_if_dir(sdk_ver.join(sub));
            }
        }
    }
    dirs
}

#[cfg(not(target_os = "windows"))]
fn find_msvc_tool(tool_name: &str) -> PathBuf {
    PathBuf::from(tool_name)
}

#[cfg(not(target_os = "windows"))]
fn find_msvc_include_dirs(_cxx: &std::path::Path) -> Vec<PathBuf> {
    Vec::new()
}

fn compile_windows_remote_desktop() {
    println!("cargo:rerun-if-changed=native/windows_remote_desktop.cpp");
    println!("cargo:rerun-if-env-changed=CXX");
    println!("cargo:rerun-if-env-changed=CC");
    println!("cargo:rerun-if-env-changed=LIB_EXE");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let source = manifest_dir.join("native/windows_remote_desktop.cpp");
    let object = out_dir.join("windows_remote_desktop.obj");
    let archive = out_dir.join("yuri_windows_remote_desktop.lib");

    let cxx = env::var_os("CXX")
        .or_else(|| env::var_os("CC"))
        .map(PathBuf::from)
        .unwrap_or_else(|| find_msvc_tool("cl.exe"));
    let lib_exe = env::var_os("LIB_EXE")
        .map(PathBuf::from)
        .unwrap_or_else(|| find_msvc_tool("lib.exe"));

    let cxx_name = cxx
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_gnu = cxx_name.contains("g++") || (cxx_name.contains("clang++") && !cxx_name.contains("clang-cl"));

    let status = if is_gnu {
        Command::new(&cxx)
            .args(["-std=c++17", "-O2", "-Wall", "-Wextra", "-Wno-unused-parameter", "-c"])
            .arg(&source)
            .arg("-o")
            .arg(&object)
            .status()
            .expect("Failed to execute C++ compiler for native/windows_remote_desktop.cpp")
    } else {
        let mut fo = std::ffi::OsString::from("/Fo");
        fo.push(&object);
        let mut cmd = Command::new(&cxx);
        cmd.args(["/nologo", "/std:c++17", "/O2", "/EHsc", "/MD", "/W3", "/DUNICODE", "/D_UNICODE", "/c"]);
        for inc in find_msvc_include_dirs(&cxx) {
            cmd.arg("/I").arg(inc);
        }
        cmd.arg(&fo)
            .arg(&source)
            .status()
            .expect("Failed to execute MSVC cl.exe for native/windows_remote_desktop.cpp")
    };
    assert!(
        status.success(),
        "C++ compiler failed compiling native/windows_remote_desktop.cpp"
    );

    let ar_status = if is_gnu {
        Command::new("ar")
            .arg("rcs")
            .arg(&archive)
            .arg(&object)
            .status()
            .expect("Failed to execute ar for yuri_windows_remote_desktop.lib")
    } else {
        let mut out_arg = std::ffi::OsString::from("/OUT:");
        out_arg.push(&archive);
        Command::new(&lib_exe)
            .arg("/nologo")
            .arg(&out_arg)
            .arg(&object)
            .status()
            .expect("Failed to execute lib.exe for yuri_windows_remote_desktop.lib")
    };
    assert!(
        ar_status.success(),
        "archiver failed creating yuri_windows_remote_desktop.lib"
    );

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=yuri_windows_remote_desktop");
    for lib in [
        "d3d11",
        "dxgi",
        "mfplat",
        "mf",
        "mfuuid",
        "strmiids",
        "user32",
        "gdi32",
        "ole32",
        "oleaut32",
        "uuid",
        "windowscodecs",
        "iphlpapi",
        "ws2_32",
    ] {
        println!("cargo:rustc-link-lib={lib}");
    }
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
    println!("cargo:rerun-if-changed=native/remote_desktop_caret.h");
    println!("cargo:rerun-if-changed=native/macos_remote_desktop.m");
    println!("cargo:rerun-if-changed=native/windows_remote_desktop.cpp");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "windows" {
        embed_windows_icon();
        compile_windows_remote_desktop();
        return;
    }
    if target_os != "macos" {
        return;
    }

    println!("cargo:rerun-if-changed=../../../assets/brand/yuri/yuri-b-mark-white.svg");
    println!("cargo:rerun-if-changed=native/remote_control.svg");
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
        .arg("-std=gnu23")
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
    // Static ObjC objects compiled with @available(...) reference ___isPlatformVersionAtLeast
    // from Clang's compiler-rt archive.
    if let Ok(output) = Command::new("clang").arg("--print-resource-dir").output()
        && output.status.success()
    {
        let rt_dir = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim()).join("lib/darwin");
        if rt_dir.join("libclang_rt.osx.a").is_file() {
            println!("cargo:rustc-link-search=native={}", rt_dir.display());
            println!("cargo:rustc-link-lib=static=clang_rt.osx");
        }
    }
    // Weak-link ScreenCaptureKit so binary stays loadable even if inspected on older macOS;
    // runtime checks @available(macOS 12.3, *).
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    for framework in [
        "AVFoundation",
        "AppKit",
        "ApplicationServices",
        "CoreGraphics",
        "CoreImage",
        "CoreMedia",
        "CoreVideo",
        "Foundation",
        "IOKit",
        "ImageIO",
        "QuartzCore",
        "VideoToolbox",
    ] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
