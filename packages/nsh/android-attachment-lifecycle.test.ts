import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';

const directory = path.dirname(fileURLToPath(import.meta.url));

test('production Android attachment picker reopens after runtime invalidation and cancels without upload', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nsh-attachment-lifecycle-'));
  const stubs: Record<string, string> = {
    'android/app/Activity.java': `package android.app;
      public class Activity {
        public static final int RESULT_OK = -1;
        public final java.io.File folder; public Runnable onPick; public int launches; public android.content.Intent lastIntent;
        public Activity(java.io.File folder) { this.folder = folder; }
        public java.io.File getFilesDir() { return folder; }
        public String getPackageName() { return "fixture"; }
        public android.content.ContentResolver getContentResolver() { return new android.content.ContentResolver(); }
        public void startActivityForResult(android.content.Intent intent, int request) { launches++; lastIntent = intent; onPick.run(); }
      }`,
    'android/content/Intent.java': `package android.content;
      public class Intent {
        public static final String ACTION_OPEN_DOCUMENT="open", CATEGORY_OPENABLE="openable";
        public static final String EXTRA_ALLOW_MULTIPLE="multiple", EXTRA_MIME_TYPES="mimeTypes";
        public static final int FLAG_GRANT_READ_URI_PERMISSION=1;
        public android.net.Uri data;
        public ClipData clip;
        public boolean allowMultiple;
        public Intent(String action) {} public Intent addCategory(String value) { return this; }
        public Intent setType(String value) { return this; } public Intent addFlags(int value) { return this; }
        public android.net.Uri getData() { return data; }
        public ClipData getClipData() { return clip; }
        public Intent putExtra(String key, boolean value) { if (EXTRA_ALLOW_MULTIPLE.equals(key)) allowMultiple = value; return this; }
        public Intent putExtra(String key, String[] value) { return this; }
      }`,
    'android/content/ClipData.java': `package android.content;
      public class ClipData {
        public final android.net.Uri[] uris;
        public ClipData() { this(new android.net.Uri[] { new android.net.Uri(), new android.net.Uri() }); }
        public ClipData(android.net.Uri... uris) { this.uris = uris; }
        public int getItemCount() { return uris.length; }
        public Item getItemAt(int index) { return new Item(uris[index]); }
        public static class Item {
          final android.net.Uri uri;
          public Item(android.net.Uri uri) { this.uri = uri; }
          public android.net.Uri getUri() { return uri; }
        }
      }`,
    'android/net/Uri.java': `package android.net;
      public class Uri {
        public final boolean unreadable;
        public Uri() { this(false); }
        public Uri(boolean unreadable) { this.unreadable = unreadable; }
      }`,
    'android/content/ContentResolver.java': `package android.content;
      public class ContentResolver {
        public String getType(android.net.Uri uri) { return "text/plain"; }
        public android.database.Cursor query(android.net.Uri uri, String[] projection, String selection, String[] args, String sort) { return null; }
        public java.io.InputStream openInputStream(android.net.Uri uri) { return uri != null && uri.unreadable ? null : new java.io.ByteArrayInputStream("fixture".getBytes(java.nio.charset.StandardCharsets.UTF_8)); }
      }`,
    'android/util/Log.java': 'package android.util; public class Log { public static int w(String tag, String message, Throwable error) { return 0; } }',
    'android/util/Base64.java': 'package android.util; public class Base64 { public static final int NO_WRAP=2; public static String encodeToString(byte[] data, int flags) { return java.util.Base64.getEncoder().encodeToString(data); } }',
    'com/longbridge/nsh/NshHostReply.java': `package com.longbridge.nsh;
      public interface NshHostReply { void resolve(Object value); void reject(String error); }`,
    'com/longbridge/nsh/NshView.java': `package com.longbridge.nsh;
      public class NshView {
        public interface Handler { void call(Object data, NshHostReply reply); }
        public final java.util.Map<String,Handler> handlers = new java.util.HashMap<>();
        public void handle(String name, Handler handler) { handlers.put(name, handler); }
      }`,
    'com/yee94/yuri/nsh/NativeHandlers.java': `package com.yee94.yuri.nsh;
      public class NativeHandlers {
        public interface Bridge { void install(); void invalidate(); }
        public interface Foreground { void setForeground(boolean value); }
        public interface ActivityResultSink { boolean onActivityResult(int request, int result, android.content.Intent intent); }
        public static void post(Runnable work) { work.run(); }
      }`,
    'com/yee94/yuri/nsh/HostLease.java': `package com.yee94.yuri.nsh;
      public class HostLease {
        public static class Scope {
          public final String hostID, lease;
          public Scope(String host, String lease) { this.hostID=host; this.lease=lease; }
          public boolean equals(Object value) { return value instanceof Scope && hostID.equals(((Scope)value).hostID) && lease.equals(((Scope)value).lease); }
          public int hashCode() { return hostID.hashCode() ^ lease.hashCode(); }
        }
      }`,
    'com/yee94/yuri/nsh/HostLeaseProvider.java': 'package com.yee94.yuri.nsh; public interface HostLeaseProvider {}',
    'com/yee94/yuri/nsh/Check.java': `package com.yee94.yuri.nsh;
      import java.util.*; import java.util.concurrent.*;
      public class Check {
        static class Runtime implements HostLeaseProvider, AttachmentRuntime {
          public int uploads;
          public void validateAttachmentHost(HostLease.Scope scope) {}
          public Map<String,Object> uploadPlain(HostLease.Scope scope, byte[] data, String name, String mime) {
            uploads++;
            if (!scope.hostID.equals("fixture") || !new String(data,java.nio.charset.StandardCharsets.UTF_8).equals("fixture") || !mime.equals("text/plain")) throw new AssertionError("picker descriptor mismatch");
            return Map.of("uri","file:///fixture.txt","name",name,"mime",mime);
          }
          public AttachmentRuntime.Operation contactOperation(HostLease.Scope s,String id,Integer g,String r,AttachmentReceiptJournal.DraftContext c,AttachmentReceiptJournal j) {
            return new AttachmentRuntime.Operation((d,n,m) -> Map.of(), () -> Map.of(), () -> {}, a -> {}, () -> false);
          }
          public AttachmentRuntime.Operation restoreOperation(AttachmentReceiptJournal.Record r,HostLease.Scope s,AttachmentReceiptJournal j) { throw new AssertionError(); }
        }
        static Object pick(com.longbridge.nsh.NshView view) throws Exception { return pick(view, "files"); }
        static Object pick(com.longbridge.nsh.NshView view, String kind) throws Exception {
          return call(view,"runtime.pickAttachment",Map.of("kind",kind,"requestId",UUID.randomUUID().toString(),"expectedHost",Map.of("hostID","fixture","lease","lease")));
        }
        static String reject(com.longbridge.nsh.NshView view, String handler, Map<String,Object> input) throws Exception {
          CompletableFuture<String> done = new CompletableFuture<>();
          view.handlers.get(handler).call(input,new com.longbridge.nsh.NshHostReply() {
            public void resolve(Object value) { done.completeExceptionally(new AssertionError("expected rejection, got " + value)); }
            public void reject(String error) { done.complete(error); }
          });
          return done.get(2,TimeUnit.SECONDS);
        }
        static Object call(com.longbridge.nsh.NshView view, String handler, Map<String,Object> input) throws Exception {
          CompletableFuture<Object> done = new CompletableFuture<>();
          view.handlers.get(handler).call(input,new com.longbridge.nsh.NshHostReply() {
            public void resolve(Object value) { done.complete(value); }
            public void reject(String error) { done.completeExceptionally(new AssertionError(error)); }
          });
          return done.get(2,TimeUnit.SECONDS);
        }
        public static void main(String[] args) throws Exception {
          android.app.Activity activity = new android.app.Activity(new java.io.File(args[0]));
          com.longbridge.nsh.NshView view = new com.longbridge.nsh.NshView();
          Runtime runtime = new Runtime();
          AttachmentBridge bridge = new AttachmentBridge(activity,runtime,view);
          activity.onPick = () -> bridge.onActivityResult(0x5101,0,null);
          bridge.install(); if (pick(view) != null) throw new AssertionError("cancel must resolve null");
          bridge.invalidate(); bridge.setForeground(true); if (pick(view) != null) throw new AssertionError("cancel must resolve null");
          bridge.invalidate(); bridge.setForeground(true); if (pick(view) != null) throw new AssertionError("cancel must resolve null");
          if (activity.launches != 3) throw new AssertionError("picker did not reopen: " + activity.launches);
          if (runtime.uploads != 0) throw new AssertionError("cancelled picker uploaded");
          activity.onPick = () -> {
            android.content.Intent result = new android.content.Intent("result"); result.data = new android.net.Uri();
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          if (!(pick(view) instanceof Map<?,?> file) || runtime.uploads != 0 || !file.get("uri").toString().startsWith("local-attachment:")) throw new AssertionError("select must stage on device");
          call(view,"runtime.uploadStagedAttachment",Map.of("uri",file.get("uri"),"name",file.get("name"),"mime",file.get("mime"),"expectedHost",Map.of("hostID","fixture","lease","lease")));
          if (runtime.uploads != 1) throw new AssertionError("send must upload once");
          activity.onPick = () -> { bridge.invalidate(); bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,new android.content.Intent("stale")); };
          if (pick(view) != null || runtime.uploads != 1) throw new AssertionError("retired selection uploaded");
          bridge.setForeground(true);
          activity.onPick = () -> {
            android.content.Intent result = new android.content.Intent("result"); result.clip = new android.content.ClipData();
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          if (!((pick(view, "images")) instanceof List<?> batch) || batch.size() != 2 || runtime.uploads != 1 || !activity.lastIntent.allowMultiple) throw new AssertionError("photo batch must stage without uploading");
          activity.onPick = () -> {
            if (!activity.lastIntent.allowMultiple) throw new AssertionError("session file picker must allow multiple");
            android.content.Intent result = new android.content.Intent("result"); result.clip = new android.content.ClipData();
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          if (!((pick(view, "files")) instanceof List<?> fileBatch) || fileBatch.size() != 2 || runtime.uploads != 1) throw new AssertionError("file batch must stage without uploading");
          activity.onPick = () -> {
            android.content.Intent result = new android.content.Intent("result");
            result.clip = new android.content.ClipData(new android.net.Uri(), new android.net.Uri(true));
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          if (!((pick(view, "files")) instanceof Map<?,?> partial) || !Boolean.TRUE.equals(partial.get("incomplete")) || !(partial.get("attachments") instanceof List<?> partialFiles) || partialFiles.size() != 1) throw new AssertionError("partial file batch must keep succeeded files");
          activity.onPick = () -> {
            android.content.Intent result = new android.content.Intent("result");
            result.clip = new android.content.ClipData(new android.net.Uri[0]);
            result.data = new android.net.Uri();
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          if (!(pick(view, "files") instanceof Map<?,?> fallbackFile) || !fallbackFile.get("uri").toString().startsWith("local-attachment:")) throw new AssertionError("empty clip must fall back to intent data");
          activity.onPick = () -> {
            android.net.Uri[] eleven = new android.net.Uri[11];
            Arrays.fill(eleven, new android.net.Uri());
            android.content.Intent result = new android.content.Intent("result"); result.clip = new android.content.ClipData(eleven);
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          Object truncatedObj = call(view,"runtime.pickAttachment",Map.of("kind","files","requestId",UUID.randomUUID().toString(),"expectedHost",Map.of("hostID","fixture","lease","lease")));
          if (!(truncatedObj instanceof Map<?,?> truncated) || !Boolean.TRUE.equals(truncated.get("truncated")) || !(truncated.get("attachments") instanceof List<?> truncatedFiles) || truncatedFiles.size() != 10) throw new AssertionError("over-limit files must truncate to 10 with truncated flag: " + truncatedObj);
          activity.onPick = () -> {
            android.net.Uri[] five = new android.net.Uri[5];
            Arrays.fill(five, new android.net.Uri());
            android.content.Intent result = new android.content.Intent("result"); result.clip = new android.content.ClipData(five);
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          Object cappedObj = call(view,"runtime.pickAttachment",Map.of("kind","files","requestId",UUID.randomUUID().toString(),"expectedHost",Map.of("hostID","fixture","lease","lease"),"maxCount",2));
          if (!(cappedObj instanceof Map<?,?> capped) || !Boolean.TRUE.equals(capped.get("truncated")) || !(capped.get("attachments") instanceof List<?> cappedFiles) || cappedFiles.size() != 2) throw new AssertionError("custom maxCount must truncate to 2: " + cappedObj);
          activity.onPick = () -> {
            if (activity.lastIntent.allowMultiple) throw new AssertionError("maxCount=1 must disable multi-select");
            bridge.onActivityResult(0x5101,0,null);
          };
          if (call(view,"runtime.pickAttachment",Map.of("kind","files","requestId",UUID.randomUUID().toString(),"expectedHost",Map.of("hostID","fixture","lease","lease"),"maxCount",1)) != null) throw new AssertionError("cancelled single-slot pick must resolve null");
          activity.onPick = () -> {
            if (activity.lastIntent.allowMultiple) throw new AssertionError("assistant file picker must stay single-select");
            bridge.onActivityResult(0x5101,0,null);
          };
          if (call(view,"runtime.pickAttachment",Map.of("kind","files","requestId",UUID.randomUUID().toString(),"expectedHost",Map.of("hostID","fixture","lease","lease"),"assistantID","bot","contactGeneration",1,"draftIdentity","draft","draftRevision",1,"pageOperation","page_1")) != null) throw new AssertionError("cancelled assistant pick must resolve null");
          activity.onPick = () -> {
            if (activity.lastIntent.allowMultiple) throw new AssertionError("icon picker must stay single-select");
            if (!ForegroundHold.held()) throw new AssertionError("icon picker must preserve the foreground lease");
            bridge.onActivityResult(0x5101,0,null);
          };
          if (pick(view, "project-icon") != null || ForegroundHold.held()) throw new AssertionError("icon cancellation must release the hold");
          activity.onPick = () -> {
            if (!ForegroundHold.held()) throw new AssertionError("icon picker must preserve the foreground lease");
            android.content.Intent result = new android.content.Intent("result"); result.data = new android.net.Uri();
            bridge.onActivityResult(0x5101,android.app.Activity.RESULT_OK,result);
          };
          if (!(pick(view, "project-icon") instanceof Map<?,?> icon) || !"Zml4dHVyZQ==".equals(icon.get("base64")) || icon.get("uri") != null || runtime.uploads != 1) throw new AssertionError("icon must return only selected bytes and metadata");
          if (ForegroundHold.held()) throw new AssertionError("picker hold leaked");
          System.out.println("picker reopening, cancelled/stale selections, exact file upload and hold cleanup passed");
        }
      }`,
  };
  try {
    const sources = Object.entries(stubs).map(([file, source]) => {
      const filename = path.join(root, file); mkdirSync(path.dirname(filename), { recursive: true }); writeFileSync(filename, source); return filename;
    });
    const sdk = process.env.ANDROID_HOME ?? '/opt/homebrew/share/android-commandlinetools';
    const jar = path.join(sdk, 'platforms/android-35/android.jar');
    const production = ['AttachmentBridge', 'AttachmentRuntime', 'AttachmentReceiptJournal', 'AttachmentUploadPolicy', 'NativeHandlersJson', 'ForegroundHold'];
    sources.push(...production.map(name => path.join(directory, 'android/src/com/yee94/yuri/nsh', name + '.java')));
    const compiled = path.join(root, 'classes');
    const build = spawnSync('javac', ['--release', '17', '-cp', jar, '-d', compiled, ...sources], { encoding: 'utf8', timeout: 20000 });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    const result = spawnSync('java', ['-cp', [compiled, jar].join(path.delimiter), 'com.yee94.yuri.nsh.Check', root], { encoding: 'utf8', timeout: 10000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 40000);
