import Foundation
import CryptoKit
import CTandem

/// Thin Swift wrapper over the official Tandem Embedded Network SDK C ABI (`libtandem_sdk`, `tandem.network/1`).
/// All Ed25519, X25519, crypto_box_seal_open, crypto_kx, and TDL1/TDP2 XChaCha20-Poly1305
/// operations execute inside `libtandem_sdk` (`CTandem`); zero custom protocol crypto in Swift.
enum TandemCrypto {
    // ABI 1.0 is the required floor even when built with the 1.1 header.
    private static let baseCapabilities: UInt64 = 0x3f
    private static let adaptiveRouting: UInt64 = 0x40
    static let tdp2Data: UInt8 = 2
    static let tdp2Fin: UInt8 = 3
    static let tdp2Reset: UInt8 = 4

    struct Keypair {
        let seed: Data       // 32 bytes
        let publicKey: Data  // 32 bytes
        let secretKey: Data  // 64 bytes (seed || publicKey)

        var seedHex: String { TandemCrypto.toHex(seed) }
        var pkHex: String { TandemCrypto.toHex(publicKey) }
        var skHex: String { TandemCrypto.toHex(secretKey) }
    }

    struct EphemeralPair {
        let publicKey: Data  // 32 bytes X25519 pk
        let secretKey: Data  // 32 bytes X25519 sk

        var pkHex: String { TandemCrypto.toHex(publicKey) }
        var skHex: String { TandemCrypto.toHex(secretKey) }
    }

    struct SessionKeys {
        let rxKey: Data // 32 bytes
        let txKey: Data // 32 bytes
    }

    struct DecryptedFrame {
        let kind: UInt8
        let streamId: UInt32
        let seq: UInt64
        let payload: Data
    }

    enum CryptoError: Error, LocalizedError {
        case unsupportedAbi(String)
        case nativeTrap(Int32, String)
        case nativeStatus(Int32, String)
        case invalidHex
        case invalidKey
        case cryptoOpFailed(String)
        case decryptionFailed

        var errorDescription: String? {
            switch self {
            case .unsupportedAbi(let m): return "unsupported: \(m)"
            case .nativeTrap(let c, let m): return "internal: tandem trap \(c): \(m)"
            case .nativeStatus(let c, let m): return "internal: tandem status \(c): \(m)"
            case .invalidHex: return "denied: Invalid hex encoding"
            case .invalidKey: return "denied: Invalid key length"
            case .cryptoOpFailed(let m): return "denied: \(m)"
            case .decryptionFailed: return "denied: TDL1/TDP2 authentication failed"
            }
        }
    }

    // MARK: - Dedicated Blood Runtime Thread (single-thread tandem_rt_thread_enter ownership)

    private final class RuntimeWorker {
        static let shared = RuntimeWorker()

        private let condition = NSCondition()
        private var pending: [() -> Void] = []
        private var initError: Error?
        private var ready = false

        private init() {
            let thread = Thread { [weak self] in
                self?.runLoop()
            }
            thread.name = "yuri.tandem.sdk.rt"
            thread.qualityOfService = .userInitiated
            thread.start()
        }

        private func runLoop() {
            let rc = tandem_rt_thread_enter()
            let trapCode = tandem_rt_last_trap_code()
            var error: Error?
            if trapCode != 0 {
                let msg = tandem_rt_last_trap_msg().map { String(cString: $0) } ?? "tandem_rt_thread_enter"
                error = CryptoError.nativeTrap(trapCode, msg)
            } else if rc != 0 {
                error = CryptoError.nativeStatus(rc, "tandem_rt_thread_enter failed")
            } else {
                let major = tandem_abi_major()
                let caps = tandem_capabilities()
                if major != UInt32(TANDEM_ABI_MAJOR) {
                    error = CryptoError.unsupportedAbi("Tandem ABI major mismatch: expected \(TANDEM_ABI_MAJOR), got \(major)")
                } else if caps & baseCapabilities != baseCapabilities {
                    error = CryptoError.unsupportedAbi("Tandem SDK capabilities mismatch: 0x\(String(caps, radix: 16))")
                }
            }

            condition.lock()
            initError = error
            ready = true
            condition.broadcast()
            while true {
                while pending.isEmpty {
                    condition.wait()
                }
                let job = pending.removeFirst()
                condition.unlock()
                job()
                condition.lock()
            }
        }

