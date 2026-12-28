package com.yee94.yuri.nsh;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.pdf.PdfDocument;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.regex.Pattern;

/**
 * Renders static HTML snapshots using the same full-document viewport, 2x PNG
 * output and direct PDF canvas pagination as the Android WebView app.
 */
final class YuriViewExportRenderer {
    static final int IMAGE_SCALE = 2;
    static final int MAX_HTML_BYTES = 16 * 1024 * 1024;
    static final int MAX_WIDTH = 2048;
    static final int MAX_HEIGHT = 32768;
    static final int MAX_PIXELS = 8 * 1024 * 1024;
    static final int MAX_LIVE_PIXELS = 16 * 1024 * 1024;
    static final int TIMEOUT_MS = 120_000;
    private static final Pattern ACTIVE_TAG = Pattern.compile(
            "<\\s*(?:script|iframe|frame|frameset|object|embed|base|link|meta|html|head|body|video|audio)\\b",
            Pattern.CASE_INSENSITIVE);

    static final class Failure extends Exception {
        final String code;

        Failure(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    static final class Request {
        final String taskId;
        final boolean live;
        final String html;
        final int width;
        final int height;
        final String filename;
        final boolean pdf;
        final boolean letter;

        Request(Map<String, Object> input, boolean pdf) throws Failure {
            if (input == null) throw invalid("Invalid task, snapshot or filename");
            String taskId = ResourceJson.text(input.get("taskId"));
            Map<String, Object> snapshot = ResourceJson.object(input.get("snapshot"));
            String html = snapshot == null ? null : ResourceJson.text(snapshot.get("html"));
            String filename = ResourceJson.text(input.get("filename"));
            live = snapshot != null && Boolean.TRUE.equals(snapshot.get("live")) && !snapshot.containsKey("html");
            if (live) html = "";
            if (taskId == null || !taskId.matches("^[A-Za-z0-9_-]{1,128}$") || (!live && (html == null || html.isEmpty() || snapshot.containsKey("live")))
                    || filename == null || filename.trim().isEmpty() || ResourceWebPreviewScope.utf8Length(filename) > 240
                    || filename.equals(".") || filename.equals("..") || RuntimeHostText.hasControl(filename)
                    || filename.contains("/") || filename.contains("\\")) throw invalid("Invalid task, snapshot or filename");
            int width = dimension(snapshot, "width", MAX_WIDTH);
            int height = dimension(snapshot, "height", MAX_HEIGHT);
            if (ResourceWebPreviewScope.utf8Length(html) > MAX_HTML_BYTES || (long) width * height > (live ? MAX_LIVE_PIXELS : MAX_PIXELS)) {
                throw new Failure("EXPORT_TOO_LARGE", "Snapshot exceeds native limits");
            }
            if (input.containsKey("pageSize")) {
                String pageSize = ResourceJson.text(input.get("pageSize"));
                if (!pdf || !("a4".equals(pageSize) || "letter".equals(pageSize))) {
                    throw invalid("pageSize must be a4 or letter for PDF");
                }
            }
            // The input is a fragment, not a document or an executable web application.
            if (ACTIVE_TAG.matcher(html).find()) {
                throw new Failure("EXPORT_FORBIDDEN", "Snapshot must contain static self-contained HTML");
            }
            this.taskId = taskId;
            this.html = html;
            this.width = width;
            this.height = height;
            this.pdf = pdf;
            this.letter = "letter".equals(ResourceJson.text(input.get("pageSize")));
            this.filename = filename.replaceFirst("(?i)\\.(html?|pdf|png)$", "") + (pdf ? ".pdf" : ".png");
            if (pdf && pageCount() > 128) throw new Failure("EXPORT_TOO_LARGE", "PDF exceeds 128 pages");
        }

        private static int dimension(Map<String, Object> snapshot, String key, int max) throws Failure {
            Double value = snapshot == null ? null : ResourceJson.number(snapshot.get(key));
            if (value == null || !Double.isFinite(value) || value <= 0 || Math.rint(value) != value) {
                throw invalid("Snapshot dimensions must be positive integers");
            }
            if (value > max) throw new Failure("EXPORT_TOO_LARGE", "Snapshot dimensions exceed native limits");
            return value.intValue();
        }

        private static Failure invalid(String message) { return new Failure("EXPORT_INVALID_INPUT", message); }

        int imageScale() { return width * height <= MAX_PIXELS ? IMAGE_SCALE : 1; }

        int imageWidth() { return width * imageScale(); }

        int imageHeight() { return height * imageScale(); }

        int pageWidth() { return letter ? 612 : 595; }

        int pageHeight() { return letter ? 792 : 842; }

        float pdfScale() { return Math.min(0.75f, (pageWidth() - 48f) / width); }

        int pageCount() { return (int) Math.ceil(height * (double) pdfScale() / (pageHeight() - 48)); }

        static Map<String, Object> limits() {
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("maxHTMLBytes", MAX_HTML_BYTES);
            value.put("maxWidth", MAX_WIDTH);
            value.put("maxHeight", MAX_HEIGHT);
            value.put("maxPixels", MAX_PIXELS);
            value.put("maxLivePixels", MAX_LIVE_PIXELS);
            return value;
        }

        String document() {
            return "<!doctype html><html><head><meta charset=\"utf-8\">"
                    + "<meta name=\"viewport\" content=\"width=" + width + ",initial-scale=1,maximum-scale=1,user-scalable=no\">"
                    + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'none'; "
                    + "style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; "
                    + "object-src 'none'; base-uri 'none'; form-action 'none'\">"
                    + "<style>html,body{margin:0!important;padding:0!important;width:" + width + "px!important;min-width:"
                    + width + "px!important;height:" + height + "px!important;min-height:" + height
                    + "px!important}body{overflow:hidden!important}*{animation:none!important;transition:none!important;"
                    + "caret-color:transparent!important}</style></head><body>" + html + "</body></html>";
        }
    }

    interface Progress { void stage(String stage, Integer completed, Integer total); }

    private final Request request;
    private final File directory;
    private final Progress progress;
    private final Handler main = new Handler(Looper.getMainLooper());
    private record Snapshot(Bitmap bitmap, PdfDocument document) implements AutoCloseable {
        @Override public void close() {
            if (bitmap != null) bitmap.recycle();
            if (document != null) document.close();
        }
    }

    private final CompletableFuture<Snapshot> result = new CompletableFuture<>();
    private WebView web;
    private FrameLayout host;
    private PdfDocument document;
    private Runnable timeout;
    private volatile boolean cancelled;
    private boolean rendering;

    YuriViewExportRenderer(Request request, File directory, Progress progress) {
        this.request = request;
        this.directory = directory;
        this.progress = progress == null ? (stage, completed, total) -> { } : progress;
    }

    String taskId() { return request.taskId; }

    File render(Activity activity, WebView preview) throws Exception {
        main.post(() -> {
            if (result.isDone() || cancelled) return;
            try { start(activity.getWindow().getDecorView(), preview); }
            catch (RuntimeException | OutOfMemoryError error) { fail("Could not start the snapshot renderer"); }
        });
        try (Snapshot snapshot = result.join()) {
            checkCancelled();
            progress.stage("encoding", null, null);
            File file = new File(directory, request.filename);
            try (FileOutputStream stream = new FileOutputStream(file)) {
                if (snapshot.document() != null) snapshot.document().writeTo(stream);
                else if (!snapshot.bitmap().compress(Bitmap.CompressFormat.PNG, 100, stream)) {
                    throw new java.io.IOException("PNG encoding failed");
                }
                stream.getFD().sync();
            } catch (Exception | OutOfMemoryError error) {
                throw new Failure("EXPORT_RENDER_FAILED", "Could not encode the snapshot");
            }
            checkCancelled();
            return file;
        } catch (java.util.concurrent.CompletionException failure) {
            throw ResourceWebPreviewScope.asException(ResourceWebPreviewScope.unwrap(failure));
        }
    }

    void checkCancelled() throws Failure {
        if (cancelled) throw new Failure("EXPORT_ABORTED", "Export cancelled");
    }

    private Runnable restorePreview;
    private float displayScale = 1;
    private Bitmap liveBitmap;

    private static void layout(WebView view, int left, int top, int width, int height) {
        view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
        view.layout(left, top, left + width, top + height);
    }

    private void start(View owner, WebView preview) {
        if (owner == null || !owner.isAttachedToWindow()) {
            fail("Renderer owner is not attached");
            return;
        }
        progress.stage("preparing", null, null);
        timeout = () -> fail("Snapshot rendering timed out");
        main.postDelayed(timeout, TIMEOUT_MS);
        if (request.live) {
            if (preview == null || !preview.isAttachedToWindow() || preview.getWindowToken() != owner.getWindowToken()) {
                fail("Preview detached"); return;
            }
            web = preview;
            int left = web.getLeft(), top = web.getTop(), width = web.getWidth(), height = web.getHeight();
            int x = web.getScrollX(), y = web.getScrollY();
            boolean horizontal = web.isHorizontalScrollBarEnabled(), vertical = web.isVerticalScrollBarEnabled();
            web.setHorizontalScrollBarEnabled(false);
            web.setVerticalScrollBarEnabled(false);
            displayScale = web.getResources().getDisplayMetrics().density;
            restorePreview = () -> {
                if (!preview.isAttachedToWindow()) return;
                layout(preview, left, top, width, height);
                preview.setHorizontalScrollBarEnabled(horizontal);
                preview.setVerticalScrollBarEnabled(vertical);
                preview.scrollTo(x, y);
                preview.requestLayout();
            };
            // A single WebView taller than 32767 device pixels can silently
            // truncate software draws. Keep its viewport bounded to one page.
            int w = (int) Math.ceil(request.width * displayScale);
            int h = (int) Math.ceil(liveRows() * displayScale);
            layout(web, left, top, w, h);
            web.scrollTo(0, 0);
            if (!request.pdf) liveBitmap = Bitmap.createBitmap(request.imageWidth(), request.imageHeight(), Bitmap.Config.ARGB_8888);
            renderLiveTile(0);
            return;
        }
        WebView created = new WebView(owner.getContext());
        web = created;
        WebSettings settings = created.getSettings();
        settings.setJavaScriptEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setDomStorageEnabled(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setBlockNetworkLoads(true);
        settings.setSupportMultipleWindows(false);
        settings.setTextZoom(100);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(false);
        settings.setOffscreenPreRaster(true);
        created.setInitialScale(100);
        created.setHorizontalScrollBarEnabled(false);
        created.setVerticalScrollBarEnabled(false);
        created.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        created.setBackgroundColor(Color.WHITE);
        created.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest resource) {
                if ("data".equalsIgnoreCase(resource.getUrl().getScheme())) return null;
                return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (result.isDone() || rendering) return;
                rendering = true;
                view.postVisualStateCallback(1, new WebView.VisualStateCallback() {
                    @Override public void onComplete(long id) {
                        if (result.isDone() || cancelled) return;
                        if (request.pdf) renderPage(0);
                        else renderPNG();
                    }
                });
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) fail("Snapshot loading failed");
            }

            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                fail("Snapshot renderer terminated");
                return true;
            }
        });
        // The viewport must stay inside a live hierarchy; it is inserted under the app content.
        FrameLayout container = new FrameLayout(owner.getContext());
        host = container;
        container.setTranslationX(-request.width - 1f);
        container.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        container.addView(created, new FrameLayout.LayoutParams(request.width, request.height));
        ((ViewGroup) owner).addView(container, new ViewGroup.LayoutParams(request.width, request.height));
        container.measure(View.MeasureSpec.makeMeasureSpec(request.width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(request.height, View.MeasureSpec.EXACTLY));
        container.layout(0, 0, request.width, request.height);
        created.loadDataWithBaseURL(null, request.document(), "text/html", "utf-8", null);
    }

    private int liveRows() {
        return Math.min(request.height, request.pdf ? (int) ((request.pageHeight() - 48) / request.pdfScale()) : 1024);
    }

    private void renderLiveTile(int index) {
        if (result.isDone() || cancelled) return;
        int y = index * liveRows();
        web.evaluateJavascript("(()=>{const root=document.querySelector('#gui-plugin-root[data-yuri-capture]');"
                + "if(!root)return false;root.style.setProperty('--yuri-capture-y','-" + y + "px');return true})()", ready -> {
            if (result.isDone() || cancelled) return;
            if (!"true".equals(ready) || !web.isAttachedToWindow()) { fail("Preview detached"); return; }
            web.postVisualStateCallback(index, new WebView.VisualStateCallback() {
                @Override public void onComplete(long id) {
                    if (result.isDone() || cancelled) return;
                    if (!web.isAttachedToWindow() || web.getHeight() < liveRows() * displayScale
                            || web.getWidth() < request.width * displayScale) { fail("Preview resized during export"); return; }
                    if (request.pdf) { renderPage(index); return; }
                    try {
                        int rows = Math.min(liveRows(), request.height - y);
                        Canvas canvas = new Canvas(liveBitmap);
                        canvas.scale(request.imageScale(), request.imageScale());
                        canvas.translate(0, y);
                        canvas.clipRect(0, 0, request.width, rows);
                        canvas.scale(1 / displayScale, 1 / displayScale);
                        web.draw(canvas);
                        progress.stage("rendering", y + rows, request.height);
                        if (y + rows < request.height) renderLiveTile(index + 1);
                        else {
                            Bitmap finished = liveBitmap;
                            liveBitmap = null;
                            succeed(new Snapshot(finished, null));
                        }
                    } catch (RuntimeException | OutOfMemoryError error) { fail("Could not render image tile"); }
                }
            });
        });
    }

    private void renderPNG() {
        Bitmap bitmap = null;
        try {
            bitmap = Bitmap.createBitmap(request.imageWidth(), request.imageHeight(), Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);
            canvas.drawColor(Color.WHITE);
            canvas.scale(request.imageScale() / displayScale, request.imageScale() / displayScale);
            web.draw(canvas);
            progress.stage("rendering", request.height, request.height);
            succeed(new Snapshot(bitmap, null));
        } catch (RuntimeException | OutOfMemoryError error) {
            if (bitmap != null) bitmap.recycle();
            fail("Could not render the complete image");
        }
    }

    private void renderPage(int index) {
        if (result.isDone() || cancelled) return;
        int pages = request.live ? (request.height + liveRows() - 1) / liveRows() : request.pageCount();
        try {
            if (document == null) document = new PdfDocument();
            PdfDocument.Page page = document.startPage(new PdfDocument.PageInfo.Builder(
                    request.pageWidth(), request.pageHeight(), index + 1).create());
            try {
                Canvas canvas = page.getCanvas();
                canvas.drawColor(Color.WHITE);
                int contentHeight = request.pageHeight() - 48;
                float scale = request.pdfScale();
                canvas.translate(24, 24);
                canvas.clipRect(0, 0, request.pageWidth() - 48, contentHeight);
                canvas.scale(scale, scale);
                if (request.live) canvas.clipRect(0, 0, request.width, Math.min(liveRows(), request.height - index * liveRows()));
                else canvas.translate(0, -index * contentHeight / scale);
                canvas.scale(1 / displayScale, 1 / displayScale);
                web.draw(canvas);
            } finally {
                document.finishPage(page);
            }
            progress.stage("rendering", index + 1, pages);
        } catch (RuntimeException | OutOfMemoryError error) {
            fail("Could not render the PDF page");
            return;
        }
        if (index + 1 < pages) {
            if (request.live) renderLiveTile(index + 1);
            else main.post(() -> renderPage(index + 1));
            return;
        }
        PdfDocument finished = document;
        document = null;
        succeed(new Snapshot(null, finished));
    }

    private void succeed(Snapshot snapshot) {
        dispose();
        if (!result.complete(snapshot)) snapshot.close();
    }

    private void fail(String message) {
        if (result.isDone()) return;
        dispose();
        result.completeExceptionally(new Failure("EXPORT_RENDER_FAILED", message));
    }

    void cancel() {
        cancelled = true;
        main.post(() -> {
            dispose();
            result.completeExceptionally(new Failure("EXPORT_ABORTED", "Export cancelled"));
        });
    }

    private void dispose() {
        if (liveBitmap != null) { liveBitmap.recycle(); liveBitmap = null; }
        if (timeout != null) main.removeCallbacks(timeout);
        timeout = null;
        WebView closing = web;
        web = null;
        if (restorePreview != null) {
            restorePreview.run();
            restorePreview = null;
        } else if (closing != null && !request.live) {
            closing.stopLoading();
            closing.setWebViewClient(new WebViewClient());
            if (closing.getParent() instanceof ViewGroup) ((ViewGroup) closing.getParent()).removeView(closing);
            closing.destroy();
        }
        FrameLayout container = host;
        host = null;
        if (container != null && container.getParent() instanceof ViewGroup) {
            ((ViewGroup) container.getParent()).removeView(container);
        }
        if (document != null) { document.close(); document = null; }
    }
}
