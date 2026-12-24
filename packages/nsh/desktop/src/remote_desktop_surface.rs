//! Native hardware-accelerated remote desktop video surface (`yuri.remoteDesktop.surface`).
//!
//! Matches the cross-platform NSH component contract in `CONTRACT.md` §3.3:
//! - Props: `owner: string`, `active: boolean`
//! - Events: `size`, `firstFrame`, `error`
//! - Registry: `owner -> SurfaceSlot` so `remote_desktop_client` feeds Annex-B H.264
//!   and JPEG frames directly into the native surface with zero JS/Base64 roundtrip.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

pub const COMPONENT_NAME: &str = "yuri.remoteDesktop.surface";

const CODEC_H264: u8 = 0x01;
const CODEC_HEVC: u8 = 0x02;
const CODEC_JPEG: u8 = 0x03;

fn codec_name(codec: u8) -> &'static str {
    match codec {
        CODEC_H264 => "h264",
        CODEC_HEVC => "hevc",
        CODEC_JPEG => "jpeg",
        _ => "h264",
    }
}

#[cfg(target_os = "macos")]
mod platform_surface {
    use std::ffi::c_void;
    use std::ptr::NonNull;
    use std::rc::Rc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use nsh_platform_macos::{ComponentContext, Components, NativeComponent};
    use objc2::rc::Retained;
    use objc2_app_kit::NSView;
    use serde_json::{Value as JsonValue, json};

    use super::{COMPONENT_NAME, CODEC_H264, CODEC_JPEG, codec_name, registry};

    unsafe extern "C" {
        fn yuri_rd_surface_create() -> *mut c_void;
        fn yuri_rd_surface_push_h264(
            view_ptr: *mut c_void,
            annex_b: *const u8,
            len: usize,
            width: u32,
            height: u32,
            is_keyframe: u8,
        );
        fn yuri_rd_surface_push_jpeg(view_ptr: *mut c_void, bytes: *const u8, len: usize);
        fn yuri_rd_surface_flush(view_ptr: *mut c_void);
        fn yuri_rd_surface_set_active(view_ptr: *mut c_void, active: u8);
    }

    pub(super) struct SurfaceSlot {
        cx: ComponentContext,
        view_ptr: Mutex<Option<usize>>,
        active: AtomicBool,
        first_frame_sent: AtomicBool,
        last_size: Mutex<(u32, u32)>,
    }

    impl SurfaceSlot {
        fn push_video(
            &self,
            codec: u8,
            flags: u8,
            width: u32,
            height: u32,
            payload: &[u8],
        ) -> bool {
            if !self.active.load(Ordering::Acquire) || payload.is_empty() {
                return false;
            }
            let guard = self.view_ptr.lock().unwrap_or_else(|e| e.into_inner());
            let Some(raw) = *guard else {
                return false;
            };
            let ptr = raw as *mut c_void;
            match codec {
                CODEC_H264 => {
                    let is_keyframe = u8::from((flags & 0x01) != 0);
                    unsafe {
                        yuri_rd_surface_push_h264(
                            ptr,
                            payload.as_ptr(),
                            payload.len(),
                            width,
                            height,
                            is_keyframe,
                        );
                    }
                }
                CODEC_JPEG => unsafe {
                    yuri_rd_surface_push_jpeg(ptr, payload.as_ptr(), payload.len());
                },
                _ => {
                    drop(guard);
                    self.cx.emit("error", json!({ "code": "unsupported_codec" }));
                    return false;
                }
            }
            drop(guard);
            self.notify_frame_metrics(width, height, codec_name(codec));
            true
        }

        fn push_jpeg(&self, width: u32, height: u32, jpeg_bytes: &[u8]) -> bool {
            if !self.active.load(Ordering::Acquire) || jpeg_bytes.is_empty() {
                return false;
            }
            let guard = self.view_ptr.lock().unwrap_or_else(|e| e.into_inner());
            let Some(raw) = *guard else {
                return false;
            };
            unsafe {
                yuri_rd_surface_push_jpeg(raw as *mut c_void, jpeg_bytes.as_ptr(), jpeg_bytes.len());
            }
            drop(guard);
            self.notify_frame_metrics(width, height, "jpeg");
            true
        }

