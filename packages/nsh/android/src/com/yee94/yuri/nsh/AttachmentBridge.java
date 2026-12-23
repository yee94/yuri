package com.yee94.yuri.nsh;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Log;
import android.webkit.MimeTypeMap;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.File;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * System picker plus the exact receipt protocol (iOS AttachmentBridge.swift).
 * Draft attachments expose opaque IDs. Original bytes stay in the native bridge.
 * Cancellation returns null. Android has no PHPicker: both kinds use
 * ACTION_OPEN_DOCUMENT, which needs no storage permission.
 *
 * The Host transport, captured original authorization and every upload are
 * owned by RuntimeBridge through {@link AttachmentRuntime}; without it these
 * calls fail with attachment_runtime_unavailable instead of pretending to work.
 */
public final class AttachmentBridge implements NativeHandlers.Bridge, NativeHandlers.Foreground, NativeHandlers.ActivityResultSink {
    private static final String TAG = "YuriNsh";
    private static final int REQUEST = 0x5101;
    private static final int MAX_RECEIPTS = 64;
    private static final int MAX_BATCH = 10;
    private static final int MAX_BYTES = 25 * 1024 * 1024;
    private static final int MAX_ICON_BYTES = 5 * 1024 * 1024;
    private static final String PROJECT_ICON = "project-icon";

    private final Activity activity;
    private final HostLeaseProvider leases;
    private final NshView view;
    private final AttachmentRuntime runtime;
    private final AttachmentReceiptJournal journal;
    private final File stagedFolder;
    private final ExecutorService worker = Executors.newSingleThreadExecutor(task -> {
        Thread thread = new Thread(task, "yuri-attachment");
        thread.setDaemon(true);
        return thread;
    });

    private static final class ReceiptOwner {
        final HostLease.Scope host;
        final AttachmentRuntime.Operation operation;

        ReceiptOwner(HostLease.Scope host, AttachmentRuntime.Operation operation) {
            this.host = host;
            this.operation = operation;
        }
    }

    private static final class RecoveredAcknowledgement {
        final HostLease.Scope host;
        final AttachmentRuntime.Operation.Acknowledge acknowledge;

        RecoveredAcknowledgement(HostLease.Scope host, AttachmentRuntime.Operation.Acknowledge acknowledge) {
            this.host = host;
            this.acknowledge = acknowledge;
        }
    }

    private static final class Admission {
        final String requestID;
        final HostLease.Scope host;
        final Map<String, Object> descriptor;

        Admission(String requestID, HostLease.Scope host, Map<String, Object> descriptor) {
            this.requestID = requestID;
            this.host = host;
            this.descriptor = descriptor;
        }
    }

    private static final class Cancelled extends Exception {
        Cancelled() {
            super("attachment_pick_cancelled", null, false, false);
        }
    }

    private static final class Session {
        final String requestID;
        final String kind;
        final HostLease.Scope expected;
        final boolean multiple;
        final int maxCount;
        final CompletableFuture<List<Uri>> picked = new CompletableFuture<>();
        volatile boolean truncated;
        volatile boolean cancelled;
        volatile AttachmentRuntime.Operation operation;
        volatile ForegroundHold.Token hold;

        void releaseHold() {
            ForegroundHold.Token value = hold;
            if (value != null) value.release();
        }

        Session(String requestID, String kind, HostLease.Scope expected, boolean multiple, int maxCount) {
            this.requestID = requestID;
            this.kind = kind;
            this.expected = expected;
            this.multiple = multiple;
            this.maxCount = maxCount;
        }
    }

    private final Object lock = new Object();
    private Session session;
    private final Map<String, ReceiptOwner> receipts = new LinkedHashMap<>();
    private final Map<String, RecoveredAcknowledgement> recovered = new LinkedHashMap<>();
    private final List<String> confirmedRetirements = new ArrayList<>();
    private final List<Admission> confirmedAdmissions = new ArrayList<>();
    private volatile boolean invalidated;

