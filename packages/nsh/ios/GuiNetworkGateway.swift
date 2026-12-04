import Foundation
import Network

final class GuiNetworkGateway: @unchecked Sendable {
    typealias Wire = GuiNetworkWire
    typealias Open = () async throws -> Wire.Socket

    private final class Stream {
        let socket: NWConnection
        var direct: NWConnection?
        var target: Wire.Target?
        var sentOpen = false
        var opened = false
        var reading = false
        var inputEnded = false
        var outputEnded = false
        var outputFlushed = false
        var remoteClosed = false
        var rejecting = false
        var credit = 0
        var pending = 0
        var aliasHandshake: Data?
        init(_ socket: NWConnection) { self.socket = socket }
    }

    // Channel and stream state are confined to the gateway queue.
    private final class Channel: @unchecked Sendable {
        var socket: Wire.Socket?
        var task: Task<Void, Never>?
        var sendTask: Task<Void, Never>?
        var deadline: DispatchWorkItem?
        var heartbeat: DispatchSourceTimer?
        var idle: DispatchWorkItem?
        var frames: [Wire.Frame] = []
        var sent = 0
        var queuedBytes = 0
        var pingOutstanding = false
        var ready = false
    }

    private let queue = DispatchQueue(label: "yuri.nsh.gui-network")
    private let direct: Set<Wire.Target>
    private let webSocketAlias: Wire.LoopbackWebSocketAlias?
    private let open: Open
    private let idleSeconds: TimeInterval
    private var listener: NWListener?
    private var channel: Channel?
    private var streams: [UInt32: Stream] = [:]
    private var remoteCount = 0
    private var nextID: UInt32 = 0
    private var stopped = false
    private var failures = 0
    private var retryAt: TimeInterval = 0
    private var portChanged: ((UInt64, UInt16?) -> Void)?
    private var portRevision: UInt64 = 0
    private var awaitingPort: CheckedContinuation<UInt16, Error>?

    init(direct: Set<Wire.Target>, idleSeconds: TimeInterval = 60, webSocketAlias: Wire.LoopbackWebSocketAlias? = nil, open: @escaping Open) {
        self.direct = direct
        self.idleSeconds = idleSeconds
        self.webSocketAlias = webSocketAlias
        self.open = open
    }

    func start(portChanged: @escaping (UInt64, UInt16?) -> Void) async throws -> UInt16 {
        try await withCheckedThrowingContinuation { reply in
            queue.async {
                guard !self.stopped, self.listener == nil, self.awaitingPort == nil else { reply.resume(throwing: CancellationError()); return }
                self.awaitingPort = reply
                self.portChanged = portChanged
                self.listen()
            }
        }
    }