        fn flush(&self) {
            self.first_frame_sent.store(false, Ordering::Release);
            let guard = self.view_ptr.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(raw) = *guard {
                unsafe { yuri_rd_surface_flush(raw as *mut c_void) };
            }
        }

        fn set_active(&self, active: bool) {
            let prev = self.active.swap(active, Ordering::AcqRel);
            if prev == active {
                return;
            }
            if !active {
                self.first_frame_sent.store(false, Ordering::Release);
            }
            let guard = self.view_ptr.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(raw) = *guard {
                unsafe { yuri_rd_surface_set_active(raw as *mut c_void, u8::from(active)) };
            }
        }

        fn notify_frame_metrics(&self, width: u32, height: u32, codec: &'static str) {
            if width > 0 && height > 0 {
                let mut size_guard = self.last_size.lock().unwrap_or_else(|e| e.into_inner());
                if *size_guard != (width, height) {
                    *size_guard = (width, height);
                    drop(size_guard);
                    self.cx.emit("size", json!({ "width": width, "height": height }));
                }
            }
            if !self.first_frame_sent.swap(true, Ordering::AcqRel) {
                self.cx.emit(
                    "firstFrame",
                    json!({ "width": width, "height": height, "codec": codec }),
                );
            }
        }
    }

    pub(super) fn slot_push_video(
        slot: &SurfaceSlot,
        codec: u8,
        flags: u8,
        width: u32,
        height: u32,
        payload: &[u8],
    ) -> bool {
        slot.push_video(codec, flags, width, height, payload)
    }

    pub(super) fn slot_push_jpeg(
        slot: &SurfaceSlot,
        width: u32,
        height: u32,
        jpeg_bytes: &[u8],
    ) -> bool {
        slot.push_jpeg(width, height, jpeg_bytes)
    }

    pub(super) fn slot_flush(slot: &SurfaceSlot) {
        slot.flush();
    }

    struct RemoteDesktopSurfaceComponent {
        view: Retained<NSView>,
        owner: Option<String>,
        slot: Arc<SurfaceSlot>,
    }

    impl RemoteDesktopSurfaceComponent {
        fn new(cx: ComponentContext) -> Self {
            let raw = unsafe { yuri_rd_surface_create() };
            let ptr = NonNull::new(raw as *mut NSView)
                .expect("yuri_rd_surface_create must return a valid NSView");
            // SAFETY: yuri_rd_surface_create returns a +1 retained YuriRdSurfaceView (subclass of NSView).
            let view = unsafe { Retained::from_raw(ptr.as_ptr()) }
                .expect("valid retained NSView from yuri_rd_surface_create");
            let raw_addr = Retained::as_ptr(&view) as usize;
            let slot = Arc::new(SurfaceSlot {
                cx,
                view_ptr: Mutex::new(Some(raw_addr)),
                active: AtomicBool::new(true),
                first_frame_sent: AtomicBool::new(false),
                last_size: Mutex::new((0, 0)),
            });
            Self {
                view,
                owner: None,
                slot,
            }
        }

        fn detach_owner(&mut self) {
            if let Some(prev) = self.owner.take() {
                let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
                if map.get(&prev).is_some_and(|cur| Arc::ptr_eq(cur, &self.slot)) {
                    map.remove(&prev);
                }
            }
        }
    }

    impl Drop for RemoteDesktopSurfaceComponent {
        fn drop(&mut self) {
            self.detach_owner();
            // Clear the pointer under lock before `self.view` drops so background threads can never deref it.
            let mut guard = self.slot.view_ptr.lock().unwrap_or_else(|e| e.into_inner());
            *guard = None;
        }
    }

    impl NativeComponent for RemoteDesktopSurfaceComponent {
        fn view(&self) -> Retained<NSView> {
            self.view.clone()
        }

        fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
            match name {
                "owner" => {
                    let next = value
                        .and_then(JsonValue::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    if self.owner == next {
                        return;
                    }
                    self.detach_owner();
                    self.slot.flush();
                    if let Some(owner) = next {
                        registry()
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(owner.clone(), Arc::clone(&self.slot));
                        self.owner = Some(owner);
                    }
                }
                "active" => {
                    let active = value.and_then(JsonValue::as_bool).unwrap_or(true);
                    self.slot.set_active(active);
                }
                _ => {}
            }
        }

