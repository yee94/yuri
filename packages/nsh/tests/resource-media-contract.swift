import Foundation

@main struct ResourceMediaContract {
    @MainActor static func main() async throws {
        func require(_ value: Bool, _ label: String) { precondition(value, label) }
        for ext in ["mp4", "m4v", "webm", "mov", "ogv", "ogg"] {
            require(ResourceMediaPolicy.kind(path: "/fixture/CLIP.\(ext.uppercased())", mime: "application/octet-stream", binary: true, containsNull: true) == "video", "Web video: \(ext)")
        }
        for ext in ["mp3", "m4a", "aac", "wav", "wave", "aif", "aiff", "caf", "flac", "oga", "opus"] {
            require(ResourceMediaPolicy.kind(path: "/fixture/sound.\(ext)", binary: true) == "audio", "audio: \(ext)")
        }
        require(ResourceMediaPolicy.kind(path: "/fixture/opaque", mime: " Video/MP4; codecs=avc1 ") == "video", "MIME video")
        require(ResourceMediaPolicy.kind(path: "/fixture/opaque", mime: "audio/mpeg") == "audio", "MIME audio")
        require(ResourceMediaPolicy.kind(path: "/fixture/sound.ogg", mime: "audio/ogg") == "audio", "ambiguous Ogg")
        for ext in ["m3u", "m3u8", "pls", "mpd"] {
            require(ResourceMediaPolicy.kind(path: "/fixture/list.\(ext)", mime: "video/mp4") == "binary", "reject playlist: \(ext)")
        }
        for mime in ["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl", "application/dash+xml"] {
            require(ResourceMediaPolicy.kind(path: "/fixture/list.mp4", mime: mime) == "binary", "reject manifest MIME")
        }
        require(ResourceMediaPolicy.kind(path: "/fixture/image.PNG", binary: true) == "image", "image")
        require(ResourceMediaPolicy.kind(path: "/fixture/opaque", mime: "image/jpeg; charset=binary") == "image", "MIME image")
        require(ResourceMediaPolicy.kind(path: "/fixture/opaque", mime: "image/webp") == "image", "MIME webp")
        require(ResourceMediaPolicy.prefersPhotoLibrarySave(kind: "image"), "image saves to photo library")
        require(ResourceMediaPolicy.prefersPhotoLibrarySave(kind: "video"), "video saves to photo library when compatible")
        for nonPhoto in ["audio", "svg", "pdf", "text", "binary"] {
            require(!ResourceMediaPolicy.prefersPhotoLibrarySave(kind: nonPhoto), "non-photo uses document picker: \(nonPhoto)")
        }
        require(ResourceMediaPolicy.preferredPhotoFilename(name: "photo.jpg", mime: "image/png", isVideo: false) == "photo.jpg", "keep existing extension")
        require(ResourceMediaPolicy.preferredPhotoFilename(name: "photo", mime: "image/jpeg", isVideo: false) == "photo.jpg", "append image extension from MIME")
        require(ResourceMediaPolicy.preferredPhotoFilename(name: "clip", mime: "video/quicktime", isVideo: true) == "clip.mov", "append video extension from MIME")
        require(ResourceMediaPolicy.preferredPhotoFilename(name: "", mime: "", isVideo: false) == "image.png", "default image filename")
        require(ResourceMediaPolicy.kind(path: "/fixture/file.pdf", binary: true) == "pdf", "PDF")
        require(ResourceMediaPolicy.kind(path: "/fixture/mp4") == "text", "no extension")
        require(ResourceMediaPolicy.kind(path: "/fixture/.mp4") == "text", "hidden name has no extension")
        require(ResourceMediaPolicy.kind(path: "/fixture/file.bin", containsNull: true) == "binary", "binary")
        require(ResourceMediaPolicy.binaryLimit == 26_214_400 && ResourceMediaPolicy.textLimit == 1_000_000, "unchanged bounded limits")
        require(ResourceMediaPolicy.readLimit(filePath: "/fixture/page.HTM", kind: "text") == 8 * 1024 * 1024, "HTML uses the native preview limit")
        require(ResourceMediaPolicy.readLimit(filePath: "/fixture/readme.txt", kind: "text") == 1_000_000, "plain text keeps its source limit")
        require(ResourceMediaPolicy.readLimit(filePath: nil, kind: "text") == 1_000_000, "attachments keep their source limit")
        require(ResourceMediaPolicy.kind(path: "/fixture/image.SVG", binary: true) == "svg", "SVG extension")
        require(ResourceMediaPolicy.kind(path: "/fixture/opaque", mime: "image/svg+xml") == "svg", "SVG MIME")
        let scope = RuntimeHostScope(hostID: "fixture", lease: UUID())
        let drivePath = "C:/Temp/image 1.png"
        let driveRead = try! ResourceReadRequest(["path": drivePath, "expectedHost": scope.publicValue])
        require(driveRead.path == drivePath, "Windows host path")
        for invalid in ["C:image.png", "C:/../image.png", "https://example.invalid/image.png"] {
            require((try? ResourceReadRequest(["path": invalid, "expectedHost": scope.publicValue])) == nil, "invalid host path")
        }
        let source: [String: Any] = ["kind": "projectIcon", "projectID": "é #?", "updatedAt": 123]
        let request = try! ResourceReadRequest(["source": source, "expectedHost": scope.publicValue])
        require(request.projectIcon?.route == "/api/projects/%C3%A9%20%23%3F/icon?v=123" && request.path == nil, "project icon route")
        for invalid in ["https://example.invalid/icon", "../a", "%2F", "..", " id", "bad\n"] {
            let edit = source.merging(["projectID": invalid]) { _, new in new }
            require((try? ProjectIconResource(edit)) == nil, "project icon path rejected: \(invalid)")
        }
        require((try? ProjectIconResource(source.merging(["updatedAt": true]) { _, new in new })) == nil, "project icon boolean version")
        require((try? ResourceReadRequest(["source": source, "path": "/elsewhere", "expectedHost": scope.publicValue])) == nil, "project icon path override")
        let data = Data([1, 2, 3])
        require((try? ProjectIconResource.imageSource(status: 200, mime: "image/svg+xml; charset=utf-8", data: data)) == "data:image/svg+xml;base64,AQID", "project icon SVG")
        require((try? ProjectIconResource.imageSource(status: 200, mime: "text/html", data: data)) == nil, "project icon HTML response")
        require((try? ProjectIconResource.imageSource(status: 302, mime: "image/png", data: data)) == nil, "project icon redirect response")
        require((try? ProjectIconResource.imageSource(status: 200, mime: "image/png", data: Data(count: ProjectIconResource.limit + 1))) == nil, "project icon byte cap")
        let size: Int64 = 27 * 1024 * 1024 + 19
        var binaryReads = 0
        let apk = try await ResourceMediaSource.open(path: "/fixture/build.apk", size: size, binary: true) { _, start, end in
            binaryReads += 1
            return (206, "application/octet-stream", "bytes \(start)-\(end)/\(size)", "apk", Data(count: Int(end - start + 1)))
        }
        require(binaryReads == 1, "binary preview only probes the file")
        var downloaded: Int64 = 0
        while downloaded < size {
            let chunk = try await apk.bytes(at: downloaded)
            downloaded += Int64(chunk.count)
        }
        require(downloaded == size && binaryReads == 29, "bounded binary download including final partial chunk")
        var reads: [String] = []
        var changed = false
        let media = try await ResourceMediaSource.open(path: "/fixture/clip.mp4", size: size) { path, start, end in
            require(path == "/fixture/clip.mp4", "preserves the original media path")
            reads.append("\(start)-\(end)")
            return (206, "video/mp4", "bytes \(start)-\(end)/\(size)", changed ? "second" : "first", Data(repeating: 3, count: Int(end - start + 1)))
        }
        let tail = try await media.bytes(at: size - 19)
        require(reads == ["0-0", "\(size - 19)-\(size - 1)"] && tail.count == 19, "one-byte probe and bounded seek at EOF")
        changed = true
        do {
            _ = try await media.bytes(at: 0)
            fatalError("a replacement file must not be mixed into the original media")
        } catch RuntimeHostScopeFailure.invalid {}
        print("Resource media Foundation contract passed")
    }
}