    private func listen() {
        guard !stopped, listener == nil else { return }
        do {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
            let listener = try NWListener(using: parameters)
            self.listener = listener
            listener.stateUpdateHandler = { [weak self, weak listener] state in
                guard let self, let listener, self.listener === listener else { return }
                switch state {
                case .ready:
                    guard let port = listener.port?.rawValue else { self.listenerLost(listener); return }
                    let reply = self.awaitingPort; self.awaitingPort = nil
                    if let reply { reply.resume(returning: port) } else { self.publishPort(port) }
                case .failed, .cancelled, .waiting: self.listenerLost(listener)
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self, weak listener] connection in
                guard let self, let listener, self.listener === listener else { connection.cancel(); return }
                self.accept(connection)
            }
            listener.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 5) { [weak self, weak listener] in
                guard let self, let listener, self.listener === listener, listener.port == nil else { return }
                self.listenerLost(listener)
            }
        } catch { listenerFailed() }
    }

    private func listenerLost(_ listener: NWListener) {
        self.listener = nil
        listener.cancel()
        for id in Array(streams.keys) { close(id, notify: false) }
        endChannel()
        listenerFailed()
    }

    private func listenerFailed() {
        if let reply = awaitingPort {
            awaitingPort = nil
            reply.resume(throwing: URLError(.cannotConnectToHost))
        } else {
            publishPort(nil)
            queue.asyncAfter(deadline: .now() + 1) { [weak self] in self?.listen() }
        }
    }

    private func publishPort(_ port: UInt16?) {
        portRevision += 1
        portChanged?(portRevision, port)
    }

    func stop() {
        queue.sync {
            guard !stopped else { return }
            stopped = true
            let old = listener; listener = nil; old?.cancel()
            let reply = awaitingPort; awaitingPort = nil; reply?.resume(throwing: CancellationError())
            portChanged = nil
            for id in Array(streams.keys) { close(id, notify: false) }
            endChannel()
        }
    }

    private func accept(_ socket: NWConnection) {
        guard streams.count < Wire.streamLimit else { socket.cancel(); return }
        repeat { nextID &+= 1 } while nextID == 0 || streams[nextID] != nil
        let id = nextID
        let stream = Stream(socket)
        streams[id] = stream
        socket.stateUpdateHandler = { [weak self] state in
            guard let self, let stream = self.streams[id], case .failed(let error) = state else { return }
            // After a TCP half-close Network may report ENETDOWN while a pending
            // receive still owns buffered bytes or EOF. Let that callback settle it.
            if error == .posix(.ENETDOWN), stream.inputEnded || stream.outputEnded || stream.outputFlushed { return }
            self.close(id)
        }
        socket.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 15) { [weak self, weak stream] in
            guard let self, let stream, self.streams[id] === stream, stream.target == nil else { return }
            self.close(id)
        }
        exact(id, 2) { header in
            guard header[0] == 5, header[1] > 0 else { self.close(id); return }
            self.exact(id, Int(header[1])) { methods in
                guard methods.contains(0) else { self.reject(id, Data([5, 255])); return }
                socket.send(content: Data([5, 0]), completion: .contentProcessed { error in
                    guard error == nil else { self.close(id); return }
                    self.request(id)
                })
            }
        }
    }

    private func reject(_ id: UInt32, _ bytes: Data = Data([5, 1, 0, 1, 0, 0, 0, 0, 0, 0])) {
        guard let stream = streams[id], !stream.rejecting else { return }
        stream.rejecting = true
        stream.socket.send(content: bytes, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
            self.close(id, notify: false)
        })
    }

    private func exact(_ id: UInt32, _ size: Int, collected: Data = Data(), then: @escaping (Data) -> Void) {
        guard let stream = streams[id] else { return }
        stream.socket.receive(minimumIncompleteLength: 1, maximumLength: size - collected.count) { data, _, ended, error in
            guard self.streams[id] === stream else { return }
            var bytes = collected
            if let data { bytes.append(data) }
            if error != nil { self.close(id) }
            else if bytes.count == size { then(bytes) }
            else if ended { self.close(id) }
            else { self.exact(id, size, collected: bytes, then: then) }
        }
    }

    private func request(_ id: UInt32) {
        exact(id, 4) { header in
            guard header[0] == 5, header[1] == 1, header[2] == 0 else { self.reject(id); return }
            let address: (Data) -> Void = { bytes in
                let host: String?
                switch header[3] {
                case 1: host = IPv4Address(bytes)?.debugDescription
                case 4: host = IPv6Address(bytes)?.debugDescription
                default: host = String(data: bytes, encoding: .utf8)
                }
                self.exact(id, 2) { port in
                    guard let host, let target = Wire.Target(host: host, port: UInt16(port[0]) << 8 | UInt16(port[1])),
                          let stream = self.streams[id] else { self.reject(id); return }
                    if let alias = self.webSocketAlias {
                        guard target == alias.address else { self.reject(id); return }
                        stream.target = alias.target
                        stream.aliasHandshake = Data()
                        self.openRemote(id, stream)
                    } else {
                        stream.target = target
                        if self.direct.contains(target) { self.openDirect(id, stream, target) }
                        else { self.openRemote(id, stream) }
                    }
                }
            }
            switch header[3] {
            case 1: self.exact(id, 4, then: address)
            case 4: self.exact(id, 16, then: address)
            case 3: self.exact(id, 1) { size in
                guard size[0] > 0 else { self.reject(id); return }
                self.exact(id, Int(size[0]), then: address)
            }
            default: self.reject(id)
            }
        }
    }

    private func openDirect(_ id: UInt32, _ stream: Stream, _ target: Wire.Target) {
        let socket = NWConnection(host: .init(target.host), port: .init(rawValue: target.port)!, using: .tcp)
        stream.direct = socket
        socket.stateUpdateHandler = { [weak self, weak stream] state in
            guard let self, let stream, self.streams[id] === stream else { return }
            switch state {
            case .ready:
                guard !stream.opened, !stream.rejecting else { return }
                self.opened(id, stream) {
                    self.pipe(id, stream, input: true)
                    self.pipe(id, stream, input: false)
                }
            case .failed(let error):
                if !stream.opened { self.reject(id) }
                else if error != .posix(.ENETDOWN) || !stream.inputEnded { self.close(id) }
            default: break
            }
        }
        socket.start(queue: queue)
        queue.asyncAfter(deadline: .now() + 15) { [weak self, weak stream] in
            guard let self, let stream, self.streams[id] === stream, !stream.opened else { return }
            self.reject(id)
        }
    }

    private func opened(_ id: UInt32, _ stream: Stream, then: @escaping () -> Void) {
        stream.opened = true
        stream.socket.send(content: Data([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), completion: .contentProcessed { error in
            guard self.streams[id] === stream else { return }
            if error == nil { then() } else { self.close(id) }
        })
    }

    private func pipe(_ id: UInt32, _ stream: Stream, input: Bool) {
        guard streams[id] === stream, let target = stream.direct else { return }
        let source = input ? stream.socket : target
        let sink = input ? target : stream.socket
        source.receive(minimumIncompleteLength: 1, maximumLength: Wire.chunk) { data, _, ended, error in
            guard self.streams[id] === stream else { return }
            guard error == nil else { self.close(id); return }
            sink.send(content: data, contentContext: .defaultStream, isComplete: ended, completion: .contentProcessed { error in
                guard self.streams[id] === stream else { return }
                if error != nil { self.close(id); return }
                if ended {
                    if input { stream.inputEnded = true } else { stream.outputFlushed = true }
                    if stream.inputEnded && stream.outputFlushed { self.close(id) }
                } else { self.pipe(id, stream, input: input) }
            })
        }
    }

    private func openRemote(_ id: UInt32, _ stream: Stream) {
        remoteCount += 1
        if let channel {
            channel.idle?.cancel(); channel.idle = nil
            if channel.ready { sendOpen(id, stream) }
            return
        }
        let next = Channel()
        channel = next
        let delay = max(0, retryAt - ProcessInfo.processInfo.systemUptime)
        let deadline = DispatchWorkItem { [weak self, weak next] in
            guard let self, let next, self.channel === next, !next.ready else { return }
            self.loseChannel(next)
        }
        next.deadline = deadline
        queue.asyncAfter(deadline: .now() + delay + 20, execute: deadline)
        next.task = Task { [weak self, weak next, open] in
            do {
                try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                try Task.checkCancellation()
                let socket = try await open()
                guard let self, let next, await self.adopt(socket, next) else { socket.close(); return }
                while !Task.isCancelled {
                    let frame = try await socket.receive()
                    let accepted = await self.onQueue {
                        guard self.channel === next else { return false }
                        do { try self.receive(frame, channel: next); return true }
                        catch { self.loseChannel(next); return false }
                    }
                    if !accepted { return }
                }
            } catch {
                guard let self, let next else { return }
                self.queue.async { self.loseChannel(next) }
            }
        }
    }

    private func onQueue<T>(_ body: @escaping () -> T) async -> T {
        await withCheckedContinuation { reply in queue.async { reply.resume(returning: body()) } }
    }

    private func adopt(_ socket: Wire.Socket, _ next: Channel) async -> Bool {
        await onQueue {
            guard self.channel === next else { return false }
            next.socket = socket
            return true
        }
    }

    private func sendOpen(_ id: UInt32, _ stream: Stream) {
        guard let target = stream.target else { return }
        stream.sentOpen = true
        send(Wire.control("open", id: id, fields: ["hostname": target.host, "port": Int(target.port)]))
    }

    private func send(_ frame: Wire.Frame) {
        guard let channel else { return }
        let size = sizeOf(frame)
        guard channel.frames.count - channel.sent < 8192,
              size <= 5 * 1024 * 1024 - channel.queuedBytes else { loseChannel(channel); return }
        channel.queuedBytes += size
        channel.frames.append(frame)
        pump(channel)
    }

    private func sizeOf(_ frame: Wire.Frame) -> Int {
        switch frame {
        case .text(let text): return text.utf8.count
        case .binary(let data): return data.count
        }
    }

    private func pump(_ channel: Channel) {
        guard channel.sendTask == nil, channel.sent < channel.frames.count, let socket = channel.socket else { return }
        let frame = channel.frames[channel.sent]
        channel.queuedBytes -= sizeOf(frame)
        channel.sent += 1
        if channel.sent == channel.frames.count { channel.frames.removeAll(keepingCapacity: true); channel.sent = 0 }
        else if channel.sent >= 128 { channel.frames.removeFirst(channel.sent); channel.sent = 0 }
        channel.sendTask = Task { [weak self, weak channel] in
            do {
                try await socket.send(frame)
                guard let self, let channel else { return }
                self.queue.async {
                    guard self.channel === channel else { return }
                    channel.sendTask = nil
                    self.pump(channel)
                }
            } catch {
                guard let self, let channel else { return }
                self.queue.async { self.loseChannel(channel) }
            }
        }
    }

    private func receive(_ frame: Wire.Frame, channel: Channel) throws {
        if !channel.ready {
            _ = try Wire.ready(frame)
            channel.ready = true
            channel.deadline?.cancel(); channel.deadline = nil
            failures = 0; retryAt = 0
            let heartbeat = DispatchSource.makeTimerSource(queue: queue)
            heartbeat.schedule(deadline: .now() + 20, repeating: 20)
            heartbeat.setEventHandler { [weak self, weak channel] in
                guard let self, let channel, self.channel === channel else { return }
                if channel.pingOutstanding { self.loseChannel(channel); return }
                channel.pingOutstanding = true
                self.send(Wire.control("ping"))
            }
            channel.heartbeat = heartbeat; heartbeat.resume()
            for (id, stream) in streams where stream.target != nil && stream.direct == nil { sendOpen(id, stream) }
            scheduleIdle()
            return
        }
        switch frame {
        case .binary(let data):
            guard (5...(Wire.chunk + 4)).contains(data.count) else { throw URLError(.badServerResponse) }
            let id = data.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
            guard id != 0 else { throw URLError(.badServerResponse) }
            guard let stream = streams[id], stream.sentOpen else { return }
            let bytes = Data(data.dropFirst(4))
            guard stream.opened, !stream.outputEnded, bytes.count <= Wire.window - stream.pending else { throw URLError(.badServerResponse) }
            stream.pending += bytes.count
            stream.socket.send(content: bytes, contentContext: .defaultStream, isComplete: false, completion: .contentProcessed { error in
                guard self.channel === channel, self.streams[id] === stream else { return }
                guard error == nil else { self.close(id); return }
                stream.pending -= bytes.count
                self.send(Wire.control("credit", id: id, fields: ["bytes": bytes.count]))
            })
        case .text(let text):
            let value = try Wire.object(text)
            let type = value["type"] as? String
            if type == "pong" { channel.pingOutstanding = false; return }
            guard let integer = Wire.integer(value["id"]), let id = UInt32(exactly: integer), id != 0 else { throw URLError(.badServerResponse) }
            guard let stream = streams[id], stream.sentOpen else { return }
            switch type {
            case "opened" where !stream.opened && Wire.integer(value["credit"]) == Wire.window:
                stream.credit = Wire.window
                opened(id, stream) { self.read(id, stream) }
            case "credit" where stream.opened:
                guard let bytes = Wire.integer(value["bytes"]), bytes > 0, bytes <= Wire.window - stream.credit else { throw URLError(.badServerResponse) }
                stream.credit += bytes
                read(id, stream)
            case "fin" where stream.opened && !stream.outputEnded:
                stream.outputEnded = true
                stream.socket.send(content: nil, contentContext: .defaultStream, isComplete: true, completion: .contentProcessed { error in
                    guard self.streams[id] === stream else { return }
                    stream.outputFlushed = error == nil
                    if error != nil || stream.inputEnded || stream.remoteClosed { self.close(id, notify: error != nil) }
                })
            case "close":
                if !stream.opened { reject(id) }
                else if !stream.outputEnded || stream.outputFlushed { close(id, notify: false) }
                else { stream.remoteClosed = true }
            default: throw URLError(.badServerResponse)
            }
        }
    }

    private func read(_ id: UInt32, _ stream: Stream) {
        guard streams[id] === stream, !stream.reading, !stream.inputEnded, !stream.remoteClosed, stream.credit > 0 else { return }
        stream.reading = true
        let maximum = min(Wire.chunk - (stream.aliasHandshake?.count ?? 0), stream.credit)
        stream.socket.receive(minimumIncompleteLength: 1, maximumLength: maximum) { data, _, ended, error in
            guard self.streams[id] === stream, !stream.remoteClosed else { return }
            stream.reading = false
            guard error == nil else { self.close(id); return }
            var payload = data
            if let alias = self.webSocketAlias, var handshake = stream.aliasHandshake {
                if let data { handshake.append(data) }
                if let header = handshake.range(of: Wire.LoopbackWebSocketAlias.headerEnd) {
                    guard let rewritten = alias.handshake(handshake, header: header), rewritten.count <= Wire.chunk else { self.close(id); return }
                    stream.aliasHandshake = nil
                    payload = rewritten
                } else {
                    guard !ended, handshake.count < Wire.chunk else { self.close(id); return }
                    stream.aliasHandshake = handshake
                    self.read(id, stream)
                    return
                }
            }
            if let data = payload, !data.isEmpty {
                stream.credit -= data.count
                self.send(Wire.binary(id, data))
            }
            if ended {
                stream.inputEnded = true
                self.send(Wire.control("fin", id: id))
                if stream.outputFlushed { self.close(id, notify: false) }
            } else { self.read(id, stream) }
        }
    }

    private func close(_ id: UInt32, notify: Bool = true) {
        guard let stream = streams.removeValue(forKey: id) else { return }
        stream.socket.cancel()
        stream.direct?.cancel()
        guard stream.target != nil, stream.direct == nil else { return }
        remoteCount -= 1
        if notify && stream.sentOpen { send(Wire.control("close", id: id)) }
        scheduleIdle()
    }

    private func scheduleIdle() {
        guard remoteCount == 0, let channel, channel.idle == nil else { return }
        guard channel.ready else { endChannel(); return }
        let idle = DispatchWorkItem { [weak self, weak channel] in
            guard let self, let channel, self.channel === channel, self.remoteCount == 0 else { return }
            self.endChannel()
        }
        channel.idle = idle
        queue.asyncAfter(deadline: .now() + idleSeconds, execute: idle)
    }

    private func loseChannel(_ channel: Channel) {
        guard self.channel === channel else { return }
        endChannel()
        failures = min(failures + 1, 6)
        retryAt = ProcessInfo.processInfo.systemUptime + min(30, Double(1 << (failures - 1)))
        for (id, stream) in streams where stream.target != nil && stream.direct == nil { close(id, notify: false) }
    }

    private func endChannel() {
        guard let old = channel else { return }
        channel = nil
        old.deadline?.cancel(); old.idle?.cancel(); old.heartbeat?.cancel()
        old.task?.cancel(); old.sendTask?.cancel()
        old.socket?.close()
    }
}