        fn command(&mut self, name: &str, _args: &JsonValue) {
            if name == "flush" {
                self.slot.flush();
            }
        }
    }

    pub fn register(components: &Components) {
        components.register(
            COMPONENT_NAME,
            Rc::new(|cx| Box::new(RemoteDesktopSurfaceComponent::new(cx))),
        );
    }
}

#[cfg(target_os = "windows")]
mod platform_surface {
    use std::ffi::c_void;
    use std::rc::Rc;
    use std::slice;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use nsh_platform_windows::windows::Win32::Graphics::Direct2D::Common::{
        D2D_RECT_F, D2D_SIZE_U, D2D1_ALPHA_MODE_IGNORE, D2D1_COLOR_F, D2D1_PIXEL_FORMAT,
    };
    use nsh_platform_windows::windows::Win32::Graphics::Direct2D::{
        D2D1_BITMAP_OPTIONS_NONE, D2D1_BITMAP_PROPERTIES1, D2D1_INTERPOLATION_MODE_LINEAR,
        ID2D1DeviceContext,
    };
    use nsh_platform_windows::windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
    use nsh_platform_windows::{ComponentContext, Components, NativeComponent};
    use serde_json::{Value as JsonValue, json};

    use super::{COMPONENT_NAME, CODEC_H264, CODEC_JPEG, codec_name, registry};

    unsafe extern "C" {
        fn yuri_rd_win_decoder_create() -> *mut c_void;
        fn yuri_rd_win_decoder_decode_h264(
            dec: *mut c_void,
            annex_b: *const u8,
            len: usize,
            out_w: *mut u32,
            out_h: *mut u32,
            out_bgra: *mut *mut u8,
            out_bgra_len: *mut usize,
        ) -> u8;
        fn yuri_rd_win_decoder_decode_jpeg(
            dec: *mut c_void,
            jpeg: *const u8,
            len: usize,
            out_w: *mut u32,
            out_h: *mut u32,
            out_bgra: *mut *mut u8,
            out_bgra_len: *mut usize,
        ) -> u8;
        fn yuri_rd_win_decoder_flush(dec: *mut c_void);
        fn yuri_rd_win_decoder_destroy(dec: *mut c_void);
        fn yuri_rd_free_bytes(ptr: *mut c_void);
    }

    struct DecodedFrame {
        width: u32,
        height: u32,
        bgra: Vec<u8>,
    }

    pub(super) struct SurfaceSlot {
        cx: ComponentContext,
        decoder: Mutex<Option<usize>>,
        frame: Mutex<Option<DecodedFrame>>,
        active: AtomicBool,
        first_frame_sent: AtomicBool,
        last_size: Mutex<(u32, u32)>,
    }

    impl SurfaceSlot {
        fn store_decoded(&self, w: u32, h: u32, bgra: Vec<u8>, codec: &'static str) {
            {
                let mut f = self.frame.lock().unwrap_or_else(|e| e.into_inner());
                *f = Some(DecodedFrame {
                    width: w,
                    height: h,
                    bgra,
                });
            }
            self.cx.redraw();
            if w > 0 && h > 0 {
                let mut sg = self.last_size.lock().unwrap_or_else(|e| e.into_inner());
                if *sg != (w, h) {
                    *sg = (w, h);
                    drop(sg);
                    self.cx.emit("size", json!({ "width": w, "height": h }));
                }
            }
            if !self.first_frame_sent.swap(true, Ordering::AcqRel) {
                self.cx
                    .emit("firstFrame", json!({ "width": w, "height": h, "codec": codec }));
            }
        }