        func exec<T>(_ block: @escaping () throws -> T) throws -> T {
            let done = NSCondition()
            var finished = false
            var result: Result<T, Error>?

            condition.lock()
            while !ready {
                condition.wait()
            }
            if let err = initError {
                condition.unlock()
                throw err
            }
            pending.append {
                let outcome = Result(catching: block)
                done.lock()
                result = outcome
                finished = true
                done.signal()
                done.unlock()
            }
            condition.signal()
            condition.unlock()

            done.lock()
            while !finished {
                done.wait()
            }
            let outcome = result!
            done.unlock()
            return try outcome.get()
        }
    }

    static func verifyNativeSdk() throws {
        try RuntimeWorker.shared.exec {
            let major = tandem_abi_major()
            let caps = tandem_capabilities()
            guard major == UInt32(TANDEM_ABI_MAJOR),
                  caps & baseCapabilities == baseCapabilities else {
                throw CryptoError.unsupportedAbi("Incompatible libtandem_sdk ABI \(major) caps=\(caps)")
            }
        }
    }

    private static let capabilities = (try? RuntimeWorker.shared.exec { tandem_capabilities() }) ?? 0
    static let supportsNativeSelection = capabilities & adaptiveRouting != 0
    static let supportsTransit = capabilities & 0x80 != 0

    static func controller(_ principal: [String: Any], seed: Data, lan: Bool) -> TandemTransit? {
        TandemTransit(capabilities: capabilities, principal: principal, lan: lan, ipv6: true,
            sign: { try signHex(seed: seed, message: $0) }, verify: { verifyHex(pkHex: $0, message: $1, sigHex: $2) },
            seal: { peer, message in
                let result = try cryptoOp(["op": "seal", "pkHex": peer, "message": message])
                guard let hex = result["cipherHex"] as? String, let box = fromHex(hex) else {
                    throw CryptoError.cryptoOpFailed("Tandem service encryption failed")
                }
                return box
            })
    }

    // A snapshot owns its selector. No sockets, samples or handles survive a network change.
    static func selectRoutes(config: [String: Any], eligible: [[String: Any]]) throws -> [[String: Any]] {
        let cfg = try JSONSerialization.data(withJSONObject: config)
        let request = try JSONSerialization.data(withJSONObject: ["op": "select", "eligible": eligible,
            "preferDirect": true, "nowMs": Int(Date().timeIntervalSince1970 * 1000)])
        let data: Data = try RuntimeWorker.shared.exec {
            var handle: UInt64 = 0
            let status = cfg.withUnsafeBytes { tandem_network_open($0.bindMemory(to: UInt8.self).baseAddress, $0.count, &handle) }
            try checkTrap("tandem_network_open")
            guard status == 0, handle != 0 else { throw CryptoError.nativeStatus(status, "network_open") }
            defer { _ = tandem_network_close(handle) }
            var needed: UInt64 = 0
            var bytes = Data(count: 4096)
            func select() throws -> Int32 {
                let rc = request.withUnsafeBytes { input in
                    bytes.withUnsafeMutableBytes { output in
                        tandem_network_op(handle, input.bindMemory(to: UInt8.self).baseAddress, input.count,
                                          output.bindMemory(to: UInt8.self).baseAddress, output.count, &needed)
                    }
                }
                try checkTrap("tandem_network_op")
                return rc
            }
            var rc = try select()
            if rc == TANDEM_ERR_BUFFER_TOO_SMALL, let size = Int(exactly: needed) {
                bytes = Data(count: size)
                rc = try select()
            }
            guard rc == 0, needed <= bytes.count else { throw CryptoError.nativeStatus(rc, "select") }
            return bytes.prefix(Int(needed))
        }
        guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              result["ok"] as? Bool == true || result["error"] as? String == "unavailable",
              let routes = result["routes"] as? [[String: Any]] else {
            throw CryptoError.unsupportedAbi("Invalid Tandem selection")
        }
        return routes
    }

    private static func checkTrap(_ context: String) throws {
        let code = tandem_rt_last_trap_code()
        if code != 0 {
            let msg = tandem_rt_last_trap_msg().map { String(cString: $0) } ?? context
            throw CryptoError.nativeTrap(code, msg)
        }
    }

