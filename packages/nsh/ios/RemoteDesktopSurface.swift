import UIKit
import AVFoundation
import CoreMedia
import CoreVideo
import ImageIO
import NativeShell

@MainActor enum RemoteDesktopSurface {
    /// Registers the native zero-copy video/JPEG surface `yuri.remoteDesktop.surface`.
    /// The view only receives decoded/elementary frames pushed from `RemoteDesktopBridge`;
    /// it holds no transport, credentials, or JS byte-copy path.
    static func install(on surface: NshAppView) {
        surface.register(component: "yuri.remoteDesktop.surface") { context in
            RemoteDesktopSurfaceComponent(emit: { name, body in context.emit(name, body) })
        }
    }
}

@MainActor final class RemoteDesktopSurfaceRegistry {
    static let shared = RemoteDesktopSurfaceRegistry()

    private final class WeakSurface {
        weak var view: RemoteDesktopSurfaceView?
        init(_ view: RemoteDesktopSurfaceView) { self.view = view }
    }

    private var surfaces: [String: WeakSurface] = [:]
    private var keyframeHandlers: [String: () -> Void] = [:]
    private var bindHandlers: [String: () -> Void] = [:]

    private init() {}

    func register(owner: String, view: RemoteDesktopSurfaceView) {
        surfaces[owner] = WeakSurface(view)
        bindHandlers[owner]?()
    }

    func prune(owner: String) {
        if let existing = surfaces[owner], existing.view == nil {
            surfaces.removeValue(forKey: owner)
        }
    }

    func unregister(owner: String, view: RemoteDesktopSurfaceView) {
        if let existing = surfaces[owner], existing.view == nil || existing.view === view {
            surfaces.removeValue(forKey: owner)
        }
    }

    func hasSurface(for owner: String) -> Bool {
        if let view = surfaces[owner]?.view {
            return view.isActive
        }
        surfaces.removeValue(forKey: owner)
        return false
    }

    func setSessionHandlers(
        for owner: String,
        onBind: (() -> Void)?,
        onRequestKeyframe: (() -> Void)?
    ) {
        if let onBind { bindHandlers[owner] = onBind } else { bindHandlers.removeValue(forKey: owner) }
        if let onRequestKeyframe { keyframeHandlers[owner] = onRequestKeyframe } else { keyframeHandlers.removeValue(forKey: owner) }
    }

    func requestKeyframe(for owner: String) {
        keyframeHandlers[owner]?()
    }

    @discardableResult
    func deliverVideoFrame(
        owner: String,
        codec: UInt8,
        flags: UInt8,
        width: Int,
        height: Int,
        seq: UInt32,
        payload: Data
    ) -> Bool {
        guard let view = surfaces[owner]?.view else {
            surfaces.removeValue(forKey: owner)
            return false
        }
        return view.deliverVideoFrame(codec: codec, flags: flags, width: width, height: height, seq: seq, payload: payload)
    }

    @discardableResult
    func deliverJpegFrame(owner: String, data: Data, width: Int, height: Int) -> Bool {
        guard let view = surfaces[owner]?.view else {
            surfaces.removeValue(forKey: owner)
            return false
        }
        return view.deliverJpegFrame(data: data, width: width, height: height)
    }

    func clear(owner: String) {
        surfaces[owner]?.view?.resetPresentation()
    }
}

@MainActor private final class RemoteDesktopSurfaceComponent: NshComponent {
    private let surfaceView: RemoteDesktopSurfaceView
    var view: UIView { surfaceView }

    init(emit: @escaping (String, [String: Any]) -> Void) {
        surfaceView = RemoteDesktopSurfaceView(emit: emit)
    }

    func setProp(_ name: String, _ value: Any?) {
        switch name {
        case "owner":
            surfaceView.setOwner(value as? String)
        case "active":
            if let flag = Self.boolean(value) {
                surfaceView.setActive(flag)
            }
        default:
            break
        }
    }

    private static func boolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
}

@MainActor final class RemoteDesktopSurfaceView: UIView {
    private let emit: (String, [String: Any]) -> Void
    private let displayLayer = AVSampleBufferDisplayLayer()
    private let imageView = UIImageView()

