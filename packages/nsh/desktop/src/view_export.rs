//! Native desktop view export (`exportPDF` & `exportLongImage`).
//!
//! Primary path on macOS captures the **live** `WKWebView` directly in its current
//! interactive state (expanding any embedded preview `<iframe>` in place without
//! reloading, scrolling tile-by-tile via `WKWebView.takeSnapshotWithConfiguration`,
//! and restoring styles & scroll position on completion or cancellation).
//!
//! Only legacy HTML requests without a matching live `WKWebView` (e.g. headless calls)
//! fall back to an isolated offscreen `WKWebView` (non-persistent data store, JS
//! disabled, strict CSP, navigation locked to `about:blank`) using the same
//! `takeSnapshotWithConfiguration` compositor path so CSS translucent gradients and
//! dark-mode styles render faithfully without macOS `createPDF` alpha corruption.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

pub const MAX_HTML_BYTES: usize = 100 * 1024 * 1024;
pub const MAX_WIDTH: usize = 4096;
pub const MAX_HEIGHT: usize = 32768;
pub const MAX_PIXELS: usize = 16 * 1024 * 1024;
pub const MAX_2X_PIXELS: usize = 8 * 1024 * 1024;
pub const MAX_PDF_PAGES: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportError {
    pub code: &'static str,
    pub message: String,
}

impl ExportError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "ok": false,
            "error": {
                "code": self.code,
                "message": self.message,
            }
        })
    }
}

#[derive(Debug, Clone)]
pub struct ExportRequest {
    pub task_id: String,
    pub surface_id: Option<String>,
    pub live: bool,
    pub html: String,
    pub width: usize,
    pub height: usize,
    pub filename: String,
    pub pdf: bool,
    pub letter: bool,
}

impl ExportRequest {
    pub fn parse(input: &Value, pdf: bool) -> Result<Self, ExportError> {
        let invalid = |msg: &str| ExportError::new("EXPORT_INVALID_INPUT", msg);

        let obj = input
            .as_object()
            .ok_or_else(|| invalid("Export input must be an object"))?;

        let task_id = obj
            .get("taskId")
            .and_then(Value::as_str)
            .filter(|id| is_safe_identifier(id))
            .ok_or_else(|| invalid("Invalid taskId"))?
            .to_owned();

        let surface_id = match obj.get("surfaceId") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if is_safe_identifier(s) => Some(s.to_owned()),
            _ => return Err(invalid("Invalid surfaceId")),
        };

        let raw_filename = obj
            .get("filename")
            .and_then(Value::as_str)
            .filter(|name| {
                !name.trim().is_empty()
                    && name.len() <= 240
                    && *name != "."
                    && *name != ".."
                    && !name.contains('/')
                    && !name.contains('\\')
                    && !name.chars().any(|c| c.is_control())
            })
            .ok_or_else(|| invalid("Invalid filename"))?;

        let snapshot = obj
            .get("snapshot")
            .and_then(Value::as_object)
            .ok_or_else(|| invalid("Missing snapshot"))?;

        let live = snapshot.get("live") == Some(&Value::Bool(true));
        let html = match (snapshot.get("live"), snapshot.get("html")) {
            (Some(Value::Bool(true)), None) if surface_id.is_some() => "",
            (None, Some(Value::String(html))) if !html.trim().is_empty() => html.as_str(),
            _ => return Err(invalid("Expected an attached preview or static HTML")),
        };

        let width = parse_dimension(snapshot.get("width"), MAX_WIDTH)?;
        let height = parse_dimension(snapshot.get("height"), MAX_HEIGHT)?;

        if html.len() > MAX_HTML_BYTES || width.saturating_mul(height) > MAX_PIXELS {
            return Err(ExportError::new(
                "EXPORT_TOO_LARGE",
                "Snapshot exceeds native export limits",
            ));
        }

        let letter = match obj.get("pageSize") {
            None | Some(Value::Null) => false,
            Some(Value::String(s)) if pdf && s == "a4" => false,
            Some(Value::String(s)) if pdf && s == "letter" => true,
            _ => return Err(invalid("pageSize must be a4 or letter for PDF")),
        };

        if pdf {
            let (page_w, page_h) = if letter {
                (612.0_f64, 792.0_f64)
            } else {
                (595.28_f64, 841.89_f64)
            };
            let scale = 0.75_f64.min((page_w - 48.0) / width as f64);
            let rows = ((page_h - 48.0) / scale).floor().max(1.0) as usize;
            let pages = height.div_ceil(rows);
            if pages > MAX_PDF_PAGES {
                return Err(ExportError::new(
                    "EXPORT_TOO_LARGE",
                    "PDF exceeds 128 pages",
                ));
            }
        }

        if contains_forbidden_html_tag(html) {
            return Err(ExportError::new(
                "EXPORT_FORBIDDEN",
                "Snapshot must contain static self-contained HTML",
            ));
        }

        let stem = strip_export_ext(raw_filename);
        let filename = format!("{stem}.{}", if pdf { "pdf" } else { "png" });

        Ok(Self {
            task_id,
            surface_id,
            live,
            html: html.to_owned(),
            width,
            height,
            filename,
            pdf,
            letter,
        })
    }

    pub fn image_scale(&self) -> usize {
        if self.width.saturating_mul(self.height) <= MAX_2X_PIXELS {
            2
        } else {
            1
        }
    }

    pub fn page_size(&self) -> (f64, f64) {
        if self.letter {
            (612.0, 792.0)
        } else {
            (595.28, 841.89)
        }
    }

    pub fn pdf_scale(&self) -> f64 {
        let (page_w, _) = self.page_size();
        0.75_f64.min((page_w - 48.0) / self.width as f64)
    }

    pub fn pdf_page_rows(&self) -> usize {
        let (_, page_h) = self.page_size();
        ((page_h - 48.0) / self.pdf_scale()).floor().max(1.0) as usize
    }

    pub fn wrapped_document(&self) -> String {
        format!(
            concat!(
                "<!doctype html><html><head><meta charset=\"utf-8\">",
                "<meta name=\"viewport\" content=\"width={w},initial-scale=1,maximum-scale=1,user-scalable=no\">",
                "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'\">",
                "<style>html,body{{margin:0!important;padding:0!important;width:{w}px!important;min-width:{w}px!important;height:{h}px!important;min-height:{h}px!important}}body{{overflow:hidden!important}}*{{animation:none!important;transition:none!important;caret-color:transparent!important}}</style>",
                "</head><body>{html}</body></html>"
            ),
            w = self.width,
            h = self.height,
            html = self.html,
        )
    }
}

fn is_safe_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn url_matches_surface_id(url: &str, surface_id: &str) -> bool {
    let Some((_, query_and_frag)) = url.split_once('?') else {
        return false;
    };
    let query = query_and_frag.split('#').next().unwrap_or("");
    query.split('&').any(|pair| {
        pair.split_once('=')
            .is_some_and(|(k, v)| k == "surface" && v == surface_id)
    })
}

fn parse_dimension(value: Option<&Value>, max: usize) -> Result<usize, ExportError> {
    let invalid = || {
        ExportError::new(
            "EXPORT_INVALID_INPUT",
            "Snapshot dimensions must be positive integers",
        )
    };
    let Some(v) = value else {
        return Err(invalid());
    };
    let n = if let Some(u) = v.as_u64() {
        u
    } else if let Some(f) = v.as_f64() {
        if !f.is_finite() || f <= 0.0 || f.fract() != 0.0 || f > u64::MAX as f64 {
            return Err(invalid());
        }
        f as u64
    } else {
        return Err(invalid());
    };
    if n == 0 {
        return Err(invalid());
    }
    if n > max as u64 {
        return Err(ExportError::new(
            "EXPORT_TOO_LARGE",
            "Snapshot dimensions exceed native limits",
        ));
    }
    Ok(n as usize)
}

fn strip_export_ext(filename: &str) -> &str {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".pdf") || lower.ends_with(".png") {
        &filename[..filename.len() - 4]
    } else {
        filename
    }
}

const FORBIDDEN_TAGS: &[&str] = &[
    "script", "iframe", "frame", "frameset", "object", "embed", "base", "link", "meta", "html",
    "head", "body", "video", "audio",
];

