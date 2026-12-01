package com.yee94.yuri.nsh;

import android.media.MediaDataSource;
import java.io.IOException;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;

/** The player sees only bounded bytes from the captured Host lease. */
final class ResourceMediaSource {
    static final int CHUNK_SIZE = 1024 * 1024;
    final HostLease transport;
    final String path;
    final long size;
    final String mime;
    private final String etag;

    private ResourceMediaSource(HostLease transport, String path, long size, HostLease.RawResponse head) throws IOException {
        this.transport = transport;
        this.path = path;
        this.size = size;
        this.mime = head.mime;
        this.etag = head.header("etag");
        validate(head, 0, 0);
        String kind = ResourceMediaPolicy.kind(path, mime, false, false);
        if ((!kind.equals("audio") && !kind.equals("video")) || mime.toLowerCase(java.util.Locale.ROOT).startsWith("text/html")) {
            throw new IOException("Invalid media type");
        }
    }

    static ResourceMediaSource open(HostLease transport, String path, long size) throws IOException {
        if (size <= 0 || !transport.isCurrent()) throw new IOException("Invalid media source");
        return new ResourceMediaSource(transport, path, size, await(transport.readMediaRange(path, 0, 0)));
    }

    private byte[] validate(HostLease.RawResponse response, long start, long end) throws IOException {
        if (!transport.isCurrent() || response.status != 206 || response.data.length != end - start + 1
                || !("bytes " + start + "-" + end + "/" + size).equals(response.header("content-range"))
                || !mime.equals(response.mime) || !Objects.equals(etag, response.header("etag"))) {
            throw new IOException("Invalid media range");
        }
        return response.data;
    }

    private static HostLease.RawResponse await(CompletableFuture<HostLease.RawResponse> request) throws IOException {
        try {
            return request.get();
        } catch (InterruptedException interrupted) {
            request.cancel(true);
            Thread.currentThread().interrupt();
            throw new IOException(interrupted);
        } catch (ExecutionException | java.util.concurrent.CancellationException failure) {
            throw new IOException(failure);
        }
    }

    Reader reader() { return new Reader(); }

    final class Reader extends MediaDataSource {
        private volatile boolean closed;
        private volatile CompletableFuture<HostLease.RawResponse> pending;
        private long chunkStart = -1;
        private byte[] chunk;
        IOException failure;

        @Override public long getSize() { return size; }

        @Override public synchronized int readAt(long position, byte[] buffer, int offset, int count) throws IOException {
            if (closed || !transport.isCurrent() || position < 0) throw new IOException("Media source closed");
            if (count == 0) return 0;
            if (position >= size) return -1;
            long start = position - position % CHUNK_SIZE;
            if (start != chunkStart) {
                long end = start + Math.min(CHUNK_SIZE, size - start) - 1;
                CompletableFuture<HostLease.RawResponse> request = transport.readMediaRange(path, start, end);
                pending = request;
                try {
                    if (closed) request.cancel(true);
                    chunk = validate(await(request), start, end);
                    chunkStart = start;
                } catch (IOException error) {
                    failure = error;
                    throw error;
                } finally {
                    pending = null;
                }
            }
            if (closed || !transport.isCurrent()) throw new IOException("Media source closed");
            int within = (int) (position - start);
            int length = Math.min(count, chunk.length - within);
            System.arraycopy(chunk, within, buffer, offset, length);
            return length;
        }

        @Override public void close() {
            closed = true;
            CompletableFuture<?> request = pending;
            if (request != null) request.cancel(true);
        }
    }
}