    private static func cryptoOp(_ request: [String: Any]) throws -> [String: Any] {
        let reqData = try JSONSerialization.data(withJSONObject: request)
        return try RuntimeWorker.shared.exec {
            let reqBytes = Array(reqData)
            var cap = 4096
            var out = [UInt8](repeating: 0, count: cap)
            var needed: UInt64 = 0
            var rc = reqBytes.withUnsafeBufferPointer { rp in
                out.withUnsafeMutableBufferPointer { op in
                    tandem_crypto_op(rp.baseAddress, rp.count, op.baseAddress, op.count, &needed)
                }
            }
            try checkTrap("tandem_crypto_op")
            if rc == TANDEM_ERR_BUFFER_TOO_SMALL, needed > 0 {
                cap = Int(needed)
                out = [UInt8](repeating: 0, count: cap)
                rc = reqBytes.withUnsafeBufferPointer { rp in
                    out.withUnsafeMutableBufferPointer { op in
                        tandem_crypto_op(rp.baseAddress, rp.count, op.baseAddress, op.count, &needed)
                    }
                }
                try checkTrap("tandem_crypto_op resize")
            }
            guard rc == TANDEM_OK else {
                throw CryptoError.nativeStatus(rc, "tandem_crypto_op failed")
            }
            let jsonData = Data(out.prefix(Int(needed)))
            guard let parsed = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any] else {
                throw CryptoError.cryptoOpFailed("Invalid JSON response from libtandem_sdk")
            }
            guard (parsed["ok"] as? Bool) == true else {
                throw CryptoError.cryptoOpFailed((parsed["error"] as? String) ?? "tandem_crypto_op failed")
            }
            return parsed
        }
    }

    // MARK: - Hex / Little-Endian / Platform SHA-256 Utilities

    static func toHex(_ data: Data) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(data.count * 2)
        for byte in data {
            out.append(digits[Int(byte >> 4)])
            out.append(digits[Int(byte & 0x0f)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    static func fromHex(_ hex: String) -> Data? {
        let s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.count % 2 == 0 else { return nil }
        var out = Data(capacity: s.count / 2)
        let bytes = Array(s.utf8)
        func nibble(_ c: UInt8) -> UInt8? {
            if c >= 48 && c <= 57 { return c - 48 }
            if c >= 97 && c <= 102 { return c - 87 }
            if c >= 65 && c <= 70 { return c - 55 }
            return nil
        }
        var i = 0
        while i < bytes.count {
            guard let hi = nibble(bytes[i]), let lo = nibble(bytes[i + 1]) else { return nil }
            out.append((hi << 4) | lo)
            i += 2
        }
        return out
    }

    static func randomHex(_ byteCount: Int) -> String {
        if let res = try? cryptoOp(["op": "random_hex", "byteLen": byteCount]),
           let hex = res["hex"] as? String, !hex.isEmpty {
            return hex
        }
        var bytes = [UInt8](repeating: 0, count: max(1, byteCount))
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return toHex(Data(bytes))
    }

    static func sha256Hex(_ data: Data) -> String {
        let digest = SHA256.hash(data: data)
        return toHex(Data(digest))
    }

    static func loadU32LE(_ d: [UInt8], _ offset: Int) -> UInt32 {
        UInt32(d[offset]) | (UInt32(d[offset + 1]) << 8) | (UInt32(d[offset + 2]) << 16) | (UInt32(d[offset + 3]) << 24)
    }

    // MARK: - Official Tandem SDK Crypto Primitives

    static func generateKeypair() throws -> Keypair {
        let res = try cryptoOp(["op": "keygen"])
        guard let seedHex = res["seedHex"] as? String,
              let pkHex = res["pkHex"] as? String,
              let skHex = res["skHex"] as? String,
              let seed = fromHex(seedHex),
              let pk = fromHex(pkHex),
              let sk = fromHex(skHex),
              seed.count == 32, pk.count == 32, sk.count == 64 else {
            throw CryptoError.cryptoOpFailed("Invalid keygen output")
        }
        return Keypair(seed: seed, publicKey: pk, secretKey: sk)
    }

    static func keypair(fromSeed seed: Data) throws -> Keypair {
        guard seed.count == 32 else { throw CryptoError.invalidKey }
        let res = try cryptoOp(["op": "keypair_from_seed", "seedHex": toHex(seed)])
        guard let pkHex = res["pkHex"] as? String,
              let skHex = res["skHex"] as? String,
              let pk = fromHex(pkHex),
              let sk = fromHex(skHex),
              pk.count == 32, sk.count == 64 else {
            throw CryptoError.cryptoOpFailed("Invalid keypair_from_seed output")
        }
        return Keypair(seed: seed, publicKey: pk, secretKey: sk)
    }

    enum RecordFormat: UInt8 {
        case tcp, service
        var header: Int { self == .tcp ? 4 : 9 }
    }

    static func encodeRecord(_ format: RecordFormat, _ payload: Data, kind: UInt8 = 0, seq: UInt16 = 0) throws -> Data {
        try RuntimeWorker.shared.exec {
            var result = Data(count: format.header + payload.count)
            let rc = payload.withUnsafeBytes { (src: UnsafeRawBufferPointer) in
                result.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) in
                    tandem_record_encode(format.rawValue, kind, seq, src.bindMemory(to: UInt8.self).baseAddress,
                                         src.count, dst.bindMemory(to: UInt8.self).baseAddress, dst.count)
                }
            }
            try checkTrap("tandem_record_encode")
            guard rc == TANDEM_OK else { throw CryptoError.nativeStatus(rc, "Invalid record") }
            return result
        }
    }

    final class RecordDecoder {
        private let format: RecordFormat
        private var scratch: Data
        private var state = [UInt32](repeating: 0, count: 6)

        init(_ format: RecordFormat) {
            self.format = format
            scratch = Data(count: format.header)
        }

        func finish() throws {
            guard state[0] == 0 else { throw CryptoError.cryptoOpFailed("Truncated record") }
        }

        func next(_ buffer: inout Data) throws -> (kind: UInt8, payload: Data)? {
            guard !buffer.isEmpty else { return nil }
            let input = buffer
            let result = try RuntimeWorker.shared.exec { [self] () -> (UInt8, Data)? in
                while true {
                    let rc = input.withUnsafeBytes { (src: UnsafeRawBufferPointer) in
                        scratch.withUnsafeMutableBytes { (dst: UnsafeMutableRawBufferPointer) in
                            tandem_record_feed(format.rawValue, src.bindMemory(to: UInt8.self).baseAddress, src.count,
                                               dst.bindMemory(to: UInt8.self).baseAddress, dst.count, &state, 6)
                        }
                    }
                    try checkTrap("tandem_record_feed")
                    if rc == TANDEM_ERR_WOULD_BLOCK { return nil }
                    let total = Int(state[4])
                    if rc == TANDEM_ERR_BUFFER_TOO_SMALL && total > scratch.count {
                        scratch.count = total
                        continue
                    }
                    guard rc == TANDEM_OK, state[1] > 0 else { throw CryptoError.nativeStatus(rc, "Invalid record") }
                    let source = state[5] == 1 ? input : scratch
                    if state[5] == 0 { scratch = Data(count: format.header) }
                    return (UInt8(state[2]), Data(source.prefix(total).dropFirst(format.header)))
                }
            }
            buffer.removeFirst(Int(state[1]))
            return result
        }
    }

    static func serviceJoin(seed: Data, peer: String, challenge: Data, match: [String: Any]) throws -> Data {
        let key = try keypair(fromSeed: seed)
        let result = try cryptoOp(["op": "service_join", "client": true, "deviceId": key.pkHex,
            "skHex": key.skHex, "peerPkHex": peer, "pkHex": match["pkHex"] as? String ?? "",
            "challengeHex": toHex(challenge), "rendezvous": match["rendezvous"] as? String ?? ""])
        guard let sealed = result["cipherHex"] as? String, let box = fromHex(sealed) else {
            throw CryptoError.cryptoOpFailed("Link admission failed")
        }
        return box
    }

    static func signHex(seed: Data, message: String) throws -> String {
        let kp = try keypair(fromSeed: seed)
        let res = try cryptoOp(["op": "sign", "skHex": kp.skHex, "message": message])
        guard let sigHex = res["sigHex"] as? String, !sigHex.isEmpty else {
            throw CryptoError.cryptoOpFailed("Empty signature from libtandem_sdk")
        }
        return sigHex
    }

    static func verifyHex(pkHex: String, message: String, sigHex: String) -> Bool {
        guard let res = try? cryptoOp(["op": "verify", "pkHex": pkHex, "message": message, "sigHex": sigHex]),
              let valid = res["valid"] as? Bool else {
            return false
        }
        return valid
    }

    static func unsealHex(recipientSeed: Data, recipientEdPk: Data, cipherHex: String) throws -> String {
        guard recipientSeed.count == 32, recipientEdPk.count == 32 else { throw CryptoError.invalidKey }
        let skHex = toHex(recipientSeed + recipientEdPk)
        let res = try cryptoOp(["op": "unseal", "skHex": skHex, "cipherHex": cipherHex])
        guard let pt = res["plaintext"] as? String else {
            throw CryptoError.decryptionFailed
        }
        return pt
    }

    static func generateEphemeral() -> EphemeralPair {
        guard let res = try? cryptoOp(["op": "ephemeral"]),
              let pkHex = res["pkHex"] as? String,
              let skHex = res["skHex"] as? String,
              let pk = fromHex(pkHex),
              let sk = fromHex(skHex),
              pk.count == 32, sk.count == 32 else {
            fatalError("libtandem_sdk ephemeral key generation failed")
        }
        return EphemeralPair(publicKey: pk, secretKey: sk)
    }

    static func deriveClientSessionKeys(local: EphemeralPair, peerPkHex: String) throws -> SessionKeys {
        let res = try cryptoOp([
            "op": "derive_session_keys",
            "client": true,
            "pkHex": local.pkHex,
            "skHex": local.skHex,
            "peerPkHex": peerPkHex,
        ])
        guard let rxHex = res["rxHex"] as? String,
              let txHex = res["txHex"] as? String,
              let rx = fromHex(rxHex),
              let tx = fromHex(txHex),
              rx.count == 32, tx.count == 32 else {
            throw CryptoError.cryptoOpFailed("Invalid session keys from libtandem_sdk")
        }
        return SessionKeys(rxKey: rx, txKey: tx)
    }

    // MARK: - Official TDL1/TDP2 Authenticated Framing (`tandem_frame_seal` / `tandem_frame_open`)

    static func sealTdl1Frame(txKey: Data, kind: UInt8, streamId: UInt32, seq: UInt64, payload: Data) throws -> Data {
        guard txKey.count == 32 else { throw CryptoError.invalidKey }
        return try RuntimeWorker.shared.exec {
            let keyBytes = Array(txKey)
            let payloadBytes = Array(payload)
            let safePayload = payloadBytes.isEmpty ? [UInt8](repeating: 0, count: 1) : payloadBytes
            let payloadCount = payloadBytes.count
            var out = [UInt8](repeating: 0, count: payloadCount + 96)
            var needed: UInt64 = 0
            var rc = keyBytes.withUnsafeBufferPointer { kp in
                safePayload.withUnsafeBufferPointer { pp in
                    out.withUnsafeMutableBufferPointer { op in
                        tandem_frame_seal(kp.baseAddress, kp.count, kind, streamId, seq, pp.baseAddress, payloadCount, op.baseAddress, op.count, &needed)
                    }
                }
            }
            try checkTrap("tandem_frame_seal")
            if rc == TANDEM_ERR_BUFFER_TOO_SMALL, needed > 0 {
                out = [UInt8](repeating: 0, count: Int(needed))
                rc = keyBytes.withUnsafeBufferPointer { kp in
                    safePayload.withUnsafeBufferPointer { pp in
                        out.withUnsafeMutableBufferPointer { op in
                            tandem_frame_seal(kp.baseAddress, kp.count, kind, streamId, seq, pp.baseAddress, payloadCount, op.baseAddress, op.count, &needed)
                        }
                    }
                }
                try checkTrap("tandem_frame_seal resize")
            }
            guard rc == TANDEM_OK else {
                throw CryptoError.nativeStatus(rc, "tandem_frame_seal failed")
            }
            return Data(out.prefix(Int(needed)))
        }
    }

    static func openTdl1Frame(rxKey: Data, wire: Data) throws -> DecryptedFrame {
        guard rxKey.count == 32 else { throw CryptoError.invalidKey }
        return try RuntimeWorker.shared.exec {
            let keyBytes = Array(rxKey)
            let wireBytes = Array(wire)
            var kind: UInt8 = 0
            var streamId: UInt32 = 0
            var seq: UInt64 = 0
            var needed: UInt64 = 0
            var out = [UInt8](repeating: 0, count: max(64, wireBytes.count))
            var rc = keyBytes.withUnsafeBufferPointer { kp in
                wireBytes.withUnsafeBufferPointer { wp in
                    out.withUnsafeMutableBufferPointer { op in
                        tandem_frame_open(kp.baseAddress, kp.count, wp.baseAddress, wp.count, &kind, &streamId, &seq, op.baseAddress, op.count, &needed)
                    }
                }
            }
            try checkTrap("tandem_frame_open")
            if rc == TANDEM_ERR_BUFFER_TOO_SMALL, needed > 0 {
                out = [UInt8](repeating: 0, count: Int(needed))
                rc = keyBytes.withUnsafeBufferPointer { kp in
                    wireBytes.withUnsafeBufferPointer { wp in
                        out.withUnsafeMutableBufferPointer { op in
                            tandem_frame_open(kp.baseAddress, kp.count, wp.baseAddress, wp.count, &kind, &streamId, &seq, op.baseAddress, op.count, &needed)
                        }
                    }
                }
                try checkTrap("tandem_frame_open resize")
            }
            guard rc == TANDEM_OK else {
                throw CryptoError.decryptionFailed
            }
            return DecryptedFrame(kind: kind, streamId: streamId, seq: seq, payload: Data(out.prefix(Int(needed))))
        }
    }
}
