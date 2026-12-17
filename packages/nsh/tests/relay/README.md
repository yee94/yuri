# Native Relay interoperability regression

From the repository root:

```sh
bunx --package vitest@4.1.11 vitest run --config packages/nsh/vitest.config.ts packages/nsh/relay-native.test.ts
```

The test requires macOS, `xcrun swiftc`, and Bun on PATH. Other environments show
an explicit skipped suite with the missing platform/toolchain in its name. Once
those tools are available, compilation and runtime failures are test failures.
There are no NSH, Simulator, external Relay, credentials, or extra dependencies.

Vitest compiles the production `ios/RelayTunnel.swift` with `Runner.swift` in Swift
5 mode and starts a loopback Bun fixture on a random port. With JDK 17+ on PATH
it also runs the Android Java transport. Scenarios include the following.

- Both native transports request WeChat, WeCom, Feishu and DingTalk settings via
  the Gateway tunnel dispatcher with a temporary mobile pairing. The same tunnel
  rejects an unauthenticated read and accepts the login cancellation request.
  Both clients check assistant capability and submit incomplete enterprise forms
  to verify that the Gateway validates the request body before opening a connection.

- Eight simultaneous 300 KB requests share one channel, cross the 64 KiB frame
  budget, and receive interleaved byte-identical responses with distinct bodies.
- SSE headers precede data; chunks split inside UTF-8 and retain exact bytes.
- A 1 MiB media range retains its byte offsets, total size, ETag, and bytes through the native Swift and Android transports.
- Cancelling a live SSE delivers `StreamAbort`; another request and the shared
  connection survive. Synchronization waits for actual data, not a startup sleep.
- Replayed ciphertext and a corrupted GCM tag on a **fresh** counter both fail
  closed. The next request establishes a fresh cryptographic session.
- HTTP bearer stays inside encrypted request headers. Missing bearer returns 401;
  the outer WebSocket accepts only public v/role/serverId routing metadata.

The fixture uses the Gateway handshake and shared tunnel codec. Assistant requests
cross the production Relay authorization gate and reach a temporary Gateway over
loopback. Other HTTP scenarios use fixture routes. Public Relay routing, real
device networking and platform account login require separate verification.

Each runner has a 10-second process deadline; compilation has 45 seconds and
fixture startup 5 seconds. All paths derive from the test location, generated
binaries live in an `os.tmpdir()` task directory, and teardown terminates the
fixture and removes that directory even after failure. Gateway data and pairing
records are scoped to that temporary directory.