    public AttachmentBridge(Activity activity, HostLeaseProvider leases, NshView view) {
        this.activity = activity;
        this.leases = leases;
        this.view = view;
        this.runtime = leases instanceof AttachmentRuntime ? (AttachmentRuntime) leases : null;
        File storage = new File(activity.getFilesDir(), "nsh/" + activity.getPackageName());
        this.journal = new AttachmentReceiptJournal(storage);
        this.stagedFolder = new File(storage, "draft-attachments");
    }

    @Override
    public void install() {
        view.handle("runtime.pickAttachment", (data, reply) -> async(reply, () -> pick(data)));
        view.handle("runtime.uploadStagedAttachment", (data, reply) -> async(reply, () -> uploadStaged(data)));
        view.handle("runtime.previewStagedAttachment", (data, reply) -> async(reply, () -> previewStaged(data)));
        view.handle("runtime.discardStagedAttachment", (data, reply) -> async(reply, () -> {
            Map<?, ?> args = attachmentArgs(data);
            HostLease.Scope expected = scope(args.get("expectedHost"));
            runtime().validateAttachmentHost(expected);
            Files.deleteIfExists(stagedFile(args.get("uri"), expected).toPath());
            return null;
        }));
        view.handle("runtime.cancelAttachment", (data, reply) -> async(reply, () -> {
            retirePick(data);
            return null;
        }));
        view.handle("runtime.reconcileAttachment", (data, reply) -> async(reply, () -> reconcilePick(data)));
        view.handle("runtime.acknowledgeAttachment", (data, reply) -> async(reply, () -> {
            acknowledgePick(data);
            return null;
        }));
        view.handle("runtime.pendingAttachments", (data, reply) -> {
            try {
                reply.resolve(pendingReceipts(data));
            } catch (Failure error) {
                reply.reject(error.code);
            } catch (Exception error) {
                reply.reject(message(error));
            }
        });
    }

    @Override
    public void invalidate() {
        cancelSession();
    }

    public void shutdown() {
        invalidated = true;
        cancelSession();
        worker.shutdownNow();
        synchronized (lock) {
            receipts.clear();
            recovered.clear();
            session = null;
        }
    }

    @Override
    public void setForeground(boolean foreground) {
        if (!foreground) cancelSession();
    }

