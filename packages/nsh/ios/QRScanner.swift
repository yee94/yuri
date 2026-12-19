import UIKit
@preconcurrency import AVFoundation

@MainActor final class QRScanner: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    static var isAvailable: Bool {
        AVCaptureDevice.default(for: .video) != nil
    }

    enum Result {
        case scanned(String)
        case cancelled
        case denied
        case unavailable
    }

    var complete: ((Result) -> Void)?
    private let capture = AVCaptureSession()
    private let captureQueue = DispatchQueue(label: "com.yee94.yuri.nsh.camera")
    private var preview: AVCaptureVideoPreviewLayer?
    private let guide = CALayer()
    private var finished = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guide.borderColor = UIColor.white.cgColor
        guide.borderWidth = 2
        guide.cornerRadius = 16
        guide.isHidden = true
        view.layer.addSublayer(guide)
        let close = UIButton(type: .system)
        close.setTitle(NSLocalizedString("Cancel", comment: ""), for: .normal)
        close.tintColor = .white
        close.titleLabel?.font = .preferredFont(forTextStyle: .body)
        close.translatesAutoresizingMaskIntoConstraints = false
        close.addTarget(self, action: #selector(cancel), for: .touchUpInside)
        view.addSubview(close)
        NSLayoutConstraint.activate([
            close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            close.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 20),
            close.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
        Task { [self] in
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            guard !finished else { return }
            guard granted else { finish(.denied); return }
            guard let camera = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: camera),
                  capture.canAddInput(input) else {
                finish(.unavailable)
                return
            }
            capture.addInput(input)
            let output = AVCaptureMetadataOutput()
            guard capture.canAddOutput(output) else { finish(.unavailable); return }
            capture.addOutput(output)
            guard output.availableMetadataObjectTypes.contains(.qr) else { finish(.unavailable); return }
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
            let preview = AVCaptureVideoPreviewLayer(session: capture)
            view.layer.insertSublayer(preview, at: 0)
            self.preview = preview
            updatePreviewLayout()
            let capture = self.capture
            captureQueue.async { [weak self] in
                capture.startRunning()
                Task { @MainActor in self?.updatePreviewLayout() }
            }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updatePreviewLayout()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        updatePreviewLayout()
    }

    func updatePreviewLayout() {
        guard !finished, let preview, let scene = view.window?.windowScene else { return }
        let isPad = traitCollection.userInterfaceIdiom == .pad
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        preview.videoGravity = isPad ? .resizeAspect : .resizeAspectFill
        preview.frame = view.bounds
        updatePreviewOrientation(scene, connection: preview.connection)

        guard isPad, capture.isRunning else { guide.isHidden = true; return }
        let normalizedFrame = CGRect(x: 0, y: 0, width: 1, height: 1)
        let cameraFrame = preview.convert(preview.layerRectConverted(fromMetadataOutputRect: normalizedFrame), to: view.layer)
        let available = cameraFrame.intersection(view.safeAreaLayoutGuide.layoutFrame)
        let side = min(280, min(available.width, available.height) * 0.65)
        guard !available.isEmpty, side > 0 else { guide.isHidden = true; return }
        guide.frame = CGRect(x: available.midX - side / 2, y: available.midY - side / 2, width: side, height: side)
        guide.isHidden = false
    }

    private func updatePreviewOrientation(_ scene: UIWindowScene, connection: AVCaptureConnection?) {
        guard let connection else { return }
        let orientation: UIInterfaceOrientation
        if #available(iOS 16.0, *) {
            orientation = scene.effectiveGeometry.interfaceOrientation
        } else {
            orientation = scene.interfaceOrientation
        }
        if #available(iOS 17.0, *) {
            let angle: CGFloat
            switch orientation {
            case .portrait: angle = 90
            case .portraitUpsideDown: angle = 270
            case .landscapeLeft: angle = 180
            case .landscapeRight: angle = 0
            default: return
            }
            if connection.videoRotationAngle != angle, connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
        } else if let videoOrientation = AVCaptureVideoOrientation(rawValue: orientation.rawValue),
                  connection.isVideoOrientationSupported, connection.videoOrientation != videoOrientation {
            connection.videoOrientation = videoOrientation
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if !finished { finish(.cancelled) }
    }

    @objc private func cancel() { finish(.cancelled) }

    private func finish(_ result: Result) {
        guard !finished else { return }
        finished = true
        let capture = self.capture
        captureQueue.async { capture.stopRunning() }
        complete?(result)
        complete = nil
    }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        let value = (metadataObjects.first as? AVMetadataMachineReadableCodeObject)?.stringValue
        if let value { Task { @MainActor in self.finish(.scanned(value)) } }
    }
}