fn contains_forbidden_html_tag(html: &str) -> bool {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        if bytes[i] == b'<' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let start = i;
            while i < len && bytes[i].is_ascii_alphabetic() {
                i += 1;
            }
            if i > start {
                let tag = &html[start..i];
                let boundary = i == len
                    || (!bytes[i].is_ascii_alphanumeric() && bytes[i] != b'-' && bytes[i] != b'_');
                if boundary
                    && FORBIDDEN_TAGS
                        .iter()
                        .any(|forbidden| tag.eq_ignore_ascii_case(forbidden))
                {
                    return true;
                }
            }
        } else {
            i += 1;
        }
    }
    false
}

pub fn capabilities_json() -> Value {
    let supported = cfg!(target_os = "macos");
    json!({
        "version": 1,
        "exportPDF": supported,
        "exportLongImage": supported,
        "livePreview": supported,
        "limits": {
            "maxHTMLBytes": MAX_HTML_BYTES,
            "maxWidth": MAX_WIDTH,
            "maxHeight": MAX_HEIGHT,
            "maxPixels": MAX_PIXELS,
        }
    })
}

struct ActiveTask {
    task_id: String,
    cancelled: Arc<AtomicBool>,
}

pub struct ViewExportManager {
    active: Mutex<Option<ActiveTask>>,
}

impl Default for ViewExportManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ViewExportManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
        }
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(active) = guard.as_ref()
            && active.task_id == task_id
        {
            active.cancelled.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }

    fn acquire(
        self: &Arc<Self>,
        task_id: &str,
    ) -> Result<(Arc<AtomicBool>, ActiveSlotGuard), ExportError> {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return Err(ExportError::new(
                "EXPORT_BUSY",
                "Another export is already in progress",
            ));
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        *guard = Some(ActiveTask {
            task_id: task_id.to_owned(),
            cancelled: Arc::clone(&cancelled),
        });
        Ok((
            cancelled,
            ActiveSlotGuard {
                manager: Arc::clone(self),
                task_id: task_id.to_owned(),
            },
        ))
    }

    pub async fn run<F>(
        self: &Arc<Self>,
        input: Value,
        pdf: bool,
        emit_progress: F,
    ) -> Result<Value, ExportError>
    where
        F: Fn(Value) + Send + Sync + 'static,
    {
        let request = ExportRequest::parse(&input, pdf)?;
        let (cancelled, _slot_guard) = self.acquire(&request.task_id)?;
        let emit = Arc::new(emit_progress);
        let task_id = request.task_id.clone();

        let send_progress = {
            let emit = Arc::clone(&emit);
            let task_id = task_id.clone();
            move |stage: &str, completed: Option<usize>, total: Option<usize>| {
                let mut payload = json!({
                    "taskId": task_id,
                    "stage": stage,
                });
                if let (Some(c), Some(t)) = (completed, total)
                    && let Some(map) = payload.as_object_mut()
                {
                    map.insert("completed".to_owned(), json!(c));
                    map.insert("total".to_owned(), json!(t));
                }
                emit(payload);
            }
        };

        if cancelled.load(Ordering::SeqCst) {
            return Ok(json!({ "status": "cancelled" }));
        }

        send_progress("preparing", None, None);

        #[cfg(target_os = "macos")]
        let rendered = macos::render_bytes(
            request.clone(),
            Arc::clone(&cancelled),
            Arc::new(move |stage, completed, total| {
                send_progress(stage, completed, total);
            }),
        )
        .await;

        #[cfg(not(target_os = "macos"))]
        let rendered: Result<Option<Vec<u8>>, ExportError> = Err(ExportError::new(
            "EXPORT_UNSUPPORTED",
            "Native view export is not available on this platform",
        ));

        let Some(bytes) = rendered? else {
            return Ok(json!({ "status": "cancelled" }));
        };

        if cancelled.load(Ordering::SeqCst) {
            return Ok(json!({ "status": "cancelled" }));
        }

        emit(json!({
            "taskId": request.task_id,
            "stage": "saving",
        }));

        let filename = request.filename.clone();
        let cancel_save = Arc::clone(&cancelled);
        let saved = tokio::task::spawn_blocking(move || {
            crate::os::save_bytes_file_cancellable(&filename, &bytes, &cancel_save)
        })
        .await
        .map_err(|e| ExportError::new("EXPORT_SAVE_FAILED", format!("save_join: {e}")))?
        .map_err(|e| ExportError::new("EXPORT_SAVE_FAILED", e))?;

        if cancelled.load(Ordering::SeqCst) || saved.is_none() {
            return Ok(json!({ "status": "cancelled" }));
        }

        Ok(json!({ "status": "saved" }))
    }
}

struct ActiveSlotGuard {
    manager: Arc<ViewExportManager>,
    task_id: String,
}

impl Drop for ActiveSlotGuard {
    fn drop(&mut self) {
        let mut guard = self
            .manager
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|t| t.task_id == self.task_id) {
            *guard = None;
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::ptr;
    use std::rc::Rc;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::time::Duration;

    use block2::{DynBlock, RcBlock};
    use dispatch2::{DispatchQueue, DispatchTime};
    use objc2::encode::{Encoding, RefEncode};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{
        AnyThread, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class,
        msg_send,
    };
    use objc2_app_kit::{
        NSApplication, NSBackingStoreType, NSColor, NSView, NSWindow, NSWindowStyleMask,
    };
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_foundation::{
        NSNumber, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
    };
    use serde::Deserialize;
    use tokio::sync::oneshot;

    use super::{ExportError, ExportRequest, url_matches_surface_id};

    type ProgressCb = Arc<dyn Fn(&str, Option<usize>, Option<usize>) + Send + Sync>;
    type FinishTx = oneshot::Sender<Result<Option<Vec<u8>>, ExportError>>;

    static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(1);

    // Main-thread strong registry keeping active RenderJobs alive across async GCD timers
    // and WebKit callbacks until teardown() removes the job_id on completion, cancellation,
    // failure, or timeout.
    thread_local! {
        static MAIN_JOBS: RefCell<HashMap<u64, Rc<RefCell<RenderJob>>>> = RefCell::new(HashMap::new());
    }

    fn lookup_main_job(job_id: u64) -> Option<Rc<RefCell<RenderJob>>> {
        MAIN_JOBS.with(|map| map.borrow().get(&job_id).cloned())
    }

    fn describe_ns_error(error: *mut AnyObject) -> Option<String> {
        if error.is_null() {
            return None;
        }
        let desc: Option<Retained<NSString>> = unsafe { msg_send![error, localizedDescription] };
        desc.map(|s| s.to_string()).filter(|s| !s.is_empty())
    }

    #[repr(C)]
    struct CGImage {
        _private: [u8; 0],
    }

    unsafe impl RefEncode for CGImage {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGImage", &[]));
    }

    #[link(name = "WebKit", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFDataCreateMutable(allocator: *const c_void, capacity: isize) -> *mut c_void;
        fn CFDataGetLength(data: *const c_void) -> isize;
        fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGDataConsumerCreateWithCFData(data: *mut c_void) -> *mut c_void;
        fn CGDataConsumerRelease(consumer: *mut c_void);
        fn CGPDFContextCreate(
            consumer: *mut c_void,
            media_box: *const CGRect,
            auxiliary_info: *const c_void,
        ) -> *mut c_void;
        fn CGPDFContextBeginPage(context: *mut c_void, page_info: *const c_void);
        fn CGPDFContextEndPage(context: *mut c_void);
        fn CGPDFContextClose(context: *mut c_void);
        fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
        fn CGColorSpaceRelease(space: *mut c_void);
        fn CGBitmapContextCreate(
            data: *mut c_void,
            width: usize,
            height: usize,
            bits_per_component: usize,
            bytes_per_row: usize,
            space: *mut c_void,
            bitmap_info: u32,
        ) -> *mut c_void;
        fn CGBitmapContextCreateImage(context: *mut c_void) -> *mut c_void;
        fn CGImageCreateWithImageInRect(image: *mut c_void, rect: CGRect) -> *mut c_void;
        fn CGContextSetRGBFillColor(context: *mut c_void, r: f64, g: f64, b: f64, a: f64);
        fn CGContextFillRect(context: *mut c_void, rect: CGRect);
        fn CGContextDrawImage(context: *mut c_void, rect: CGRect, image: *mut c_void);
        fn CGContextRelease(context: *mut c_void);
        fn CGImageRelease(image: *mut c_void);
    }