    @Override
    public boolean onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQUEST) return false;
        Session current;
        synchronized (lock) {
            current = session;
        }
        if (current == null) return true;
        current.releaseHold();
        List<Uri> selected = new ArrayList<>();
        if (resultCode == Activity.RESULT_OK && data != null) {
            android.content.ClipData clip = data.getClipData();
            if (current.multiple && clip != null && clip.getItemCount() > 0) {
                for (int i = 0; i < clip.getItemCount(); i++) {
                    Uri uri = clip.getItemAt(i).getUri();
                    if (uri == null) continue;
                    if (selected.size() >= current.maxCount) {
                        current.truncated = true;
                        break;
                    }
                    selected.add(uri);
                }
            }
            if (selected.isEmpty() && data.getData() != null) selected.add(data.getData());
        }
        current.picked.complete(selected);
        return true;
    }

    private void async(NshHostReply reply, Work work) {
        if (invalidated) {
            reply.reject("attachment_runtime_unavailable");
            return;
        }
        try {
            worker.execute(() -> {
            try {
                Object value = work.run();
                NativeHandlers.post(() -> reply.resolve(value));
            } catch (Failure failure) {
                NativeHandlers.post(() -> reply.reject(failure.code));
            } catch (Cancelled cancelled) {
                NativeHandlers.post(() -> reply.resolve(null));
            } catch (Exception error) {
                Log.w(TAG, "attachment call failed", error);
                NativeHandlers.post(() -> reply.reject(message(error)));
            }
            });
        } catch (java.util.concurrent.RejectedExecutionException stopped) {
            reply.reject("attachment_runtime_unavailable");
        }
    }

    private interface Work {
        Object run() throws Exception;
    }

    private static final class Failure extends Exception {
        final String code;

        Failure(String code) {
            super(code, null, false, false);
            this.code = code;
        }
    }

    private static String message(Exception error) {
        if (error instanceof AttachmentUploadPolicy.Failure) return ((AttachmentUploadPolicy.Failure) error).code;
        if (error instanceof Cancelled) return "attachment_upload_unknown";
        String text = error.getMessage();
        return text == null || text.isEmpty() ? "common_unavailable" : text;
    }

    private AttachmentRuntime runtime() throws Failure {
        AttachmentRuntime value = runtime;
        if (value == null || invalidated) throw new Failure("attachment_runtime_unavailable");
        return value;
    }

    /** Read-only list of exact receipts for one draft; a live page can only retire it. */
    private List<Object> pendingReceipts(Object input) throws Exception {
        AttachmentRuntime host = runtime();
        if (!(input instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        Map<?, ?> args = (Map<?, ?>) input;
        Object assistant = args.get("assistantID");
        if (!(assistant instanceof String)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        HostLease.Scope expected = scope(args.get("expectedHost"));
        AttachmentReceiptJournal.DraftContext context = AttachmentReceiptJournal.DraftContext.of(args);
        host.validateAttachmentHost(expected);
        List<Object> result = new ArrayList<>();
        synchronized (lock) {
            for (AttachmentReceiptJournal.Record saved : journal.records()) {
                if (!saved.connectionID.equals(expected.hostID) || !saved.assistantID.equals(assistant)
                    || !saved.draftID.equals(context.identity)) {
                    continue;
                }
                Map<String, Object> value = saved.publicValue();
                ReceiptOwner live = receipts.get(saved.requestID);
                if (live != null) {
                    // A newly opened JS page cannot inherit an older page's live
                    // adopter. It can only retire that exact captured operation.
                    value.put("phase", "retiring");
                    value.put("cleanupHost", publicScope(live.host));
                }
                result.add(value);
            }
        }
        return result;
    }

    private Object pick(Object input) throws Exception {
        AttachmentRuntime host = runtime();
        Map<?, ?> args = input instanceof Map ? (Map<?, ?>) input : Map.of();
        Object assistantValue = args.get("assistantID");
        if (assistantValue != null && !(assistantValue instanceof String)) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        }
        Object kind = args.get("kind");
        boolean projectIcon = PROJECT_ICON.equals(kind);
        if (!"images".equals(kind) && !"files".equals(kind) && !(projectIcon && assistantValue == null)) {
            throw new Failure("无效的附件类型");
        }
        Session next;
        synchronized (lock) {
            if (invalidated) throw new Cancelled();
            if (session != null) throw new Failure("请先关闭当前选择窗口");
            HostLease.Scope expected = scope(args.get("expectedHost"));
            host.validateAttachmentHost(expected);
            Object requestValue = args.get("requestId");
            if (!(requestValue instanceof String)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            String requestID = (String) requestValue;
            if (requestID.isEmpty() || AttachmentUploadPolicy.utf8(requestID).length > 128 || hasControl(requestID)) {
                throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            }
            if (assistantValue != null) {
                if (receipts.containsKey(requestID) || journal.records().size() >= MAX_RECEIPTS) {
                    throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.CAPACITY);
                }
            }
            int maxCount = MAX_BATCH;
            Object maxValue = args.get("maxCount");
            if (maxValue instanceof Number) {
                int parsed = ((Number) maxValue).intValue();
                if (parsed > 0) maxCount = Math.min(MAX_BATCH, parsed);
            }
            next = new Session(requestID, (String) kind, expected, ("images".equals(kind) || "files".equals(kind)) && assistantValue == null, maxCount);
            session = next;
        }
        try {
            AttachmentRuntime.Operation captured = null;
            if (assistantValue != null) {
                String assistantID = (String) assistantValue;
                Integer generation = null;
                if (args.containsKey("contactGeneration")) {
                    generation = AttachmentUploadPolicy.safeInteger(args.get("contactGeneration"));
                }
                AttachmentReceiptJournal.DraftContext context = AttachmentReceiptJournal.DraftContext.of(args);
                try {
                    captured = host.contactOperation(next.expected, assistantID, generation, next.requestID, context, journal);
                } catch (AttachmentUploadPolicy.Failure failure) {
                    throw new Failure("attachment_capture_not_dispatched:" + failure.code);
                } catch (Exception error) {
                    throw new Failure("attachment_capture_not_dispatched:attachment_upload_invalid");
                }
                next.operation = captured;
                synchronized (lock) {
                    receipts.put(next.requestID, new ReceiptOwner(next.expected, captured));
                }
                if (next.cancelled || invalidated) {
                    retireReceipt(next.requestID);
                    throw new Cancelled();
                }
            }
            launchPicker(next);
            List<Uri> picked = awaitPick(next);
            if (picked.isEmpty()) {
                retireReceipt(next.requestID);
                return null;
            }
            if (invalidated || next.cancelled) throw new Cancelled();
            if (next.multiple && (picked.size() > 1 || next.truncated)) return stageBatch(next, host, picked);
            NativeAttachment attachment = read(picked.get(0), projectIcon ? MAX_ICON_BYTES : MAX_BYTES);
            if (projectIcon) {
                if (invalidated || next.cancelled) throw new Cancelled();
                host.validateAttachmentHost(next.expected);
                return Map.of("name", attachment.name, "mime", attachment.mime,
                        "base64", android.util.Base64.encodeToString(attachment.data, android.util.Base64.NO_WRAP));
            }
            AttachmentRuntime.Operation operation = next.operation;
            try {
                if (operation != null) return operation.upload.upload(attachment.data, attachment.name, attachment.mime);
                Map<String, Object> staged = stage(attachment, next.expected, host);
                if (invalidated || next.cancelled) {
                    Files.deleteIfExists(stagedFile(staged.get("uri"), next.expected).toPath());
                    throw new Cancelled();
                }
                return staged;
            } catch (AttachmentUploadPolicy.Failure failure) {
                ReceiptOwner receipt = receipts.get(next.requestID);
                if (receipt != null && receipt.operation != null && !receipt.operation.dispatched.getAsBoolean()) {
                    throw new Failure(AttachmentUploadPolicy.Failure.NOT_DISPATCHED);
                }
                throw failure;
            }
        } finally {
            next.releaseHold();
            synchronized (lock) {
                if (session == next) session = null;
            }
        }
    }

    private Object stageBatch(Session next, AttachmentRuntime host, List<Uri> picked) throws Exception {
        List<Map<String, Object>> staged = new ArrayList<>();
        Exception firstFailure = null;
        try {
            for (Uri uri : picked) {
                if (invalidated || next.cancelled) throw new Cancelled();
                try {
                    NativeAttachment file = read(uri, MAX_BYTES);
                    if (invalidated || next.cancelled) throw new Cancelled();
                    staged.add(stage(file, next.expected, host));
                } catch (Cancelled cancelled) {
                    throw cancelled;
                } catch (Exception failure) {
                    if (firstFailure == null) firstFailure = failure;
                }
            }
            if (invalidated || next.cancelled) throw new Cancelled();
            if (firstFailure == null && !next.truncated) return staged;
            if (staged.isEmpty() && firstFailure != null) throw firstFailure;
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("attachments", staged);
            if (firstFailure != null) result.put("incomplete", true);
            if (next.truncated) result.put("truncated", true);
            return result;
        } catch (Cancelled cancelled) {
            for (Map<String, Object> file : staged) Files.deleteIfExists(stagedFile(file.get("uri"), next.expected).toPath());
            throw cancelled;
        }
    }

    private static Map<?, ?> attachmentArgs(Object input) throws AttachmentUploadPolicy.Failure {
        if (!(input instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        return (Map<?, ?>) input;
    }

    private File stagedFile(Object uri, HostLease.Scope expected) throws Exception {
        if (!(uri instanceof String) || !((String) uri).matches("local-attachment:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        }
        String owner = AttachmentUploadPolicy.sha256Text(expected.hostID);
        return new File(new File(stagedFolder, owner), ((String) uri).substring("local-attachment:".length()));
    }

    private Map<String, Object> stage(NativeAttachment file, HostLease.Scope expected, AttachmentRuntime host) throws Exception {
        host.validateAttachmentHost(expected);
        String uri = "local-attachment:" + UUID.randomUUID();
        File destination = stagedFile(uri, expected);
        Files.createDirectories(destination.getParentFile().toPath());
        try {
            Files.write(destination.toPath(), file.data);
        } catch (Exception failure) {
            Files.deleteIfExists(destination.toPath());
            throw failure;
        }
        return Map.of("uri", uri, "name", file.name, "mime", file.mime);
    }

    private Object uploadStaged(Object input) throws Exception {
        Map<?, ?> args = attachmentArgs(input);
        HostLease.Scope expected = scope(args.get("expectedHost"));
        AttachmentRuntime host = runtime();
        host.validateAttachmentHost(expected);
        Object name = args.get("name"), mime = args.get("mime");
        if (!(name instanceof String) || ((String) name).isEmpty() || ((String) name).matches(".*[/\\\\].*")
                || AttachmentUploadPolicy.utf8((String) name).length > 1024 || hasControl((String) name)
                || !(mime instanceof String) || !((String) mime).matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        }
        byte[] bytes;
        try (InputStream file = Files.newInputStream(stagedFile(args.get("uri"), expected).toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
            ByteArrayOutputStream data = new ByteArrayOutputStream();
            byte[] chunk = new byte[64 * 1024];
            for (int size; (size = file.read(chunk)) != -1;) {
                if (data.size() + size > MAX_BYTES) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
                data.write(chunk, 0, size);
            }
            bytes = data.toByteArray();
        }
        if (bytes.length == 0) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        return host.uploadPlain(expected, bytes, (String) name, (String) mime, args.get("remoteTarget"));
    }

    private Object previewStaged(Object input) throws Exception {
        Map<?, ?> args = attachmentArgs(input);
        HostLease.Scope expected = scope(args.get("expectedHost"));
        AttachmentRuntime host = runtime();
        host.validateAttachmentHost(expected);
        String path = stagedFile(args.get("uri"), expected).getAbsolutePath();
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(path, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / options.inSampleSize > 1024) options.inSampleSize *= 2;
        Bitmap bitmap = BitmapFactory.decodeFile(path, options);
        if (bitmap == null) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try {
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 85, bytes)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        } finally { bitmap.recycle(); }
        host.validateAttachmentHost(expected);
        return "data:image/jpeg;base64," + android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP);
    }

    private void launchPicker(Session next) throws Exception {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("images".equals(next.kind) ? "image/*" : "*/*");
        if (PROJECT_ICON.equals(next.kind)) {
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[] { "image/png", "image/jpeg", "image/svg+xml" });
        }
        if (next.multiple && next.maxCount > 1) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        CompletableFuture<Void> launched = new CompletableFuture<>();
        NativeHandlers.post(() -> {
            try {
                if (invalidated || next.cancelled) throw new Cancelled();
                next.hold = new ForegroundHold.Token();
                activity.startActivityForResult(intent, REQUEST);
                launched.complete(null);
            } catch (Exception error) {
                next.releaseHold();
                launched.completeExceptionally(error);
            }
        });
        try {
            launched.get();
        } catch (ExecutionException error) {
            throw new Failure("无法打开文件选择器");
        }
    }

    private List<Uri> awaitPick(Session next) throws Exception {
        try {
            return next.picked.get();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new Cancelled();
        } catch (ExecutionException error) {
            if (error.getCause() instanceof Failure) throw (Failure) error.getCause();
            throw new Cancelled();
        }
    }

    private void retirePick(Object input) throws Exception {
        if (!(input instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        Map<?, ?> args = (Map<?, ?>) input;
        Object requestValue = args.get("requestId");
        if (!(requestValue instanceof String)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        String requestID = (String) requestValue;
        HostLease.Scope expected = scope(args.get("expectedHost"));
        cancelExact(requestID, expected);
        ReceiptOwner receipt;
        synchronized (lock) {
            receipt = receipts.get(requestID);
        }
        if (receipt != null) {
            if (!receipt.host.equals(expected)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            retireReceipt(requestID);
            return;
        }
        Session current;
        synchronized (lock) {
            current = session;
        }
        if (current != null && current.requestID.equals(requestID)) {
            // A generation capture may still be in flight; absence is not ACK.
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.UNKNOWN);
        }
        AttachmentReceiptJournal.Record saved = null;
        for (AttachmentReceiptJournal.Record record : journal.records()) {
            if (record.requestID.equals(requestID)) {
                saved = record;
                break;
            }
        }
        if (saved != null) {
            if (!saved.connectionID.equals(expected.hostID)) {
                throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            }
            synchronized (lock) {
                recovered.remove(requestID);
            }
            if ("retired".equals(saved.phase)) journal.remove(requestID, saved.uploadID);
            else runtime().restoreOperation(saved, expected, journal).retire.retire();
            confirmRetirement(requestID);
            return;
        }
        if (args.get("assistantID") != null && !confirmedRetirements.contains(requestID)) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.UNKNOWN);
        }
    }

    private Object reconcilePick(Object input) throws Exception {
        AttachmentRuntime host = runtime();
        if (!(input instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        Map<?, ?> args = (Map<?, ?>) input;
        Object requestValue = args.get("requestId");
        if (!(requestValue instanceof String)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        String requestID = (String) requestValue;
        HostLease.Scope expected = scope(args.get("expectedHost"));
        ReceiptOwner receipt;
        synchronized (lock) {
            receipt = receipts.get(requestID);
        }
        if (receipt != null) {
            if (!receipt.host.equals(expected)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            return receipt.operation.reconcile.reconcile();
        }
        AttachmentReceiptJournal.Record saved = null;
        for (AttachmentReceiptJournal.Record record : journal.records()) {
            if (record.requestID.equals(requestID)) {
                saved = record;
                break;
            }
        }
        if (saved == null) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.UNKNOWN);
        AttachmentRuntime.Operation restored = host.restoreOperation(saved, expected, journal);
        Map<String, Object> descriptor = restored.reconcile.reconcile();
        if (descriptor != null) {
            // Retain only exact local disposal after a committed cold GET.
            synchronized (lock) {
                recovered.put(requestID, new RecoveredAcknowledgement(expected, restored.acknowledge));
            }
        }
        return descriptor;
    }

    private void acknowledgePick(Object input) throws Exception {
        if (!(input instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        Map<?, ?> args = (Map<?, ?>) input;
        Object requestValue = args.get("requestId");
        if (!(requestValue instanceof String)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        String requestID = (String) requestValue;
        HostLease.Scope expected = scope(args.get("expectedHost"));
        synchronized (lock) {
            for (Admission prior : confirmedAdmissions) {
                if (!prior.requestID.equals(requestID)) continue;
                if (!prior.host.equals(expected) || !prior.descriptor.equals(args.get("descriptor"))) {
                    throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
                }
                return;
            }
        }
        ReceiptOwner receipt;
        RecoveredAcknowledgement recovery;
        synchronized (lock) {
            receipt = receipts.get(requestID);
            recovery = recovered.get(requestID);
        }
        if (receipt != null) {
            if (!receipt.host.equals(expected)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            receipt.operation.acknowledge.acknowledge(args.get("descriptor"));
            synchronized (lock) {
                receipts.remove(requestID);
            }
        } else if (recovery != null) {
            if (!recovery.host.equals(expected)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
            recovery.acknowledge.acknowledge(args.get("descriptor"));
            synchronized (lock) {
                recovered.remove(requestID);
            }
        } else {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.UNKNOWN);
        }
        Object descriptor = args.get("descriptor");
        if (!(descriptor instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        @SuppressWarnings("unchecked")
        Map<String, Object> value = (Map<String, Object>) descriptor;
        synchronized (lock) {
            confirmedAdmissions.add(new Admission(requestID, expected, value));
            if (confirmedAdmissions.size() > MAX_RECEIPTS) confirmedAdmissions.remove(0);
        }
    }

    private void cancelSession() {
        Session current;
        synchronized (lock) {
            current = session;
        }
        if (current == null) return;
        current.cancelled = true;
        current.picked.completeExceptionally(new Cancelled());
    }

    private void cancelExact(String requestID, HostLease.Scope expected) {
        Session current;
        synchronized (lock) {
            current = session;
        }
        if (current == null || !current.requestID.equals(requestID) || !current.expected.equals(expected)) return;
        cancelSession();
    }

    private void retireReceipt(String requestID) throws Exception {
        ReceiptOwner receipt;
        synchronized (lock) {
            receipt = receipts.remove(requestID);
        }
        if (receipt == null) return;
        receipt.operation.retire.retire();
        confirmRetirement(requestID);
    }

    private void confirmRetirement(String requestID) {
        synchronized (lock) {
            confirmedRetirements.removeIf(value -> value.equals(requestID));
            confirmedRetirements.add(requestID);
            if (confirmedRetirements.size() > MAX_RECEIPTS) confirmedRetirements.remove(0);
        }
    }

    private HostLease.Scope scope(Object value) throws AttachmentUploadPolicy.Failure {
        if (!(value instanceof Map)) throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        Map<?, ?> data = (Map<?, ?>) value;
        Object hostID = data.get("hostID");
        Object lease = data.get("lease");
        if (!(hostID instanceof String) || ((String) hostID).isEmpty()
            || AttachmentUploadPolicy.utf8((String) hostID).length > 512) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        }
        if (!(lease instanceof String) || ((String) lease).isEmpty()) {
            throw new AttachmentUploadPolicy.Failure(AttachmentUploadPolicy.Failure.INVALID);
        }
        return new HostLease.Scope((String) hostID, (String) lease);
    }

    private static Map<String, Object> publicScope(HostLease.Scope scope) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("hostID", scope.hostID);
        value.put("lease", scope.lease);
        return value;
    }

    private static boolean hasControl(String value) {
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            if (character < 0x20 || character == 0x7f) return true;
        }
        return false;
    }

    private static final class NativeAttachment {
        final byte[] data;
        final String name;
        final String mime;

        NativeAttachment(byte[] data, String name, String mime) {
            this.data = data;
            this.name = name;
            this.mime = mime;
        }
    }

    /** No-follow regular file only: directories, empty files and >25 MiB are refused. */
    private NativeAttachment read(Uri uri, int maxBytes) throws Exception {
        ContentResolver resolver = activity.getContentResolver();
        String mime = resolver.getType(uri);
        String name = null;
        long declared = -1;
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex);
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) declared = cursor.getLong(sizeIndex);
            }
        }
        if ("vnd.android.document/directory".equals(mime)) throw new Failure("不支持目录或符号链接，请选择单个文件");
        int maxMiB = maxBytes / (1024 * 1024);
        if (declared == 0 || declared > maxBytes || declared < -1) throw new Failure("附件须为非空文件，且不超过 " + maxMiB + " MiB");
        byte[] data = new byte[Math.max(64 * 1024, declared > 0 ? (int) declared : 64 * 1024)];
        int read = 0;
        try (InputStream input = resolver.openInputStream(uri)) {
            if (input == null) throw new Failure("无法读取附件，请重新选择文件");
            while (true) {
                if (read == data.length) {
                    if (read == maxBytes) {
                        if (input.read() != -1) throw new Failure("附件超过 " + maxMiB + " MiB 限制");
                        break;
                    }
                    data = Arrays.copyOf(data, Math.min(maxBytes + 1, Math.max(read + 64 * 1024, read * 2)));
                }
                int step = input.read(data, read, Math.min(data.length - read, maxBytes + 1 - read));
                if (step < 0) break;
                read += step;
                if (read > maxBytes) throw new Failure("附件超过 " + maxMiB + " MiB 限制");
            }
        }
        if (read == 0) throw new Failure("附件为空");
        if (declared > 0 && read != declared) throw new Failure("无法读取附件，请重新选择文件");
        String filename = name == null ? "attachment" : name;
        int separator = Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\'));
        if (separator >= 0) filename = filename.substring(separator + 1);
        if (filename.isEmpty() || AttachmentUploadPolicy.utf8(filename).length > 1024 || hasControl(filename)) {
            throw new Failure("无效的附件文件名");
        }
        if (filename.contains("..")) throw new Failure("无效的附件文件名");
        if (mime == null) {
            int dot = filename.lastIndexOf('.');
            mime = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(filename.substring(dot + 1).toLowerCase(java.util.Locale.ROOT));
        }
        if (mime == null) mime = "application/octet-stream";
        return new NativeAttachment(Arrays.copyOf(data, read), filename, mime);
    }
}