    private var owner: String?
    private(set) var isActive = true
    private var generation: UInt64 = 0

    // H.264 / HEVC decoder state
    private var activeCodec: UInt8 = 0
    private var formatDescription: CMVideoFormatDescription?
    private var cachedVPS: Data?
    private var cachedSPS: Data?
    private var cachedPPS: Data?
    private var waitingForKeyframe = true
    private var lastKeyframeRequestAt: TimeInterval = 0

    // Presentation metadata state
    private var lastReportedWidth = 0
    private var lastReportedHeight = 0
    private var reportedFirstFrame = false
    private var jpegTask: Task<Void, Never>?

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
        super.init(frame: .zero)
        backgroundColor = .clear
        clipsToBounds = true
        isUserInteractionEnabled = false

        displayLayer.videoGravity = .resizeAspect
        displayLayer.backgroundColor = UIColor.clear.cgColor
        displayLayer.isHidden = true
        layer.addSublayer(displayLayer)

        imageView.contentMode = .scaleAspectFit
        imageView.backgroundColor = .clear
        imageView.isUserInteractionEnabled = false
        imageView.isHidden = true
        addSubview(imageView)

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        jpegTask?.cancel()
        if let currentOwner = owner {
            Task { @MainActor in
                RemoteDesktopSurfaceRegistry.shared.prune(owner: currentOwner)
            }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        displayLayer.frame = bounds
        CATransaction.commit()
        imageView.frame = bounds
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            flushDisplayLayer(removeImage: false)
            waitingForKeyframe = true
        } else if isActive, let owner {
            RemoteDesktopSurfaceRegistry.shared.register(owner: owner, view: self)
            requestKeyframeIfNeeded(force: true)
        }
    }

    @objc private func handleWillEnterForeground() {
        guard isActive else { return }
        flushDisplayLayer(removeImage: false)
        waitingForKeyframe = true
        requestKeyframeIfNeeded(force: true)
    }

    func setOwner(_ nextOwner: String?) {
        let normalized = (nextOwner?.isEmpty == false) ? nextOwner : nil
        guard normalized != owner else { return }
        if let previous = owner {
            RemoteDesktopSurfaceRegistry.shared.unregister(owner: previous, view: self)
        }
        owner = normalized
        resetPresentation()
        if let normalized, isActive {
            RemoteDesktopSurfaceRegistry.shared.register(owner: normalized, view: self)
        }
    }

    func setActive(_ active: Bool) {
        guard isActive != active else { return }
        isActive = active
        if !active {
            flushDisplayLayer(removeImage: true)
            clearDecoderState()
            jpegTask?.cancel()
            jpegTask = nil
            imageView.image = nil
            imageView.isHidden = true
            displayLayer.isHidden = true
            reportedFirstFrame = false
        } else if let owner {
            waitingForKeyframe = true
            RemoteDesktopSurfaceRegistry.shared.register(owner: owner, view: self)
            requestKeyframeIfNeeded(force: true)
        }
    }

    func resetPresentation() {
        generation &+= 1
        jpegTask?.cancel()
        jpegTask = nil
        flushDisplayLayer(removeImage: true)
        clearDecoderState()
        imageView.image = nil
        imageView.isHidden = true
        displayLayer.isHidden = true
        lastReportedWidth = 0
        lastReportedHeight = 0
        reportedFirstFrame = false
    }

    func deliverVideoFrame(
        codec: UInt8,
        flags: UInt8,
        width: Int,
        height: Int,
        seq _: UInt32,
        payload: Data
    ) -> Bool {
        guard isActive, !payload.isEmpty else { return false }
        if codec == 0x03 {
            return deliverJpegFrame(data: payload, width: width, height: height)
        }
        guard codec == 0x01 || codec == 0x02 else {
            emit("error", ["code": "unsupported_codec"])
            return false
        }
        if jpegTask != nil {
            jpegTask?.cancel()
            jpegTask = nil
            generation &+= 1
        }

        if activeCodec != codec {
            flushDisplayLayer(removeImage: true)
            clearDecoderState()
            activeCodec = codec
        }

        if layerNeedsFlush() {
            flushDisplayLayer(removeImage: false)
            waitingForKeyframe = true
        }

        let slices = Self.parseAnnexB(payload)
        guard !slices.isEmpty else { return false }

        if codec == 0x01 {
            return enqueueH264(slices: slices, flags: flags, width: width, height: height)
        } else {
            return enqueueHEVC(slices: slices, flags: flags, width: width, height: height)
        }
    }

    func deliverJpegFrame(data: Data, width: Int, height: Int) -> Bool {
        guard isActive, !data.isEmpty else { return false }
        let expectedGeneration = generation
        jpegTask?.cancel()
        jpegTask = Task.detached(priority: .userInitiated) { [weak self] () in
            guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let image = CGImageSourceCreateImageAtIndex(
                    source,
                    0,
                    [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
                  ) else {
                await MainActor.run { [weak self] in
                    guard let self, self.generation == expectedGeneration, self.isActive else { return }
                    self.emit("error", ["code": "decode_failed"])
                }
                return
            }
            guard !Task.isCancelled else { return }
            let resolvedWidth = width > 0 ? width : image.width
            let resolvedHeight = height > 0 ? height : image.height
            let uiImage = UIImage(cgImage: image)
            await MainActor.run { [weak self] in
                guard let self, self.generation == expectedGeneration, self.isActive else { return }
                if !self.displayLayer.isHidden {
                    self.flushDisplayLayer(removeImage: true)
                    self.displayLayer.isHidden = true
                }
                self.imageView.isHidden = false
                self.imageView.image = uiImage
                self.reportFrameDisplayed(width: resolvedWidth, height: resolvedHeight, codec: "jpeg")
            }
        }
        return true
    }

    private func enqueueH264(slices: [Data], flags: UInt8, width: Int, height: Int) -> Bool {
        var newSPS: Data?
        var newPPS: Data?
        var vclUnits: [Data] = []
        var isKeyframe = (flags & 0x01) != 0

        for nalu in slices {
            guard let first = nalu.first else { continue }
            let nalType = first & 0x1F
            switch nalType {
            case 7:
                newSPS = nalu
            case 8:
                newPPS = nalu
            case 5:
                isKeyframe = true
                vclUnits.append(nalu)
            case 1, 2, 3, 4:
                vclUnits.append(nalu)
            default:
                break
            }
        }

        if let sps = newSPS { cachedSPS = sps }
        if let pps = newPPS { cachedPPS = pps }

        let paramsChanged = (newSPS != nil || newPPS != nil)
        if formatDescription == nil || paramsChanged {
            guard let sps = cachedSPS, let pps = cachedPPS else {
                requestKeyframeIfNeeded(force: false)
                return false
            }
            if let updated = Self.makeH264FormatDescription(sps: sps, pps: pps) {
                let dimensionsChanged: Bool
                if let previous = formatDescription {
                    let prevDim = CMVideoFormatDescriptionGetDimensions(previous)
                    let nextDim = CMVideoFormatDescriptionGetDimensions(updated)
                    dimensionsChanged = prevDim.width != nextDim.width || prevDim.height != nextDim.height
                } else {
                    dimensionsChanged = false
                }
                formatDescription = updated
                if dimensionsChanged {
                    flushDisplayLayer(removeImage: false)
                    waitingForKeyframe = true
                }
            } else {
                requestKeyframeIfNeeded(force: false)
                emit("error", ["code": "format_description_failed"])
                return false
            }
        }

        guard let formatDescription else {
            requestKeyframeIfNeeded(force: false)
            return false
        }
        guard !vclUnits.isEmpty else { return false }

        if waitingForKeyframe {
            guard isKeyframe else {
                requestKeyframeIfNeeded(force: false)
                return false
            }
            waitingForKeyframe = false
        }

        guard let sampleBuffer = Self.makeSampleBuffer(
            avccUnits: vclUnits,
            formatDescription: formatDescription,
            isKeyframe: isKeyframe
        ) else {
            waitingForKeyframe = true
            requestKeyframeIfNeeded(force: false)
            return false
        }

        return presentSampleBuffer(sampleBuffer, width: width, height: height, codec: "h264", formatDescription: formatDescription)
    }

    private func enqueueHEVC(slices: [Data], flags: UInt8, width: Int, height: Int) -> Bool {
        var newVPS: Data?
        var newSPS: Data?
        var newPPS: Data?
        var vclUnits: [Data] = []
        var isKeyframe = (flags & 0x01) != 0

        for nalu in slices {
            guard let first = nalu.first else { continue }
            let nalType = (first >> 1) & 0x3F
            switch nalType {
            case 32:
                newVPS = nalu
            case 33:
                newSPS = nalu
            case 34:
                newPPS = nalu
            case 16...21:
                isKeyframe = true
                vclUnits.append(nalu)
            case 0...15:
                vclUnits.append(nalu)
            default:
                break
            }
        }

        if let vps = newVPS { cachedVPS = vps }
        if let sps = newSPS { cachedSPS = sps }
        if let pps = newPPS { cachedPPS = pps }

        let paramsChanged = (newVPS != nil || newSPS != nil || newPPS != nil)
        if formatDescription == nil || paramsChanged {
            guard let vps = cachedVPS, let sps = cachedSPS, let pps = cachedPPS else {
                requestKeyframeIfNeeded(force: false)
                return false
            }
            if let updated = Self.makeHEVCFormatDescription(vps: vps, sps: sps, pps: pps) {
                let dimensionsChanged: Bool
                if let previous = formatDescription {
                    let prevDim = CMVideoFormatDescriptionGetDimensions(previous)
                    let nextDim = CMVideoFormatDescriptionGetDimensions(updated)
                    dimensionsChanged = prevDim.width != nextDim.width || prevDim.height != nextDim.height
                } else {
                    dimensionsChanged = false
                }
                formatDescription = updated
                if dimensionsChanged {
                    flushDisplayLayer(removeImage: false)
                    waitingForKeyframe = true
                }
            } else {
                requestKeyframeIfNeeded(force: false)
                emit("error", ["code": "format_description_failed"])
                return false
            }
        }

        guard let formatDescription else {
            requestKeyframeIfNeeded(force: false)
            return false
        }
        guard !vclUnits.isEmpty else { return false }

        if waitingForKeyframe {
            guard isKeyframe else {
                requestKeyframeIfNeeded(force: false)
                return false
            }
            waitingForKeyframe = false
        }

        guard let sampleBuffer = Self.makeSampleBuffer(
            avccUnits: vclUnits,
            formatDescription: formatDescription,
            isKeyframe: isKeyframe
        ) else {
            waitingForKeyframe = true
            requestKeyframeIfNeeded(force: false)
            return false
        }

        return presentSampleBuffer(sampleBuffer, width: width, height: height, codec: "hevc", formatDescription: formatDescription)
    }

    private func presentSampleBuffer(
        _ sampleBuffer: CMSampleBuffer,
        width: Int,
        height: Int,
        codec: String,
        formatDescription: CMVideoFormatDescription
    ) -> Bool {
        if !imageView.isHidden {
            imageView.isHidden = true
            imageView.image = nil
        }
        if displayLayer.isHidden {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            displayLayer.isHidden = false
            displayLayer.frame = bounds
            CATransaction.commit()
        }

        if #available(iOS 17.0, *) {
            displayLayer.sampleBufferRenderer.enqueue(sampleBuffer)
        } else {
            displayLayer.enqueue(sampleBuffer)
        }

        if layerNeedsFlush() {
            flushDisplayLayer(removeImage: false)
            waitingForKeyframe = true
            requestKeyframeIfNeeded(force: false)
            return false
        }

        let dims = CMVideoFormatDescriptionGetDimensions(formatDescription)
        let resolvedWidth = width > 0 ? width : Int(dims.width)
        let resolvedHeight = height > 0 ? height : Int(dims.height)
        reportFrameDisplayed(width: resolvedWidth, height: resolvedHeight, codec: codec)
        return true
    }

    private func reportFrameDisplayed(width: Int, height: Int, codec: String) {
        guard width > 0, height > 0 else { return }
        if width != lastReportedWidth || height != lastReportedHeight {
            lastReportedWidth = width
            lastReportedHeight = height
            emit("size", ["width": width, "height": height])
        }
        if !reportedFirstFrame {
            reportedFirstFrame = true
            emit("firstFrame", ["width": width, "height": height, "codec": codec])
        }
    }

    private func layerNeedsFlush() -> Bool {
        if #available(iOS 17.0, *) {
            let renderer = displayLayer.sampleBufferRenderer
            return renderer.status == .failed || renderer.requiresFlushToResumeDecoding
        } else {
            return displayLayer.status == .failed || displayLayer.requiresFlushToResumeDecoding
        }
    }

    private func flushDisplayLayer(removeImage: Bool) {
        if #available(iOS 17.0, *) {
            if removeImage {
                displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
            } else {
                displayLayer.sampleBufferRenderer.flush()
            }
        } else {
            if removeImage {
                displayLayer.flushAndRemoveImage()
            } else {
                displayLayer.flush()
            }
        }
    }

    private func clearDecoderState() {
        activeCodec = 0
        formatDescription = nil
        cachedVPS = nil
        cachedSPS = nil
        cachedPPS = nil
        waitingForKeyframe = true
    }

    private func requestKeyframeIfNeeded(force: Bool) {
        guard let owner else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if !force && now - lastKeyframeRequestAt < 1.0 { return }
        lastKeyframeRequestAt = now
        RemoteDesktopSurfaceRegistry.shared.requestKeyframe(for: owner)
    }

    // MARK: - Annex-B & CoreMedia Helpers

    private static func parseAnnexB(_ data: Data) -> [Data] {
        var units: [Data] = []
        data.withUnsafeBytes { raw in
            guard let bytes = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            let count = raw.count
            var i = 0
            var naluStart = -1

            func startCodeLength(at index: Int) -> Int {
                if index + 3 < count && bytes[index] == 0 && bytes[index + 1] == 0 && bytes[index + 2] == 0 && bytes[index + 3] == 1 {
                    return 4
                }
                if index + 2 < count && bytes[index] == 0 && bytes[index + 1] == 0 && bytes[index + 2] == 1 {
                    return 3
                }
                return 0
            }

            while i < count {
                let scLen = startCodeLength(at: i)
                if scLen > 0 {
                    if naluStart >= 0 && i > naluStart {
                        units.append(Data(bytes: bytes + naluStart, count: i - naluStart))
                    }
                    i += scLen
                    naluStart = i
                } else {
                    i += 1
                }
            }
            if naluStart >= 0 && count > naluStart {
                units.append(Data(bytes: bytes + naluStart, count: count - naluStart))
            }
        }
        return units
    }

    private static func makeH264FormatDescription(sps: Data, pps: Data) -> CMVideoFormatDescription? {
        var formatDesc: CMVideoFormatDescription?
        let status: OSStatus = sps.withUnsafeBytes { spsRaw in
            pps.withUnsafeBytes { ppsRaw in
                guard let spsBase = spsRaw.bindMemory(to: UInt8.self).baseAddress,
                      let ppsBase = ppsRaw.bindMemory(to: UInt8.self).baseAddress else {
                    return -1
                }
                let pointers: [UnsafePointer<UInt8>] = [spsBase, ppsBase]
                let sizes: [Int] = [sps.count, pps.count]
                return pointers.withUnsafeBufferPointer { ptrBuf in
                    sizes.withUnsafeBufferPointer { sizeBuf in
                        CMVideoFormatDescriptionCreateFromH264ParameterSets(
                            allocator: kCFAllocatorDefault,
                            parameterSetCount: 2,
                            parameterSetPointers: ptrBuf.baseAddress!,
                            parameterSetSizes: sizeBuf.baseAddress!,
                            nalUnitHeaderLength: 4,
                            formatDescriptionOut: &formatDesc
                        )
                    }
                }
            }
        }
        return status == noErr ? formatDesc : nil
    }

    private static func makeHEVCFormatDescription(vps: Data, sps: Data, pps: Data) -> CMVideoFormatDescription? {
        var formatDesc: CMVideoFormatDescription?
        let status: OSStatus = vps.withUnsafeBytes { vpsRaw in
            sps.withUnsafeBytes { spsRaw in
                pps.withUnsafeBytes { ppsRaw in
                    guard let vpsBase = vpsRaw.bindMemory(to: UInt8.self).baseAddress,
                          let spsBase = spsRaw.bindMemory(to: UInt8.self).baseAddress,
                          let ppsBase = ppsRaw.bindMemory(to: UInt8.self).baseAddress else {
                        return -1
                    }
                    let pointers: [UnsafePointer<UInt8>] = [vpsBase, spsBase, ppsBase]
                    let sizes: [Int] = [vps.count, sps.count, pps.count]
                    return pointers.withUnsafeBufferPointer { ptrBuf in
                        sizes.withUnsafeBufferPointer { sizeBuf in
                            CMVideoFormatDescriptionCreateFromHEVCParameterSets(
                                allocator: kCFAllocatorDefault,
                                parameterSetCount: 3,
                                parameterSetPointers: ptrBuf.baseAddress!,
                                parameterSetSizes: sizeBuf.baseAddress!,
                                nalUnitHeaderLength: 4,
                                extensions: nil,
                                formatDescriptionOut: &formatDesc
                            )
                        }
                    }
                }
            }
        }
        return status == noErr ? formatDesc : nil
    }

    private static func makeSampleBuffer(
        avccUnits: [Data],
        formatDescription: CMVideoFormatDescription,
        isKeyframe: Bool
    ) -> CMSampleBuffer? {
        var totalSize = 0
        for unit in avccUnits {
            totalSize += 4 + unit.count
        }
        guard totalSize > 0 else { return nil }

        var blockBuffer: CMBlockBuffer?
        let allocStatus = CMBlockBufferCreateWithMemoryBlock(
            allocator: kCFAllocatorDefault,
            memoryBlock: nil,
            blockLength: totalSize,
            blockAllocator: kCFAllocatorDefault,
            customBlockSource: nil,
            offsetToData: 0,
            dataLength: totalSize,
            flags: 0,
            blockBufferOut: &blockBuffer
        )
        guard allocStatus == kCMBlockBufferNoErr, let blockBuffer else { return nil }

        var offset = 0
        for unit in avccUnits {
            var lengthBE = UInt32(unit.count).bigEndian
            let hdrStatus = withUnsafeBytes(of: &lengthBE) { raw in
                CMBlockBufferReplaceDataBytes(
                    with: raw.baseAddress!,
                    blockBuffer: blockBuffer,
                    offsetIntoDestination: offset,
                    dataLength: 4
                )
            }
            guard hdrStatus == kCMBlockBufferNoErr else { return nil }
            offset += 4

            let bodyStatus = unit.withUnsafeBytes { raw in
                CMBlockBufferReplaceDataBytes(
                    with: raw.baseAddress!,
                    blockBuffer: blockBuffer,
                    offsetIntoDestination: offset,
                    dataLength: unit.count
                )
            }
            guard bodyStatus == kCMBlockBufferNoErr else { return nil }
            offset += unit.count
        }

        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()),
            decodeTimeStamp: .invalid
        )
        var sampleSize = totalSize
        var sampleBuffer: CMSampleBuffer?
        let sampleStatus = CMSampleBufferCreateReady(
            allocator: kCFAllocatorDefault,
            dataBuffer: blockBuffer,
            formatDescription: formatDescription,
            sampleCount: 1,
            sampleTimingEntryCount: 1,
            sampleTimingArray: &timing,
            sampleSizeEntryCount: 1,
            sampleSizeArray: &sampleSize,
            sampleBufferOut: &sampleBuffer
        )
        guard sampleStatus == noErr, let sampleBuffer else { return nil }

        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: true) as? [NSMutableDictionary],
           let dict = attachments.first {
            dict[kCMSampleAttachmentKey_DisplayImmediately as String] = kCFBooleanTrue
            if !isKeyframe {
                dict[kCMSampleAttachmentKey_NotSync as String] = kCFBooleanTrue
            }
        }
        return sampleBuffer
    }
}