    #[link(name = "ImageIO", kind = "framework")]
    unsafe extern "C" {
        fn CGImageDestinationCreateWithData(
            data: *mut c_void,
            uti: *const c_void,
            count: usize,
            options: *const c_void,
        ) -> *mut c_void;
        fn CGImageDestinationAddImage(
            dest: *mut c_void,
            image: *mut c_void,
            properties: *const c_void,
        );
        fn CGImageDestinationFinalize(dest: *mut c_void) -> bool;
    }

    const K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST: u32 = 1;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const WK_NAV_POLICY_CANCEL: isize = 0;
    const WK_NAV_POLICY_ALLOW: isize = 1;
    const OFFSCREEN_TILE_HEIGHT: usize = 1024;
    const RENDER_TIMEOUT_SECS: u64 = 120;

    const RESTORE_LIVE_JS: &str = concat!(
        "(() => {",
        "const st = window.__yuriLiveExportState;",
        "if (!st) return false;",
        "delete window.__yuriLiveExportState;",
        "for (let i = st.saved.length - 1; i >= 0; i--) {",
        "  const { el, prev } = st.saved[i];",
        "  for (const [k, v] of Object.entries(prev)) { el.style[k] = v; }",
        "}",
        "if (st.styleEl && st.styleEl.parentNode) st.styleEl.remove();",
        "if (st.content) { st.content.scrollTop = st.prevScrollTop; st.content.scrollLeft = st.prevScrollLeft; }",
        "return true;",
        "})()"
    );

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LiveLayoutInfo {
        x: usize,
        y: usize,
        view_w: usize,
        view_h: usize,
        full_w: usize,
        full_h: usize,
    }

    struct BitmapTarget {
        context: *mut c_void,
        width: usize,
        height: usize,
        scale: usize,
    }

    impl Drop for BitmapTarget {
        fn drop(&mut self) {
            if !self.context.is_null() {
                unsafe { CGContextRelease(self.context) };
                self.context = ptr::null_mut();
            }
        }
    }

    enum CaptureSource {
        /// Borrowed live `WKWebView` owned by the main app window; never close or remove it.
        Live {
            web_view: Retained<AnyObject>,
            backing_scale: f64,
            content_x: usize,
            content_y: usize,
            view_w: usize,
            view_h: usize,
            full_w: usize,
            full_h: usize,
            prepared: bool,
        },
        /// Isolated offscreen `WKWebView` fallback when no live surface is attached.
        Offscreen {
            window: Retained<NSWindow>,
            web_view: Retained<AnyObject>,
            delegate: Retained<YuriViewExportDelegate>,
            backing_scale: f64,
            viewport_h: usize,
        },
        None,
    }

    struct RenderJob {
        job_id: u64,
        request: ExportRequest,
        cancelled: Arc<AtomicBool>,
        progress: ProgressCb,
        finish_tx: Option<FinishTx>,
        source: CaptureSource,
        started_navigation: bool,
        rendering: bool,
        stopped: bool,
        x: usize,
        y: usize,
        bitmap_target: Option<BitmapTarget>,
    }

    impl RenderJob {
        fn is_cancelled(&self) -> bool {
            self.cancelled.load(Ordering::SeqCst)
        }

        fn teardown(&mut self) {
            let job_id = self.job_id;
            MAIN_JOBS.with(|map| {
                map.borrow_mut().remove(&job_id);
            });
            match std::mem::replace(&mut self.source, CaptureSource::None) {
                CaptureSource::Live {
                    web_view, prepared, ..
                } => {
                    if prepared {
                        let js = NSString::from_str(RESTORE_LIVE_JS);
                        let noop_handler: Option<
                            &DynBlock<dyn Fn(*mut AnyObject, *mut AnyObject)>,
                        > = None;
                        unsafe {
                            let _: () = msg_send![
                                &*web_view,
                                evaluateJavaScript: &*js,
                                completionHandler: noop_handler
                            ];
                        }
                    }
                }
                CaptureSource::Offscreen {
                    window,
                    web_view,
                    delegate,
                    ..
                } => {
                    delegate.ivars().job.borrow_mut().take();
                    unsafe {
                        let _: () =
                            msg_send![&*web_view, setNavigationDelegate: ptr::null::<AnyObject>()];
                        let _: () = msg_send![&*web_view, stopLoading];
                        let _: () = msg_send![&*web_view, removeFromSuperview];
                    }
                    window.close();
                }
                CaptureSource::None => {}
            }
            self.bitmap_target = None;
        }

        fn finish(&mut self, result: Result<Option<Vec<u8>>, ExportError>) {
            if self.stopped {
                return;
            }
            self.stopped = true;
            let tx = self.finish_tx.take();
            self.teardown();
            if let Some(tx) = tx {
                let _ = tx.send(result);
            }
        }

        fn fail(&mut self, message: impl Into<String>) {
            let msg = message.into();
            eprintln!("[view_export] export failed: {msg}");
            self.finish(Err(ExportError::new("EXPORT_RENDER_FAILED", msg)));
        }
    }

    impl Drop for RenderJob {
        fn drop(&mut self) {
            self.teardown();
        }
    }

    struct DelegateIvars {
        job: RefCell<Option<Rc<RefCell<RenderJob>>>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "YuriDesktopViewExportNavDelegate"]
        #[ivars = DelegateIvars]
        struct YuriViewExportDelegate;

        unsafe impl NSObjectProtocol for YuriViewExportDelegate {}

        impl YuriViewExportDelegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            fn decide_policy(
                &self,
                _web_view: &AnyObject,
                navigation_action: &AnyObject,
                decision_handler: &DynBlock<dyn Fn(isize)>,
            ) {
                let mut allow = false;
                if let Some(job_rc) = self.ivars().job.borrow().clone() {
                    let mut job = job_rc.borrow_mut();
                    if !job.stopped && !job.is_cancelled() && !job.started_navigation {
                        let target_frame: Option<Retained<AnyObject>> =
                            unsafe { msg_send![navigation_action, targetFrame] };
                        let is_main = target_frame
                            .as_deref()
                            .map(|f| unsafe { msg_send![f, isMainFrame] })
                            .unwrap_or(false);
                        let req: Option<Retained<AnyObject>> =
                            unsafe { msg_send![navigation_action, request] };
                        let url_obj: Option<Retained<AnyObject>> = req
                            .as_deref()
                            .and_then(|r| unsafe { msg_send![r, URL] });
                        let abs: Option<Retained<NSString>> = url_obj
                            .as_deref()
                            .and_then(|u| unsafe { msg_send![u, absoluteString] });
                        let is_blank = abs
                            .as_deref()
                            .map(|s| s.to_string() == "about:blank")
                            .unwrap_or(false);
                        if is_main && is_blank {
                            job.started_navigation = true;
                            allow = true;
                        }
                    }
                }
                decision_handler.call((if allow {
                    WK_NAV_POLICY_ALLOW
                } else {
                    WK_NAV_POLICY_CANCEL
                },));
            }

            #[unsafe(method(webView:didFinishNavigation:))]
            fn did_finish(&self, _web_view: &AnyObject, _navigation: Option<&AnyObject>) {
                let Some(job_rc) = self.ivars().job.borrow().clone() else {
                    return;
                };
                on_offscreen_navigation_finished(job_rc);
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            fn did_fail(
                &self,
                _web_view: &AnyObject,
                _navigation: Option<&AnyObject>,
                error: Option<&AnyObject>,
            ) {
                if let Some(job_rc) = self.ivars().job.borrow().clone() {
                    let detail = error
                        .and_then(|e| describe_ns_error(e as *const AnyObject as *mut AnyObject))
                        .unwrap_or_else(|| "unknown".to_owned());
                    job_rc
                        .borrow_mut()
                        .fail(format!("Snapshot navigation failed: {detail}"));
                }
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            fn did_fail_provisional(
                &self,
                _web_view: &AnyObject,
                _navigation: Option<&AnyObject>,
                error: Option<&AnyObject>,
            ) {
                if let Some(job_rc) = self.ivars().job.borrow().clone() {
                    let detail = error
                        .and_then(|e| describe_ns_error(e as *const AnyObject as *mut AnyObject))
                        .unwrap_or_else(|| "unknown".to_owned());
                    job_rc
                        .borrow_mut()
                        .fail(format!("Snapshot loading failed: {detail}"));
                }
            }

            #[unsafe(method(webViewWebContentProcessDidTerminate:))]
            fn process_terminated(&self, _web_view: &AnyObject) {
                if let Some(job_rc) = self.ivars().job.borrow().clone() {
                    job_rc.borrow_mut().fail("Snapshot renderer terminated");
                }
            }
        }
    );