        fn push_video(
            &self,
            codec: u8,
            _flags: u8,
            _width: u32,
            _height: u32,
            payload: &[u8],
        ) -> bool {
            if !self.active.load(Ordering::Acquire) || payload.is_empty() {
                return false;
            }
            let guard = self.decoder.lock().unwrap_or_else(|e| e.into_inner());
            let Some(raw) = *guard else {
                return false;
            };
            let mut w = 0u32;
            let mut h = 0u32;
            let mut out_ptr: *mut u8 = std::ptr::null_mut();
            let mut out_len = 0usize;
            let ok = match codec {
                CODEC_H264 => unsafe {
                    yuri_rd_win_decoder_decode_h264(
                        raw as *mut c_void,
                        payload.as_ptr(),
                        payload.len(),
                        &mut w,
                        &mut h,
                        &mut out_ptr,
                        &mut out_len,
                    ) != 0
                },
                CODEC_JPEG => unsafe {
                    yuri_rd_win_decoder_decode_jpeg(
                        raw as *mut c_void,
                        payload.as_ptr(),
                        payload.len(),
                        &mut w,
                        &mut h,
                        &mut out_ptr,
                        &mut out_len,
                    ) != 0
                },
                _ => false,
            };
            drop(guard);
            if ok && !out_ptr.is_null() && out_len > 0 {
                let bgra = unsafe {
                    let v = slice::from_raw_parts(out_ptr, out_len).to_vec();
                    yuri_rd_free_bytes(out_ptr as *mut c_void);
                    v
                };
                self.store_decoded(w, h, bgra, codec_name(codec));
                return true;
            }
            // Return true for valid H.264 packets still buffering SPS/PPS/IDR inside Media Foundation.
            codec == CODEC_H264
        }

        fn push_jpeg(&self, _width: u32, _height: u32, jpeg_bytes: &[u8]) -> bool {
            self.push_video(CODEC_JPEG, 0, 0, 0, jpeg_bytes)
        }

        fn flush(&self) {
            self.first_frame_sent.store(false, Ordering::Release);
            {
                let mut f = self.frame.lock().unwrap_or_else(|e| e.into_inner());
                *f = None;
            }
            let guard = self.decoder.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(raw) = *guard {
                unsafe { yuri_rd_win_decoder_flush(raw as *mut c_void) };
            }
            self.cx.redraw();
        }
    }

    pub(super) fn slot_push_video(
        slot: &SurfaceSlot,
        codec: u8,
        flags: u8,
        width: u32,
        height: u32,
        payload: &[u8],
    ) -> bool {
        slot.push_video(codec, flags, width, height, payload)
    }

    pub(super) fn slot_push_jpeg(
        slot: &SurfaceSlot,
        width: u32,
        height: u32,
        jpeg_bytes: &[u8],
    ) -> bool {
        slot.push_jpeg(width, height, jpeg_bytes)
    }

    pub(super) fn slot_flush(slot: &SurfaceSlot) {
        slot.flush();
    }

    struct RemoteDesktopSurfaceComponent {
        owner: Option<String>,
        slot: Arc<SurfaceSlot>,
    }

    impl RemoteDesktopSurfaceComponent {
        fn new(cx: ComponentContext) -> Self {
            let dec = unsafe { yuri_rd_win_decoder_create() };
            let dec_addr = if dec.is_null() { None } else { Some(dec as usize) };
            Self {
                owner: None,
                slot: Arc::new(SurfaceSlot {
                    cx,
                    decoder: Mutex::new(dec_addr),
                    frame: Mutex::new(None),
                    active: AtomicBool::new(true),
                    first_frame_sent: AtomicBool::new(false),
                    last_size: Mutex::new((0, 0)),
                }),
            }
        }

        fn detach_owner(&mut self) {
            if let Some(prev) = self.owner.take() {
                let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
                if map.get(&prev).is_some_and(|cur| Arc::ptr_eq(cur, &self.slot)) {
                    map.remove(&prev);
                }
            }
        }
    }

    impl Drop for RemoteDesktopSurfaceComponent {
        fn drop(&mut self) {
            self.detach_owner();
            let mut guard = self.slot.decoder.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(raw) = guard.take() {
                unsafe { yuri_rd_win_decoder_destroy(raw as *mut c_void) };
            }
        }
    }

    impl NativeComponent for RemoteDesktopSurfaceComponent {
        fn draw(&self, dc: &ID2D1DeviceContext, size: (f32, f32)) {
            let (vw, vh) = size;
            if vw <= 0.0 || vh <= 0.0 {
                return;
            }
            let black = D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 1.0,
            };
            unsafe {
                if let Ok(brush) = dc.CreateSolidColorBrush(&black, None) {
                    let full = D2D_RECT_F {
                        left: 0.0,
                        top: 0.0,
                        right: vw,
                        bottom: vh,
                    };
                    dc.FillRectangle(&full, &brush);
                }
            }

