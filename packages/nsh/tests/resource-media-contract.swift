import Foundation

@main struct ResourceMediaContract {
    static func main() {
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
        require(ResourceMediaPolicy.kind(path: "/fixture/file.pdf", binary: true) == "pdf", "PDF")
        require(ResourceMediaPolicy.kind(path: "/fixture/mp4") == "text", "no extension")
        require(ResourceMediaPolicy.kind(path: "/fixture/.mp4") == "text", "hidden name has no extension")
        require(ResourceMediaPolicy.kind(path: "/fixture/file.bin", containsNull: true) == "binary", "binary")
        require(ResourceMediaPolicy.binaryLimit == 26_214_400 && ResourceMediaPolicy.textLimit == 1_000_000, "unchanged bounded limits")
        require(ResourceMediaPolicy.kind(path: "/fixture/image.SVG", binary: true) == "svg", "SVG extension")
        require(ResourceMediaPolicy.kind(path: "/fixture/opaque", mime: "image/svg+xml") == "svg", "SVG MIME")
        let scope = RuntimeHostScope(hostID: "fixture", lease: UUID())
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
        print("Resource media Foundation contract passed")
    }
}