    impl YuriViewExportDelegate {
        fn new(job: Rc<RefCell<RenderJob>>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(DelegateIvars {
                job: RefCell::new(Some(job)),
            });
            unsafe { msg_send![super(this), init] }
        }
    }

    pub async fn render_bytes(
        request: ExportRequest,
        cancelled: Arc<AtomicBool>,
        progress: ProgressCb,
    ) -> Result<Option<Vec<u8>>, ExportError> {
        let (tx, rx) = oneshot::channel();
        DispatchQueue::main().exec_async(move || {
            start_on_main_thread(request, cancelled, progress, tx);
        });
        rx.await.unwrap_or_else(|_| {
            Err(ExportError::new(
                "EXPORT_RENDER_FAILED",
                "Export renderer channel closed unexpectedly",
            ))
        })
    }

    fn find_live_webview_in_view(
        view: &NSView,
        wk_webview_cls: &AnyClass,
        surface_id: &str,
    ) -> Option<Retained<AnyObject>> {
        let view_obj: &AnyObject = unsafe { &*(view as *const NSView as *const AnyObject) };
        let is_wk: bool = unsafe { msg_send![view_obj, isKindOfClass: wk_webview_cls] };
        if is_wk {
            let is_hidden: bool = unsafe { msg_send![view, isHiddenOrHasHiddenAncestor] };
            let bounds = view.bounds();
            if !is_hidden && bounds.size.width > 1.0 && bounds.size.height > 1.0 {
                let url_obj: Option<Retained<AnyObject>> = unsafe { msg_send![view_obj, URL] };
                let abs: Option<Retained<NSString>> = url_obj
                    .as_deref()
                    .and_then(|u| unsafe { msg_send![u, absoluteString] });
                if abs
                    .as_deref()
                    .is_some_and(|s| url_matches_surface_id(&s.to_string(), surface_id))
                {
                    let retained: Option<Retained<AnyObject>> =
                        unsafe { Retained::retain(view_obj as *const AnyObject as *mut AnyObject) };
                    if retained.is_some() {
                        return retained;
                    }
                }
            }
        }

        let subviews = view.subviews();
        for subview in subviews {
            if let Some(found) = find_live_webview_in_view(&subview, wk_webview_cls, surface_id) {
                return Some(found);
            }
        }
        None
    }

    fn find_live_webview(
        mtm: MainThreadMarker,
        wk_webview_cls: &AnyClass,
        surface_id: &str,
    ) -> Option<(Retained<AnyObject>, f64)> {
        let app = NSApplication::sharedApplication(mtm);
        let windows = app.windows();
        for win in windows {
            let Some(content_view) = win.contentView() else {
                continue;
            };
            if let Some(wv) = find_live_webview_in_view(&content_view, wk_webview_cls, surface_id) {
                let backing = win.backingScaleFactor();
                let backing_scale = if backing.is_finite() && backing > 0.0 {
                    backing
                } else {
                    1.0
                };
                return Some((wv, backing_scale));
            }
        }
        None
    }