            let guard = self.slot.frame.lock().unwrap_or_else(|e| e.into_inner());
            let Some(frame) = guard.as_ref() else {
                return;
            };
            if frame.width == 0 || frame.height == 0 || frame.bgra.is_empty() {
                return;
            }

            let fw = frame.width as f32;
            let fh = frame.height as f32;
            let scale = (vw / fw).min(vh / fh);
            let draw_w = fw * scale;
            let draw_h = fh * scale;
            let left = (vw - draw_w) * 0.5;
            let top = (vh - draw_h) * 0.5;
            let dest = D2D_RECT_F {
                left,
                top,
                right: left + draw_w,
                bottom: top + draw_h,
            };

            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_IGNORE,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: D2D1_BITMAP_OPTIONS_NONE,
                colorContext: std::mem::ManuallyDrop::new(None),
            };

            unsafe {
                if let Ok(bitmap) = dc.CreateBitmap(
                    D2D_SIZE_U {
                        width: frame.width,
                        height: frame.height,
                    },
                    Some(frame.bgra.as_ptr() as *const c_void),
                    frame.width * 4,
                    &props,
                ) {
                    dc.DrawBitmap(
                        &bitmap,
                        Some(&dest),
                        1.0,
                        D2D1_INTERPOLATION_MODE_LINEAR,
                        None,
                        None,
                    );
                }
            }
        }

        fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
            match name {
                "owner" => {
                    let next = value
                        .and_then(JsonValue::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    if self.owner == next {
                        return;
                    }
                    self.detach_owner();
                    self.slot.flush();
                    if let Some(owner) = next {
                        registry()
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(owner.clone(), Arc::clone(&self.slot));
                        self.owner = Some(owner);
                    }
                }
                "active" => {
                    let active = value.and_then(JsonValue::as_bool).unwrap_or(true);
                    let prev = self.slot.active.swap(active, Ordering::AcqRel);
                    if prev && !active {
                        self.slot.flush();
                    }
                }
                _ => {}
            }
        }

        fn command(&mut self, name: &str, _args: &JsonValue) {
            if name == "flush" {
                self.slot.flush();
            }
        }
    }

    pub fn register(components: &Components) {
        components.register(
            COMPONENT_NAME,
            Rc::new(|cx| Box::new(RemoteDesktopSurfaceComponent::new(cx))),
        );
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform_surface {
    pub(super) struct SurfaceSlot;
    pub(super) fn slot_push_video(
        _slot: &SurfaceSlot,
        _codec: u8,
        _flags: u8,
        _width: u32,
        _height: u32,
        _payload: &[u8],
    ) -> bool {
        false
    }
    pub(super) fn slot_push_jpeg(
        _slot: &SurfaceSlot,
        _width: u32,
        _height: u32,
        _jpeg_bytes: &[u8],
    ) -> bool {
        false
    }
    pub(super) fn slot_flush(_slot: &SurfaceSlot) {}
}

fn registry() -> &'static Mutex<HashMap<String, Arc<platform_surface::SurfaceSlot>>> {
    static MAP: OnceLock<Mutex<HashMap<String, Arc<platform_surface::SurfaceSlot>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn has_surface(owner: &str) -> bool {
    registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(owner)
}

pub fn push_video_frame(
    owner: &str,
    codec: u8,
    flags: u8,
    width: u32,
    height: u32,
    payload: &[u8],
) -> bool {
    let slot = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(owner)
        .cloned();
    match slot {
        Some(s) => platform_surface::slot_push_video(&s, codec, flags, width, height, payload),
        None => false,
    }
}

pub fn push_jpeg_frame(owner: &str, width: u32, height: u32, jpeg_bytes: &[u8]) -> bool {
    let slot = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(owner)
        .cloned();
    match slot {
        Some(s) => platform_surface::slot_push_jpeg(&s, width, height, jpeg_bytes),
        None => false,
    }
}

pub fn flush_surface(owner: &str) {
    let slot = registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(owner)
        .cloned();
    if let Some(s) = slot {
        platform_surface::slot_flush(&s);
    }
}

#[cfg(target_os = "macos")]
pub fn register(components: &nsh_platform_macos::Components) {
    platform_surface::register(components);
}

#[cfg(target_os = "windows")]
pub fn register(components: &nsh_platform_windows::Components) {
    platform_surface::register(components);
}
