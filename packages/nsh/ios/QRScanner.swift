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
    private var finished = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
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
        Task {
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
            preview.videoGravity = .resizeAspectFill
            preview.frame = view.bounds
            view.layer.insertSublayer(preview, at: 0)
            self.preview = preview
            let capture = self.capture
            captureQueue.async { capture.startRunning() }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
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