    fn alloc_bitmap_target(width: usize, height: usize, scale: usize) -> Option<BitmapTarget> {
        let img_w = width.checked_mul(scale)?;
        let img_h = height.checked_mul(scale)?;
        let space = unsafe { CGColorSpaceCreateDeviceRGB() };
        if space.is_null() {
            return None;
        }
        let ctx = unsafe {
            CGBitmapContextCreate(
                ptr::null_mut(),
                img_w,
                img_h,
                8,
                img_w * 4,
                space,
                K_CG_IMAGE_ALPHA_PREMULTIPLIED_LAST,
            )
        };
        unsafe { CGColorSpaceRelease(space) };
        if ctx.is_null() {
            return None;
        }
        unsafe {
            CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, 1.0);
            CGContextFillRect(
                ctx,
                CGRect::new(
                    CGPoint::new(0.0, 0.0),
                    CGSize::new(img_w as f64, img_h as f64),
                ),
            );
        }
        Some(BitmapTarget {
            context: ctx,
            width,
            height,
            scale,
        })
    }

    fn start_on_main_thread(
        request: ExportRequest,
        cancelled: Arc<AtomicBool>,
        progress: ProgressCb,
        tx: FinishTx,
    ) {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = tx.send(Err(ExportError::new(
                "EXPORT_RENDER_FAILED",
                "View export must run on the main thread",
            )));
            return;
        };

        if cancelled.load(Ordering::SeqCst) {
            let _ = tx.send(Ok(None));
            return;
        }

        let Some(wk_webview_cls) = AnyClass::get(c"WKWebView") else {
            let _ = tx.send(Err(ExportError::new(
                "EXPORT_UNSUPPORTED",
                "WKWebView is unavailable",
            )));
            return;
        };

        let job_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
        let job = Rc::new(RefCell::new(RenderJob {
            job_id,
            request: request.clone(),
            cancelled: Arc::clone(&cancelled),
            progress,
            finish_tx: Some(tx),
            source: CaptureSource::None,
            started_navigation: false,
            rendering: false,
            stopped: false,
            x: 0,
            y: 0,
            bitmap_target: None,
        }));
        MAIN_JOBS.with(|map| {
            map.borrow_mut().insert(job_id, Rc::clone(&job));
        });

        // Timeout guardrail (120s)
        {
            let deadline =
                DispatchTime::NOW.time(Duration::from_secs(RENDER_TIMEOUT_SECS).as_nanos() as i64);
            let _ = DispatchQueue::main().after(deadline, move || {
                if let Some(job_rc) = lookup_main_job(job_id) {
                    let mut j = job_rc.borrow_mut();
                    if !j.stopped {
                        j.fail("Snapshot rendering timed out");
                    }
                }
            });
        }

        // Primary path: capture the live WKWebView in its current interactive state without reloading.
        if let Some(surface_id) = request.surface_id.as_deref()
            && let Some((live_wv, backing_scale)) =
                find_live_webview(mtm, wk_webview_cls, surface_id)
        {
            start_live_capture(job, live_wv, backing_scale);
            return;
        }

        if request.live {
            job.borrow_mut().fail("Live preview detached");
            return;
        }
        // Fallback path: isolated offscreen WKWebView (still rendered via takeSnapshot, not createPDF).
        start_offscreen_capture(mtm, job, wk_webview_cls);
    }

    #[derive(Debug, Deserialize)]
    struct ScrollState {
        sl: usize,
        st: usize,
    }

    fn build_prepare_live_js(target_w: usize, target_h: usize) -> String {
        format!(
            concat!(
                "(() => {{",
                "const content = document.querySelector('#gui-plugin-root > .gui-content');",
                "if (!content || content.hidden) return '';",
                "const preRect = content.getBoundingClientRect();",
                "if (preRect.width < 2 || preRect.height < 2) return '';",
                "const oldStyle = document.getElementById('__yuri-live-export-style');",
                "if (oldStyle) oldStyle.remove();",
                "const styleEl = document.createElement('style');",
                "styleEl.id = '__yuri-live-export-style';",
                "styleEl.textContent = '.gui-content::-webkit-scrollbar{{display:none!important;width:0!important;height:0!important}}.gui-content{{scrollbar-width:none!important;scroll-behavior:auto!important}}';",
                "document.head.appendChild(styleEl);",
                "const saved = [];",
                "const saveAndSet = (el, props) => {{",
                "  const prev = {{}};",
                "  for (const [k, v] of Object.entries(props)) {{ prev[k] = el.style[k]; el.style[k] = v; }}",
                "  saved.push({{ el, prev }});",
                "}};",
                "const prevScrollTop = content.scrollTop;",
                "const prevScrollLeft = content.scrollLeft;",
                "const iframe = content.querySelector('iframe');",
                "const targetW = {w};",
                "const targetH = {h};",
                "if (iframe) {{",
                "  let cur = iframe;",
                "  while (cur && cur !== content) {{",
                "    if (cur === iframe) {{",
                "      saveAndSet(cur, {{ flex: 'none', height: targetH + 'px', minHeight: targetH + 'px', maxHeight: 'none', width: targetW + 'px', minWidth: targetW + 'px' }});",
                "    }} else {{",
                "      saveAndSet(cur, {{ flex: 'none', height: 'auto', minHeight: '0', maxHeight: 'none', overflow: 'visible' }});",
                "    }}",
                "    cur = cur.parentElement;",
                "  }}",
                "}}",
                "saveAndSet(content, {{ overflow: 'auto', scrollBehavior: 'auto' }});",
                "content.scrollTop = 0;",
                "content.scrollLeft = 0;",
                "window.__yuriLiveExportState = {{ saved, styleEl, content, prevScrollTop, prevScrollLeft }};",
                "const rect = content.getBoundingClientRect();",
                "const x = Math.max(0, Math.floor(rect.left));",
                "const y = Math.max(0, Math.floor(rect.top));",
                "const viewW = Math.max(1, Math.floor(Math.min(rect.width, Math.max(1, window.innerWidth - x))));",
                "const viewH = Math.max(1, Math.floor(Math.min(rect.height, Math.max(1, window.innerHeight - y))));",
                "return JSON.stringify({{ x, y, viewW, viewH, fullW: targetW, fullH: targetH }});",
                "}})()"
            ),
            w = target_w,
            h = target_h,
        )
    }

    fn start_live_capture(
        job_rc: Rc<RefCell<RenderJob>>,
        web_view: Retained<AnyObject>,
        backing_scale: f64,
    ) {
        let (job_id, target_w, target_h) = {
            let mut job = job_rc.borrow_mut();
            job.source = CaptureSource::Live {
                web_view: web_view.clone(),
                backing_scale,
                content_x: 0,
                content_y: 0,
                view_w: 1,
                view_h: 1,
                full_w: job.request.width,
                full_h: job.request.height,
                prepared: false,
            };
            (job.job_id, job.request.width, job.request.height)
        };

        let prep_js = if job_rc.borrow().request.live {
            NSString::from_str(&format!(
                "document.querySelector('[data-yuri-capture=target]') ? JSON.stringify({{x:0,y:0,viewW:innerWidth,viewH:innerHeight,fullW:{target_w},fullH:{target_h}}}) : ''"
            ))
        } else {
            NSString::from_str(&build_prepare_live_js(target_w, target_h))
        };
        let job_for_cb = Rc::clone(&job_rc);
        let completion = RcBlock::new(move |value: *mut AnyObject, error: *mut AnyObject| {
            enum PrepOutcome {
                Ready,
                FallbackOffscreen,
            }

            let outcome = {
                let mut job = job_for_cb.borrow_mut();
                if job.stopped {
                    return;
                }
                if job.is_cancelled() {
                    job.finish(Ok(None));
                    return;
                }
                if !error.is_null() || value.is_null() {
                    let detail = describe_ns_error(error)
                        .unwrap_or_else(|| "null evaluateJavaScript result".to_owned());
                    job.fail(format!(
                        "Could not prepare live preview for export: {detail}"
                    ));
                    return;
                }
                let is_str: bool = unsafe { msg_send![value, isKindOfClass: NSString::class()] };
                if !is_str {
                    job.fail("Unexpected layout payload from live preview");
                    return;
                }
                let json_str = unsafe { (&*(value as *const NSString)).to_string() };
                if json_str.is_empty() {
                    if job.request.live {
                        job.fail("Live preview detached");
                        return;
                    }
                    // Live preview content container is hidden (e.g. source mode) or missing;
                    // fall back cleanly to offscreen takeSnapshot rendering.
                    job.source = CaptureSource::None;
                    PrepOutcome::FallbackOffscreen
                } else {
                    let Ok(layout) = serde_json::from_str::<LiveLayoutInfo>(&json_str) else {
                        job.fail("Malformed layout metadata from live preview");
                        return;
                    };

                    if layout.full_w != target_w || layout.full_h != target_h {
                        job.fail("Live preview dimensions changed");
                        return;
                    }
                    // Clamp layout rect to WKWebView bounds to prevent out-of-bounds snapshot errors.
                    let bounds: NSRect = match &job.source {
                        CaptureSource::Live { web_view, .. } => {
                            let view: &NSView =
                                unsafe { &*(&**web_view as *const AnyObject as *const NSView) };
                            view.bounds()
                        }
                        _ => {
                            job.fail("Live capture source lost");
                            return;
                        }
                    };
                    let max_x = (bounds.size.width.floor() as usize).max(1);
                    let max_y = (bounds.size.height.floor() as usize).max(1);
                    let cx = layout.x.min(max_x.saturating_sub(1));
                    let cy = layout.y.min(max_y.saturating_sub(1));
                    let clamped_vw = layout.view_w.min(max_x.saturating_sub(cx)).max(1);
                    let clamped_vh = layout.view_h.min(max_y.saturating_sub(cy)).max(1);

                    let scale = job.request.image_scale();
                    let Some(target) = alloc_bitmap_target(layout.full_w, layout.full_h, scale)
                    else {
                        job.fail("Could not allocate image output");
                        return;
                    };
                    if let CaptureSource::Live {
                        content_x,
                        content_y,
                        view_w,
                        view_h,
                        full_w,
                        full_h,
                        prepared,
                        ..
                    } = &mut job.source
                    {
                        *content_x = cx;
                        *content_y = cy;
                        *view_w = clamped_vw;
                        *view_h = clamped_vh;
                        *full_w = layout.full_w.max(1);
                        *full_h = layout.full_h.max(1);
                        *prepared = true;
                    }
                    job.bitmap_target = Some(target);
                    job.rendering = true;
                    PrepOutcome::Ready
                }
            };

            match outcome {
                PrepOutcome::Ready => {
                    // Allow WebKit two compositor turns after expanding iframe height before first snapshot.
                    let deadline =
                        DispatchTime::NOW.time(Duration::from_millis(100).as_nanos() as i64);
                    let _ = DispatchQueue::main().after(deadline, move || {
                        if let Some(next_job) = lookup_main_job(job_id) {
                            capture_next_live_tile(next_job);
                        }
                    });
                }
                PrepOutcome::FallbackOffscreen => {
                    if let (Some(mtm), Some(wk_webview_cls)) =
                        (MainThreadMarker::new(), AnyClass::get(c"WKWebView"))
                    {
                        start_offscreen_capture(mtm, Rc::clone(&job_for_cb), wk_webview_cls);
                    } else {
                        job_for_cb
                            .borrow_mut()
                            .fail("Live preview hidden and offscreen fallback unavailable");
                    }
                }
            }
        });

        unsafe {
            let _: () = msg_send![
                &*web_view,
                evaluateJavaScript: &*prep_js,
                completionHandler: &*completion
            ];
        }
    }

    fn capture_next_live_tile(job_rc: Rc<RefCell<RenderJob>>) {
        let (
            job_id,
            web_view,
            scroll_x,
            scroll_y,
            cols,
            rows,
            content_x,
            content_y,
            view_w,
            view_h,
            backing_scale,
            scale,
            x,
            y,
            full_w,
            full_h,
        ) = {
            let mut job = job_rc.borrow_mut();
            if job.stopped {
                return;
            }
            if job.is_cancelled() {
                job.finish(Ok(None));
                return;
            }
            let CaptureSource::Live {
                web_view,
                backing_scale,
                content_x,
                content_y,
                view_w,
                view_h,
                full_w,
                full_h,
                ..
            } = &job.source
            else {
                job.fail("Live capture source lost");
                return;
            };
            if job.y >= *full_h {
                finalize_output(&mut job);
                return;
            }
            let cols = (*view_w).min(*full_w - job.x);
            let rows = (*view_h).min(*full_h - job.y);
            let scroll_x = job.x.min(full_w.saturating_sub(*view_w));
            let scroll_y = job.y.min(full_h.saturating_sub(*view_h));
            let scale = job.request.image_scale();
            (
                job.job_id,
                web_view.clone(),
                scroll_x,
                scroll_y,
                cols,
                rows,
                *content_x,
                *content_y,
                *view_w,
                *view_h,
                *backing_scale,
                scale,
                job.x,
                job.y,
                *full_w,
                *full_h,
            )
        };

        let scroller = if job_rc.borrow().request.live {
            "document.querySelector('[data-yuri-capture=target]') && document.scrollingElement"
        } else {
            "document.querySelector('#gui-plugin-root > .gui-content')"
        };
        let scroll_js = NSString::from_str(&format!(
            "(() => {{ const c = {scroller}; if (!c) return ''; c.scrollLeft = {scroll_x}; c.scrollTop = {scroll_y}; return JSON.stringify({{ sl: Math.round(c.scrollLeft), st: Math.round(c.scrollTop) }}); }})()"
        ));
        let cb = RcBlock::new(move |val: *mut AnyObject, _err: *mut AnyObject| {
            let (actual_sl, actual_st) = if !val.is_null() {
                let is_str: bool = unsafe { msg_send![val, isKindOfClass: NSString::class()] };
                if is_str {
                    let s = unsafe { (&*(val as *const NSString)).to_string() };
                    serde_json::from_str::<ScrollState>(&s)
                        .map(|st| (st.sl, st.st))
                        .unwrap_or((usize::MAX, usize::MAX))
                } else {
                    (usize::MAX, usize::MAX)
                }
            } else {
                (usize::MAX, usize::MAX)
            };
            if actual_sl.abs_diff(scroll_x) > 1 || actual_st.abs_diff(scroll_y) > 1 {
                if let Some(job) = lookup_main_job(job_id) {
                    job.borrow_mut()
                        .fail("Live preview could not scroll to the requested tile");
                }
                return;
            }
            let max_off_x = view_w.saturating_sub(cols);
            let max_off_y = view_h.saturating_sub(rows);
            let offset_x = x.saturating_sub(actual_sl).min(max_off_x);
            let offset_y = y.saturating_sub(actual_st).min(max_off_y);

            let deadline = DispatchTime::NOW.time(Duration::from_millis(55).as_nanos() as i64);
            let _ = DispatchQueue::main().after(deadline, move || {
                let Some(job_rc) = lookup_main_job(job_id) else {
                    return;
                };
                let wv = {
                    let mut job = job_rc.borrow_mut();
                    if job.stopped {
                        return;
                    }
                    if job.is_cancelled() {
                        job.finish(Ok(None));
                        return;
                    }
                    match &job.source {
                        CaptureSource::Live { web_view, .. } => web_view.clone(),
                        _ => {
                            job.fail("Live capture source lost");
                            return;
                        }
                    }
                };
                let Some(snap_cfg_cls) = AnyClass::get(c"WKSnapshotConfiguration") else {
                    job_rc
                        .borrow_mut()
                        .fail("WKSnapshotConfiguration is unavailable");
                    return;
                };
                let cfg: Retained<AnyObject> = unsafe { msg_send![snap_cfg_cls, new] };
                let rect = CGRect::new(
                    CGPoint::new((content_x + offset_x) as f64, (content_y + offset_y) as f64),
                    CGSize::new(cols as f64, rows as f64),
                );
                let snap_w = NSNumber::new_f64(((cols * scale) as f64) / backing_scale);
                unsafe {
                    let _: () = msg_send![&*cfg, setRect: rect];
                    let _: () = msg_send![&*cfg, setSnapshotWidth: &*snap_w];
                    let _: () = msg_send![&*cfg, setAfterScreenUpdates: true];
                }

                let job_for_snap = Rc::clone(&job_rc);
                let snap_cb =
                    RcBlock::new(move |ns_image: *mut AnyObject, error: *mut AnyObject| {
                        {
                            let mut job = job_for_snap.borrow_mut();
                            if job.stopped {
                                return;
                            }
                            if job.is_cancelled() {
                                job.finish(Ok(None));
                                return;
                            }
                            if !error.is_null() || ns_image.is_null() {
                                let detail = describe_ns_error(error)
                                    .unwrap_or_else(|| "null snapshot image".to_owned());
                                job.fail(format!(
                                    "Could not capture live preview snapshot tile: {detail}"
                                ));
                                return;
                            }
                            let cg_image: *mut CGImage = unsafe {
                                msg_send![
                                    ns_image,
                                    CGImageForProposedRect: ptr::null_mut::<NSRect>(),
                                    context: ptr::null::<AnyObject>(),
                                    hints: ptr::null::<AnyObject>()
                                ]
                            };
                            if cg_image.is_null() {
                                job.fail("Could not extract CGImage from live snapshot");
                                return;
                            }
                            let Some(target) = job.bitmap_target.as_ref() else {
                                job.fail("Missing bitmap target");
                                return;
                            };
                            let dest_rect = CGRect::new(
                                CGPoint::new(
                                    (x * scale) as f64,
                                    ((full_h - y - rows) * scale) as f64,
                                ),
                                CGSize::new((cols * scale) as f64, (rows * scale) as f64),
                            );
                            unsafe {
                                CGContextDrawImage(
                                    target.context,
                                    dest_rect,
                                    cg_image.cast::<c_void>(),
                                );
                            }

                            let next_x = x + cols;
                            if next_x < full_w {
                                job.x = next_x;
                            } else {
                                job.x = 0;
                                job.y = y + rows;
                                (job.progress)("rendering", Some(job.y), Some(full_h));
                            }
                        }
                        DispatchQueue::main().exec_async(move || {
                            if let Some(next_job) = lookup_main_job(job_id) {
                                capture_next_live_tile(next_job);
                            }
                        });
                    });

                unsafe {
                    let _: () = msg_send![
                        &*wv,
                        takeSnapshotWithConfiguration: &*cfg,
                        completionHandler: &*snap_cb
                    ];
                }
            });
        });

        unsafe {
            let _: () = msg_send![
                &*web_view,
                evaluateJavaScript: &*scroll_js,
                completionHandler: &*cb
            ];
        }
    }

    fn start_offscreen_capture(
        mtm: MainThreadMarker,
        job_rc: Rc<RefCell<RenderJob>>,
        wk_webview_cls: &AnyClass,
    ) {
        let Some(wk_config_cls) = AnyClass::get(c"WKWebViewConfiguration") else {
            job_rc
                .borrow_mut()
                .fail("WKWebViewConfiguration is unavailable");
            return;
        };
        let Some(wk_store_cls) = AnyClass::get(c"WKWebsiteDataStore") else {
            job_rc
                .borrow_mut()
                .fail("WKWebsiteDataStore is unavailable");
            return;
        };

        let request = job_rc.borrow().request.clone();
        let viewport_h = request.height.min(OFFSCREEN_TILE_HEIGHT);
        let win_rect = NSRect::new(
            NSPoint::new(-32000.0, -32000.0),
            NSSize::new(request.width as f64, viewport_h as f64),
        );

        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                NSWindow::alloc(mtm),
                win_rect,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        unsafe { window.setReleasedWhenClosed(false) };
        window.setMaxSize(NSSize::new(16384.0, 32768.0));
        window.setOpaque(true);
        window.setIgnoresMouseEvents(true);
        window.setBackgroundColor(Some(&NSColor::whiteColor()));
        window.orderBack(None);
        let backing = window.backingScaleFactor();
        let backing_scale = if backing.is_finite() && backing > 0.0 {
            backing
        } else {
            1.0
        };

        let config: Retained<AnyObject> = unsafe { msg_send![wk_config_cls, new] };
        let non_persistent: Retained<AnyObject> =
            unsafe { msg_send![wk_store_cls, nonPersistentDataStore] };
        unsafe {
            let _: () = msg_send![&*config, setWebsiteDataStore: &*non_persistent];
            let page_prefs: Option<Retained<AnyObject>> =
                msg_send![&*config, defaultWebpagePreferences];
            if let Some(p) = page_prefs {
                let _: () = msg_send![&*p, setAllowsContentJavaScript: false];
            }
            let prefs: Option<Retained<AnyObject>> = msg_send![&*config, preferences];
            if let Some(p) = prefs {
                let _: () = msg_send![&*p, setJavaScriptCanOpenWindowsAutomatically: false];
            }
        }

        // Full-height WKWebView positioned so CSS y=0 sits at top of the offscreen window viewport.
        let wv_frame = NSRect::new(
            NSPoint::new(0.0, (viewport_h as f64) - (request.height as f64)),
            NSSize::new(request.width as f64, request.height as f64),
        );
        let web_view: Retained<AnyObject> = unsafe {
            let alloc: *mut AnyObject = msg_send![wk_webview_cls, alloc];
            let raw: *mut AnyObject =
                msg_send![alloc, initWithFrame: wv_frame, configuration: &*config];
            match Retained::from_raw(raw) {
                Some(wv) => wv,
                None => {
                    job_rc.borrow_mut().fail("Failed to initialize WKWebView");
                    return;
                }
            }
        };

        let delegate = YuriViewExportDelegate::new(Rc::clone(&job_rc));
        unsafe {
            let delegate_obj: &AnyObject = &delegate;
            let _: () = msg_send![&*web_view, setNavigationDelegate: delegate_obj];
        }

        if let Some(content_view) = window.contentView() {
            let subview_ptr: *const AnyObject = &*web_view;
            // SAFETY: WKWebView inherits from NSView on macOS.
            let subview: &NSView = unsafe { &*(subview_ptr as *const NSView) };
            content_view.addSubview(subview);
        } else {
            job_rc
                .borrow_mut()
                .fail("Offscreen window has no contentView");
            return;
        }

        let html_ns = NSString::from_str(&request.wrapped_document());
        {
            let mut j = job_rc.borrow_mut();
            j.source = CaptureSource::Offscreen {
                window,
                web_view: web_view.clone(),
                delegate,
                backing_scale,
                viewport_h,
            };
        }

        unsafe {
            let _: *mut AnyObject = msg_send![
                &*web_view,
                loadHTMLString: &*html_ns,
                baseURL: ptr::null::<AnyObject>()
            ];
        }
    }

    fn on_offscreen_navigation_finished(job_rc: Rc<RefCell<RenderJob>>) {
        let job_id = {
            let mut job = job_rc.borrow_mut();
            if job.stopped {
                return;
            }
            if job.is_cancelled() {
                job.finish(Ok(None));
                return;
            }
            if job.rendering {
                return;
            }
            job.rendering = true;
            let scale = job.request.image_scale();
            let Some(target) = alloc_bitmap_target(job.request.width, job.request.height, scale)
            else {
                job.fail("Could not allocate image output");
                return;
            };
            job.bitmap_target = Some(target);
            job.job_id
        };

        let deadline = DispatchTime::NOW.time(Duration::from_millis(80).as_nanos() as i64);
        let _ = DispatchQueue::main().after(deadline, move || {
            if let Some(next_job) = lookup_main_job(job_id) {
                capture_next_offscreen_tile(next_job);
            }
        });
    }

    fn capture_next_offscreen_tile(job_rc: Rc<RefCell<RenderJob>>) {
        let (job_id, web_view, width, height, viewport_h, y, rows, backing_scale, scale) = {
            let mut job = job_rc.borrow_mut();
            if job.stopped {
                return;
            }
            if job.is_cancelled() {
                job.finish(Ok(None));
                return;
            }
            if job.y >= job.request.height {
                finalize_output(&mut job);
                return;
            }
            let CaptureSource::Offscreen {
                web_view,
                backing_scale,
                viewport_h,
                ..
            } = &job.source
            else {
                job.fail("Offscreen WebView detached during render");
                return;
            };
            let rows = (*viewport_h).min(job.request.height - job.y);
            let scale = job.request.image_scale();
            (
                job.job_id,
                web_view.clone(),
                job.request.width,
                job.request.height,
                *viewport_h,
                job.y,
                rows,
                *backing_scale,
                scale,
            )
        };

        // Position WKWebView inside the non-flipped NSWindow contentView so CSS [y, y+rows]
        // sits inside the live viewport [0, viewport_h].
        let shifted_frame = NSRect::new(
            NSPoint::new(0.0, (viewport_h as f64) - (height as f64) + (y as f64)),
            NSSize::new(width as f64, height as f64),
        );
        unsafe {
            let _: () = msg_send![&*web_view, setFrame: shifted_frame];
        }

        let deadline = DispatchTime::NOW.time(Duration::from_millis(50).as_nanos() as i64);
        let _ = DispatchQueue::main().after(deadline, move || {
            let Some(job_rc) = lookup_main_job(job_id) else {
                return;
            };
            let wv = {
                let mut job = job_rc.borrow_mut();
                if job.stopped {
                    return;
                }
                if job.is_cancelled() {
                    job.finish(Ok(None));
                    return;
                }
                match &job.source {
                    CaptureSource::Offscreen { web_view, .. } => web_view.clone(),
                    _ => {
                        job.fail("Offscreen WebView detached during render");
                        return;
                    }
                }
            };

            let Some(snap_cfg_cls) = AnyClass::get(c"WKSnapshotConfiguration") else {
                job_rc
                    .borrow_mut()
                    .fail("WKSnapshotConfiguration is unavailable");
                return;
            };
            let cfg: Retained<AnyObject> = unsafe { msg_send![snap_cfg_cls, new] };
            let rect = CGRect::new(
                CGPoint::new(0.0, y as f64),
                CGSize::new(width as f64, rows as f64),
            );
            let snap_w = NSNumber::new_f64(((width * scale) as f64) / backing_scale);
            unsafe {
                let _: () = msg_send![&*cfg, setRect: rect];
                let _: () = msg_send![&*cfg, setSnapshotWidth: &*snap_w];
                let _: () = msg_send![&*cfg, setAfterScreenUpdates: true];
            }

            let job_for_cb = Rc::clone(&job_rc);
            let completion =
                RcBlock::new(move |ns_image: *mut AnyObject, error: *mut AnyObject| {
                    {
                        let mut job = job_for_cb.borrow_mut();
                        if job.stopped {
                            return;
                        }
                        if job.is_cancelled() {
                            job.finish(Ok(None));
                            return;
                        }
                        if !error.is_null() || ns_image.is_null() {
                            let detail = describe_ns_error(error)
                                .unwrap_or_else(|| "null snapshot image".to_owned());
                            job.fail(format!(
                                "Could not capture offscreen snapshot tile: {detail}"
                            ));
                            return;
                        }
                        let cg_image: *mut CGImage = unsafe {
                            msg_send![
                                ns_image,
                                CGImageForProposedRect: ptr::null_mut::<NSRect>(),
                                context: ptr::null::<AnyObject>(),
                                hints: ptr::null::<AnyObject>()
                            ]
                        };
                        if cg_image.is_null() {
                            job.fail("Could not extract CGImage from offscreen snapshot");
                            return;
                        }
                        let Some(target) = job.bitmap_target.as_ref() else {
                            job.fail("Missing bitmap target");
                            return;
                        };
                        let dest_rect = CGRect::new(
                            CGPoint::new(0.0, ((height - y - rows) * scale) as f64),
                            CGSize::new((width * scale) as f64, (rows * scale) as f64),
                        );
                        unsafe {
                            CGContextDrawImage(
                                target.context,
                                dest_rect,
                                cg_image.cast::<c_void>(),
                            );
                        }
                        job.y += rows;
                        (job.progress)("rendering", Some(job.y), Some(height));
                    }
                    DispatchQueue::main().exec_async(move || {
                        if let Some(next_job) = lookup_main_job(job_id) {
                            capture_next_offscreen_tile(next_job);
                        }
                    });
                });

            unsafe {
                let _: () = msg_send![
                    &*wv,
                    takeSnapshotWithConfiguration: &*cfg,
                    completionHandler: &*completion
                ];
            }
        });
    }

    fn finalize_output(job: &mut RenderJob) {
        (job.progress)("encoding", None, None);

        let Some(target) = job.bitmap_target.take() else {
            job.fail("Missing bitmap output target");
            return;
        };
        let image = unsafe { CGBitmapContextCreateImage(target.context) };
        let width = target.width;
        let height = target.height;
        let scale = target.scale;
        drop(target);
        if image.is_null() {
            job.fail("Could not assemble rendered image");
            return;
        }

        let output = if job.request.pdf {
            encode_cgimage_pdf(
                image,
                width,
                height,
                scale,
                job.request.page_size(),
                job.request.pdf_scale(),
                job.request.pdf_page_rows(),
            )
        } else {
            encode_cgimage_png(image)
        };
        unsafe { CGImageRelease(image) };
        match output {
            Some(bytes) => job.finish(Ok(Some(bytes))),
            None => job.fail(if job.request.pdf {
                "Could not encode PDF output"
            } else {
                "Could not encode PNG image"
            }),
        }
    }

    fn encode_cgimage_pdf(
        full_image: *mut c_void,
        width: usize,
        height: usize,
        scale: usize,
        page_size: (f64, f64),
        pdf_scale: f64,
        page_rows: usize,
    ) -> Option<Vec<u8>> {
        let (page_w, page_h) = page_size;
        let media_box = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(page_w, page_h));
        let cf_data = unsafe { CFDataCreateMutable(ptr::null(), 0) };
        if cf_data.is_null() {
            return None;
        }
        let consumer = unsafe { CGDataConsumerCreateWithCFData(cf_data) };
        if consumer.is_null() {
            unsafe { CFRelease(cf_data) };
            return None;
        }
        let pdf_ctx = unsafe { CGPDFContextCreate(consumer, &media_box, ptr::null()) };
        unsafe { CGDataConsumerRelease(consumer) };
        if pdf_ctx.is_null() {
            unsafe { CFRelease(cf_data) };
            return None;
        }

        let img_w = (width * scale) as f64;
        let mut py = 0usize;
        while py < height {
            let rows = page_rows.min(height - py);
            // CGImageCreateWithImageInRect uses top-left origin.
            let crop = CGRect::new(
                CGPoint::new(0.0, (py * scale) as f64),
                CGSize::new(img_w, (rows * scale) as f64),
            );
            let slice = unsafe { CGImageCreateWithImageInRect(full_image, crop) };
            if slice.is_null() {
                unsafe {
                    CGPDFContextClose(pdf_ctx);
                    CGContextRelease(pdf_ctx);
                    CFRelease(cf_data);
                }
                return None;
            }
            let dest = CGRect::new(
                CGPoint::new(24.0, page_h - 24.0 - (rows as f64) * pdf_scale),
                CGSize::new((width as f64) * pdf_scale, (rows as f64) * pdf_scale),
            );
            unsafe {
                CGPDFContextBeginPage(pdf_ctx, ptr::null());
                CGContextSetRGBFillColor(pdf_ctx, 1.0, 1.0, 1.0, 1.0);
                CGContextFillRect(pdf_ctx, media_box);
                CGContextDrawImage(pdf_ctx, dest, slice);
                CGPDFContextEndPage(pdf_ctx);
                CGImageRelease(slice);
            }
            py += rows;
        }

        unsafe {
            CGPDFContextClose(pdf_ctx);
            CGContextRelease(pdf_ctx);
        }
        let len = unsafe { CFDataGetLength(cf_data) };
        let ptr = unsafe { CFDataGetBytePtr(cf_data) };
        let result = if len > 0 && !ptr.is_null() {
            Some(unsafe { std::slice::from_raw_parts(ptr, len as usize) }.to_vec())
        } else {
            None
        };
        unsafe { CFRelease(cf_data) };
        result
    }

    fn encode_cgimage_png(image: *mut c_void) -> Option<Vec<u8>> {
        let cf_data = unsafe { CFDataCreateMutable(ptr::null(), 0) };
        if cf_data.is_null() {
            return None;
        }
        let uti_str = b"public.png";
        let uti = unsafe {
            CFStringCreateWithBytes(
                ptr::null(),
                uti_str.as_ptr(),
                uti_str.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
                0,
            )
        };
        if uti.is_null() {
            unsafe { CFRelease(cf_data) };
            return None;
        }
        let dest = unsafe { CGImageDestinationCreateWithData(cf_data, uti, 1, ptr::null()) };
        unsafe { CFRelease(uti) };
        if dest.is_null() {
            unsafe { CFRelease(cf_data) };
            return None;
        }
        unsafe { CGImageDestinationAddImage(dest, image, ptr::null()) };
        let ok = unsafe { CGImageDestinationFinalize(dest) };
        unsafe { CFRelease(dest) };
        if !ok {
            unsafe { CFRelease(cf_data) };
            return None;
        }
        let len = unsafe { CFDataGetLength(cf_data) };
        let ptr = unsafe { CFDataGetBytePtr(cf_data) };
        let result = if len > 0 && !ptr.is_null() {
            Some(unsafe { std::slice::from_raw_parts(ptr, len as usize) }.to_vec())
        } else {
            None
        };
        unsafe { CFRelease(cf_data) };
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_valid_pdf_and_png_requests_with_optional_surface_id() {
        let pdf = ExportRequest::parse(
            &json!({
                "taskId": "task_123-abc",
                "surfaceId": "desktop_gui_42",
                "filename": "report.v2.pdf",
                "pageSize": "letter",
                "snapshot": { "html": "<div style='color:red'>hi</div>", "width": 800, "height": 1200 }
            }),
            true,
        )
        .expect("valid pdf request");
        assert_eq!(pdf.filename, "report.v2.pdf");
        assert_eq!(pdf.surface_id.as_deref(), Some("desktop_gui_42"));
        assert!(pdf.letter);
        assert_eq!(pdf.width, 800);
        assert_eq!(pdf.height, 1200);

        let png = ExportRequest::parse(
            &json!({
                "taskId": "task_456",
                "filename": "report",
                "snapshot": { "html": "<p>long</p>", "width": 1000, "height": 4000 }
            }),
            false,
        )
        .expect("valid png request");
        assert_eq!(png.filename, "report.png");
        assert_eq!(png.surface_id, None);
        assert_eq!(png.image_scale(), 2);
    }

    #[test]
    fn live_requests_require_a_surface_and_no_html() {
        let mut input = json!({"taskId":"task", "filename":"report", "snapshot":{"live":true,"width":1137,"height":7481}});
        assert!(ExportRequest::parse(&input, true).is_err());
        input["surfaceId"] = json!("desktop_gui_42");
        for pdf in [true, false] {
            let request = ExportRequest::parse(&input, pdf).unwrap();
            assert!(request.live && request.html.is_empty());
        }
        input["snapshot"]["html"] = json!("<p>ambiguous</p>");
        assert!(ExportRequest::parse(&input, false).is_err());
    }

    #[test]
    fn matches_exact_surface_query_parameter() {
        assert!(url_matches_surface_id(
            "http://127.0.0.1:51234/index.html?surface=desktop_gui_1&r=0",
            "desktop_gui_1"
        ));
        assert!(url_matches_surface_id(
            "http://127.0.0.1:51234/index.html?r=2&surface=desktop_gui_1#top",
            "desktop_gui_1"
        ));
        assert!(!url_matches_surface_id(
            "http://127.0.0.1:51234/index.html?surface=desktop_gui_10&r=0",
            "desktop_gui_1"
        ));
        assert!(!url_matches_surface_id(
            "http://127.0.0.1:51234/index.html",
            "desktop_gui_1"
        ));
    }

    #[test]
    fn rejects_invalid_inputs_and_forbidden_tags() {
        let bad_surface = ExportRequest::parse(
            &json!({
                "taskId": "t0",
                "surfaceId": "bad/surface",
                "filename": "a.png",
                "snapshot": { "html": "<p>ok</p>", "width": 100, "height": 100 }
            }),
            false,
        )
        .unwrap_err();
        assert_eq!(bad_surface.code, "EXPORT_INVALID_INPUT");

        let bad_page = ExportRequest::parse(
            &json!({
                "taskId": "t1",
                "filename": "a.png",
                "pageSize": "a4",
                "snapshot": { "html": "<p>ok</p>", "width": 100, "height": 100 }
            }),
            false,
        )
        .unwrap_err();
        assert_eq!(bad_page.code, "EXPORT_INVALID_INPUT");

        let bad_script = ExportRequest::parse(
            &json!({
                "taskId": "t2",
                "filename": "a.pdf",
                "snapshot": { "html": "<div><ScRiPt>alert(1)</script></div>", "width": 100, "height": 100 }
            }),
            true,
        )
        .unwrap_err();
        assert_eq!(bad_script.code, "EXPORT_FORBIDDEN");

        let bad_path = ExportRequest::parse(
            &json!({
                "taskId": "t3",
                "filename": "../escape.pdf",
                "snapshot": { "html": "<p>ok</p>", "width": 100, "height": 100 }
            }),
            true,
        )
        .unwrap_err();
        assert_eq!(bad_path.code, "EXPORT_INVALID_INPUT");

        // Benign tag names starting with forbidden prefixes (e.g. <header>) must be allowed.
        assert!(!contains_forbidden_html_tag(
            "<header>title</header><section>ok</section>"
        ));
        assert!(contains_forbidden_html_tag("<head><title>x</title></head>"));
        assert!(contains_forbidden_html_tag("<  iframe src='x'></iframe>"));
    }

    #[test]
    fn capabilities_reflect_platform() {
        let caps = capabilities_json();
        assert_eq!(caps["version"], 1);
        assert_eq!(caps["exportPDF"], cfg!(target_os = "macos"));
        assert_eq!(caps["exportLongImage"], cfg!(target_os = "macos"));
    }
}
