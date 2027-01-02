package com.yee94.yuri.nsh;

import com.longbridge.nsh.NshHostReply;
import com.longbridge.nsh.NshView;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * Real Android Swarm native bridge E2E test against live TandemDirectoryServer + Gateway publisher.
 */
public final class SwarmNativeBridgeTest {
    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
    }

    private static Object invoke(NshView view, String name, Object arg) throws Exception {
        NshView.HostHandler h = view.handlers.get(name);
        check(h != null, "Missing handler: " + name);
        NshHostReply reply = new NshHostReply();
        h.handle(arg, reply);
        return reply.future.get(15, TimeUnit.SECONDS);
    }

    private static Map<String, Object> postControlJson(String url, Map<String, Object> body) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) URI.create(url).toURL().openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        try (OutputStream out = conn.getOutputStream()) {
            out.write(RuntimeBridgeJson.stringify(body).getBytes(StandardCharsets.UTF_8));
        }
        int status = conn.getResponseCode();
        byte[] respBytes = (status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream()).readAllBytes();
        conn.disconnect();
        check(status == 200, "Control POST failed: " + url + " HTTP " + status);
        return RuntimeBridgeJson.object(RuntimeBridgeJson.parse(new String(respBytes, StandardCharsets.UTF_8)));
    }

    private static void postControl(String url, Map<String, Object> body) throws Exception {
        postControlJson(url, body);
    }

    private static boolean isLowerHex64(String value) {
        if (value == null || value.length() != 64) return false;
        for (int i = 0; i < 64; i++) {
            char c = value.charAt(i);
            if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
        }
        return true;
    }

    private static void expectReject(String label, String expectedCode, String forbidSecret, NshView view, String handler, Object arg) {
        try {
            invoke(view, handler, arg);
            throw new AssertionError("FAIL: Expected failure for " + label);
        } catch (AssertionError ae) {
            throw ae;
        } catch (Exception e) {
            String msg = e.getMessage() == null ? "" : e.getMessage();
            check(msg.contains(expectedCode), "Expected " + expectedCode + " for " + label + ", got: " + msg);
            if (forbidSecret != null && !forbidSecret.isEmpty()) {
                check(!msg.contains(forbidSecret), "Secret leaked into error for " + label);
            }
        }
    }

    private static void verifyDeepLinkInbox(String issuerId) {
        String ticket = "a".repeat(64);
        String validLogin = "yuri://login?issuer=" + issuerId + "&ticket=" + ticket;
        String reversedLogin = "yuri://login?ticket=" + ticket + "&issuer=" + issuerId;

        // Cold launch: buffered in memory until BOTH visible and deepLink.ready
        DeepLinkInbox cold = new DeepLinkInbox();
        check(cold.receive(validLogin) && cold.pendingLinkIsLogin(), "Cold valid login link must be accepted");
        check(cold.takeReady() == null, "Must not deliver before visible + ready");
        cold.setVisible(true);
        check(cold.takeReady() == null, "Must not deliver before deepLink.ready");
        cold.markReady();
        check(validLogin.equals(cold.takeReady()), "Cold login link must be delivered verbatim");
        check(cold.takeReady() == null && !cold.hasPendingLink(), "Delivered login link must never replay");

        // Hot launch: already visible + ready -> immediate one-shot delivery
        check(cold.receive(reversedLogin), "Hot reversed login link must be accepted");
        check(reversedLogin.equals(cold.takeReady()), "Hot login link must be delivered verbatim");
        check(cold.takeReady() == null, "Hot login link must not replay");

        // Reload/destroy clears undelivered login ticket
        DeepLinkInbox reloadBox = new DeepLinkInbox();
        check(reloadBox.receive(validLogin), "Expected pending login");
        reloadBox.clearLogin();
        reloadBox.setVisible(true);
        reloadBox.markReady();
        check(reloadBox.takeReady() == null, "Cleared login link must not replay");

        String[] rejectedLinks = new String[] {
            "yuri://connect?v=2&p=abc",
            "otherapp://connect?v=2&p=abc",
            "otherapp://login?issuer=" + issuerId + "&ticket=" + ticket,
            "yuri://login?issuer=" + issuerId + "&ticket=" + ticket + "&directory=https://evil.example",
            "yuri://login?issuer=" + issuerId + "&issuer=" + issuerId + "&ticket=" + ticket,
            "yuri://login/extra?issuer=" + issuerId + "&ticket=" + ticket,
            "yuri://login?issuer=" + issuerId.toUpperCase(java.util.Locale.ROOT) + "&ticket=" + ticket,
            "yuri://login?issuer=" + issuerId + "&ticket=short",
            "https://evil.example/login?issuer=" + issuerId + "&ticket=" + ticket,
        };
        for (String bad : rejectedLinks) {
            check(!DeepLinkInbox.isAccepted(bad), "DeepLinkInbox must reject invalid/legacy link");
        }
        check(DeepLinkInbox.isAccepted("yuri://session/sess-1?directory=%2Ftmp"), "Must accept session deep link");
        check(DeepLinkInbox.isAccepted("yuri://settings?section=swarm"), "Must accept settings deep link");
    }

    @SuppressWarnings("unchecked")
    public static void main(String[] args) throws Exception {
        Path androidDir = Path.of(args[0]);
        // 0. Zero-VPN static check
        String manifest = Files.readString(androidDir.resolve("AndroidManifest.xml"));
        check(!manifest.contains("VpnService") && !manifest.contains("BIND_VPN_SERVICE"), "Manifest must not declare VpnService");

        NshView view = new NshView();
        SwarmNetworkBridge bridge = new SwarmNetworkBridge();
        bridge.install(view);
        bridge.setForeground(true);

        // 1. Truthful unconfigured status
        Map<String, Object> initial = (Map<String, Object>) invoke(view, "swarm.status", null);
        check(Boolean.FALSE.equals(initial.get("available")), "Unconfigured must be available=false");
        check(Boolean.FALSE.equals(initial.get("connected")), "Unconfigured must be connected=false");
        check(Boolean.TRUE.equals(initial.get("vpnFree")), "Must report vpnFree=true");

        if (args.length < 7) {
            // Standalone mode without external TandemDirectoryServer: verify local validation & lifecycle
            try {
                invoke(view, "swarm.request", Map.of(
                    "service", "catalog", "instanceId", "i", "deviceId", "d", "offerId", "o",
                    "path", "local", "endpoint", "127.0.0.1:1", "method", "POST", "requestPath", "/page"
                ));
                throw new AssertionError("Expected unconfigured request to fail");
            } catch (Exception e) {
                check(e.getMessage().contains("unavailable"), "Expected unavailable: " + e.getMessage());
            }
            bridge.shutdown();
            System.out.println("OK: Android SwarmNativeBridgeTest standalone checks passed");
            return;
        }

        String directoryUrl = args[1];
        String expectedIssuerId = args[2];
        String accountId = args[3];
        String networkId = args[4];
        String controlBase = args[5];
        String refusedPort = args[6];

        TandemCrypto.verifyNativeSdk();
        long caps = dev.yee94.tandem.TandemNative.capabilities();
        boolean nativeSelection = (caps & 0x40) != 0;
        System.out.println("YR12 JNI SDK caps=0x" + Long.toHexString(caps));
        verifyDeepLinkInbox(expectedIssuerId);

        // 2a. Security: default refuses unverified directory (missing or mismatched issuerId)
        try {
            invoke(view, "swarm.configure", Map.of("directoryUrl", directoryUrl, "displayName", "Android Unverified"));
            throw new AssertionError("Must reject custom directory without pinned issuerId");
        } catch (Exception expected) {
            check(expected.getMessage() != null && expected.getMessage().contains("denied"), "Expected denied for missing issuerId: " + expected);
        }
        try {
            invoke(view, "swarm.configure", Map.of(
                "directoryUrl", directoryUrl,
                "issuerId", "0000000000000000000000000000000000000000000000000000000000000000",
                "displayName", "Android Wrong Issuer"
            ));
            throw new AssertionError("Must reject custom directory with mismatched issuerId");
        } catch (Exception expected) {
            check(expected.getMessage() != null && expected.getMessage().contains("denied"), "Expected denied for mismatched issuerId: " + expected);
        }

        // 2b. Built-in profile auto-configures without URL/issuer/relay & supports real register -> signOut -> recover
        NshView builtInView = new NshView();
        SwarmNetworkBridge.BuiltInProfile builtInProfile = new SwarmNetworkBridge.BuiltInProfile(
            directoryUrl, expectedIssuerId, SwarmStreamTransport.deriveRelayUrl(directoryUrl)
        );
        SwarmNetworkBridge builtInBridge = new SwarmNetworkBridge(null, builtInProfile);
        builtInBridge.install(builtInView);
        builtInBridge.setForeground(true);
        Map<String, Object> biStatus = (Map<String, Object>) invoke(builtInView, "swarm.status", null);
        check(Boolean.TRUE.equals(biStatus.get("available")), "Built-in profile must be available=true: " + biStatus);
        check(Boolean.TRUE.equals(biStatus.get("hasBuiltInProfile")), "hasBuiltInProfile must be true");
        check(Boolean.TRUE.equals(biStatus.get("usingBuiltInProfile")), "usingBuiltInProfile must be true");
        check(Boolean.FALSE.equals(biStatus.get("connected")), "Signed-out must be connected=false");
        Map<String, Object> regOut = (Map<String, Object>) invoke(builtInView, "swarm.account.register", Map.of(
            "accountId", "android-recover-test",
            "displayName", "Android BuiltIn Register"
        ));
        check("active".equals(regOut.get("state")), "Built-in profile register failed: " + regOut);
        String recNetId = String.valueOf(regOut.get("networkId"));
        String recKey = String.valueOf(regOut.get("accountRecoveryKey"));
        check(recNetId != null && !recNetId.isEmpty() && recKey != null && !recKey.isEmpty(), "Missing networkId or recoveryKey");
        invoke(builtInView, "swarm.account.signOut", Map.of("confirmRecoveryOrTransfer", true));
        Map<String, Object> recOut = (Map<String, Object>) invoke(builtInView, "swarm.account.recover", Map.of(
            "accountId", "android-recover-test",
            "networkId", recNetId,
            "accountRecoveryKey", recKey,
            "expectedEpoch", 1,
            "displayName", "Android Recovered Device"
        ));
        check("active".equals(recOut.get("state")), "Real recover failed: " + recOut);
        Map<String, Object> recStatus = (Map<String, Object>) invoke(builtInView, "swarm.status", null);
        check(Boolean.TRUE.equals(recStatus.get("connected")), "Expected connected=true after real recover: " + recStatus);

        // 2b-ticket. Login ticket security & full lifecycle on Android (createLoginTicket + redeemLoginTicket)
        Map<String, Object> hostTicketRes = postControlJson(controlBase + "/create-ticket", Map.of());
        String hostTicket = RuntimeBridgeJson.string(hostTicketRes.get("ticket"));
        check(isLowerHex64(hostTicket), "Control server did not issue valid 64-hex ticket");

        NshView ticketJoinView = new NshView();
        SwarmNetworkBridge ticketJoinBridge = new SwarmNetworkBridge(null, builtInProfile);
        ticketJoinBridge.install(ticketJoinView);
        ticketJoinBridge.setForeground(true);
        check(ticketJoinBridge.persistedWriteCountForTesting() == 0, "Unlogged-in bridge must not persist");

        expectReject("signed-out createLoginTicket", "not_signed_in", null, ticketJoinView, "swarm.account.createLoginTicket", Map.of());
        expectReject("non-empty createLoginTicket", "invalid_argument", null, builtInView, "swarm.account.createLoginTicket", Map.of("issuerId", expectedIssuerId));

        // Pre-flight rejections MUST happen BEFORE submitting the ticket (ticket stays unconsumed)
        expectReject("invalid ticket format", "invalid_ticket", "NOT_HEX_SECRET_12345", ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", "NOT_HEX_SECRET_12345", "issuerId", expectedIssuerId));
        String wrongIssuer = "f".repeat(64);
        expectReject("mismatched issuerId", "issuer_mismatch", hostTicket, ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", wrongIssuer));
        expectReject("forbidden accountId", "invalid_argument", hostTicket, ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId, "accountId", "victim"));
        expectReject("forbidden networkId", "invalid_argument", hostTicket, ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId, "networkId", "net-victim"));
        expectReject("forbidden directoryUrl", "invalid_argument", hostTicket, ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId, "directoryUrl", "https://evil.example"));
        expectReject("forbidden relayUrl", "invalid_argument", hostTicket, ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId, "relayUrl", "wss://evil.example"));
        expectReject("forbidden useBuiltIn", "invalid_argument", hostTicket, ticketJoinView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId, "useBuiltIn", true));

        // Already signed-in device MUST refuse implicit account switch before consuming ticket
        expectReject("already signed in refuse switch", "already_signed_in", hostTicket, builtInView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId));
        Map<String, Object> stillBuiltIn = (Map<String, Object>) invoke(builtInView, "swarm.status", null);
        check(Boolean.TRUE.equals(stillBuiltIn.get("connected")), "Active session must remain connected");
        check("android-recover-test".equals(((Map<String, Object>) stillBuiltIn.get("self")).get("accountId")),
            "Active account must not change on rejected redeem");

        // Unlogged-in Android device redeems the UNCONSUMED hostTicket -> pending only, zero resources, zero persistence
        Map<String, Object> redeemed = (Map<String, Object>) invoke(ticketJoinView, "swarm.account.redeemLoginTicket", Map.of(
            "ticket", hostTicket,
            "issuerId", expectedIssuerId,
            "displayName", "Android Ticket Joiner"
        ));
        check("pending".equals(redeemed.get("state")), "Expected pending state from redeemLoginTicket");
        check(accountId.equals(redeemed.get("accountId")), "Expected top-level accountId");
        check(networkId.equals(redeemed.get("networkId")), "Expected top-level networkId");
        Map<String, Object> ticketJoinReq = (Map<String, Object>) redeemed.get("joinRequest");
        String ticketJoinReqId = String.valueOf(ticketJoinReq.get("requestId"));
        String ticketJoinDeviceId = String.valueOf(redeemed.get("deviceId"));
        check(ticketJoinBridge.persistedWriteCountForTesting() == 0 && ticketJoinBridge.lastPersistedJsonForTesting() == null,
            "Pending ticket login must not persist");
        check(ticketJoinBridge.currentCredentialSnapshot() == null, "Pending joiner must have zero credentials");
        Map<String, Object> pendingStatus = (Map<String, Object>) invoke(ticketJoinView, "swarm.status", null);
        check(Boolean.FALSE.equals(pendingStatus.get("connected")) && "pending".equals(pendingStatus.get("accountState")),
            "Pending ticket joiner must not be connected");
        expectReject("pending watch blocked", "unavailable", null, ticketJoinView, "swarm.watch", Map.of("service", "catalog", "major", 1));
        expectReject("pending createLoginTicket blocked", "not_signed_in", null, ticketJoinView, "swarm.account.createLoginTicket", Map.of());

        // Single-use replay check on another unlogged-in Android device
        NshView replayView = new NshView();
        SwarmNetworkBridge replayBridge = new SwarmNetworkBridge(null, builtInProfile);
        replayBridge.install(replayView);
        replayBridge.setForeground(true);
        expectReject("replayed ticket rejected", "denied", hostTicket, replayView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", hostTicket, "issuerId", expectedIssuerId));

        // Host A approves -> claimDecision activates and persists WITHOUT storing ticket
        postControl(controlBase + "/approve", Map.of("joinRequestId", ticketJoinReqId));
        Map<String, Object> ticketClaimed = (Map<String, Object>) invoke(ticketJoinView, "swarm.account.claimDecision", Map.of());
        check("active".equals(ticketClaimed.get("state")), "Expected active after approving ticket join request");
        check(ticketJoinBridge.persistedWriteCountForTesting() >= 1
            && ticketJoinBridge.lastPersistedJsonForTesting() != null
            && !ticketJoinBridge.lastPersistedJsonForTesting().contains(hostTicket),
            "Active session must persist without storing raw login ticket");

        // Active Android device creates two distinct 64-hex tickets
        Map<String, Object> androidTicket1Res = (Map<String, Object>) invoke(ticketJoinView, "swarm.account.createLoginTicket", Map.of());
        Map<String, Object> androidTicket2Res = (Map<String, Object>) invoke(ticketJoinView, "swarm.account.createLoginTicket", Map.of());
        String androidTicket1 = RuntimeBridgeJson.string(androidTicket1Res.get("ticket"));
        String androidTicket2 = RuntimeBridgeJson.string(androidTicket2Res.get("ticket"));
        check(isLowerHex64(androidTicket1) && isLowerHex64(androidTicket2) && !androidTicket1.equals(androidTicket2),
            "createLoginTicket must return distinct 64-hex tickets");
        check(expectedIssuerId.equals(androidTicket1Res.get("issuerId")), "createLoginTicket must include trusted issuerId");
        check(((Number) androidTicket1Res.get("expiresAt")).longValue() > System.currentTimeMillis(), "expiresAt must be in the future");

        // Reject path: replayView redeems androidTicket1 -> Host rejects -> claimDecision returns rejected & zero persistence
        Map<String, Object> rejRedeem = (Map<String, Object>) invoke(replayView, "swarm.account.redeemLoginTicket", Map.of(
            "ticket", androidTicket1,
            "issuerId", expectedIssuerId,
            "displayName", "Android Rejected Joiner"
        ));
        check("pending".equals(rejRedeem.get("state")), "Expected pending state for reject test");
        String rejReqId = String.valueOf(((Map<String, Object>) rejRedeem.get("joinRequest")).get("requestId"));
        postControl(controlBase + "/reject", Map.of("joinRequestId", rejReqId));
        Map<String, Object> rejClaim = (Map<String, Object>) invoke(replayView, "swarm.account.claimDecision", Map.of());
        check("rejected".equals(rejClaim.get("state")), "Expected rejected after Host reject");
        check(replayBridge.persistedWriteCountForTesting() == 0 && replayBridge.lastPersistedJsonForTesting() == null,
            "Rejected joiner must remain unpersisted");

        // Epoch change (from /reject above) invalidated androidTicket2
        expectReject("epoch-invalidated ticket rejected", "denied", androidTicket2, replayView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", androidTicket2, "issuerId", expectedIssuerId));

        // Issuer revocation invalidates newly issued ticket
        Map<String, Object> beforeRevokeRes = (Map<String, Object>) invoke(ticketJoinView, "swarm.account.createLoginTicket", Map.of());
        String beforeRevokeTicket = RuntimeBridgeJson.string(beforeRevokeRes.get("ticket"));
        check(isLowerHex64(beforeRevokeTicket), "Expected valid ticket before revoke");
        ticketJoinBridge.setForeground(false);
        postControl(controlBase + "/revoke", Map.of("targetDeviceId", ticketJoinDeviceId));
        ticketJoinBridge.setForeground(true);
        var revoked = (Map<?, ?>) invoke(ticketJoinView, "swarm.status", null);
        check("revoked".equals(revoked.get("accountState")) && ticketJoinBridge.lastPersistedJsonForTesting() == null,
            "YR12 missed revocation after resume: " + revoked.get("accountState"));
        System.out.println("YR12 Android revoked while suspended / resume");
        expectReject("revoked-issuer ticket rejected", "denied", beforeRevokeTicket, replayView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", beforeRevokeTicket, "issuerId", expectedIssuerId));

        // Issuer signOut invalidates ticket AND clears persisted session
        Map<String, Object> beforeSignOutRes = (Map<String, Object>) invoke(builtInView, "swarm.account.createLoginTicket", Map.of());
        String beforeSignOutTicket = RuntimeBridgeJson.string(beforeSignOutRes.get("ticket"));
        check(isLowerHex64(beforeSignOutTicket), "Expected valid ticket before signOut");
        int clearsBefore = builtInBridge.persistedClearCountForTesting();
        invoke(builtInView, "swarm.account.signOut", Map.of("confirmRecoveryOrTransfer", true));
        check(builtInBridge.persistedClearCountForTesting() > clearsBefore && builtInBridge.lastPersistedJsonForTesting() == null,
            "signOut must clear persisted session");
        expectReject("signed-out issuer ticket rejected", "denied", beforeSignOutTicket, replayView, "swarm.account.redeemLoginTicket",
            Map.of("ticket", beforeSignOutTicket, "issuerId", expectedIssuerId));

        replayBridge.shutdown();
        ticketJoinBridge.shutdown();
        builtInBridge.shutdown();

        // 2c. Configure custom self-hosted directory with pinned issuerId (verified against /v1/issuer)
        Map<String, Object> cfg = (Map<String, Object>) invoke(view, "swarm.configure", Map.of(
            "directoryUrl", directoryUrl,
            "issuerId", expectedIssuerId,
            "displayName", "Android Real Device"
        ));
        check(Boolean.TRUE.equals(cfg.get("available")), "Configured must be available=true");
        check(Boolean.FALSE.equals(cfg.get("connected")), "Signed-out must be connected=false");
        check(Boolean.FALSE.equals(cfg.get("usingBuiltInProfile")), "Custom dir must have usingBuiltInProfile=false");
        check(expectedIssuerId.equals(cfg.get("issuerId")), "IssuerId mismatch");

        // 3. Real signIn -> pending approval
        boolean startDisabled = "1".equals(System.getenv("YURI_TANDEM_TEST_REENABLE"));
        if (startDisabled) invoke(view, "swarm.configure", Map.of("directoryUrl", directoryUrl, "issuerId", expectedIssuerId, "allowRelay", false));
        Map<String, Object> signIn = (Map<String, Object>) invoke(view, "swarm.account.signIn", Map.of(
            "accountId", accountId,
            "networkId", networkId,
            "displayName", "Android Real Device"
        ));
        check("pending".equals(signIn.get("state")), "Expected pending state: " + signIn);
        Map<String, Object> joinReq = (Map<String, Object>) signIn.get("joinRequest");
        String joinRequestId = String.valueOf(joinReq.get("requestId"));
        String mobileDeviceId = String.valueOf(signIn.get("deviceId"));

        // 4. Host A approves -> Android claims decision & unseals REAL sealedGrant via crypto_box_seal_open
        postControl(controlBase + "/approve", Map.of("joinRequestId", joinRequestId));
        Map<String, Object> claimed = (Map<String, Object>) invoke(view, "swarm.account.claimDecision", Map.of(
            "joinRequestId", joinRequestId
        ));
        check("active".equals(claimed.get("state")), "Expected active after claimDecision: " + claimed);

        Map<String, Object> active = (Map<String, Object>) invoke(view, "swarm.status", null);
        check(Boolean.TRUE.equals(active.get("connected")), "Expected connected=true after claimDecision: " + active);

        // 5. Real service discovery via /v1/directory/op snapshot
        Map<String, Object> profile = new LinkedHashMap<>(Map.of("directoryUrl", directoryUrl, "issuerId", expectedIssuerId));
        if (startDisabled) {
            check(Boolean.FALSE.equals(((Map<?, ?>) invoke(view, "swarm.network.state", null)).get("relayAllowed")), "YR02 sign-in reopened relay");
            invoke(view, "swarm.configure", Map.of("directoryUrl", directoryUrl, "issuerId", expectedIssuerId, "allowRelay", true));
        }
        Path storage = Files.createTempDirectory("yr12-unreadable");
        Path damagedSession = Files.write(storage.resolve("swarm-tandem-session.enc"), new byte[]{0});
        var damaged = new SwarmNetworkBridge(storage.toFile());
        try {
            var damagedView = new NshView();
            damaged.install(damagedView);
            damaged.setForeground(true);
            invoke(damagedView, "swarm.configure", profile);
            check(Boolean.FALSE.equals(((Map<?, ?>) invoke(damagedView, "swarm.network.state", null)).get("relayAllowed")),
                "YR12 unreadable policy enabled relay");
        } finally {
            damaged.shutdown();
            Files.deleteIfExists(damagedSession);
            Files.delete(storage);
        }
        check(Boolean.TRUE.equals(((Map<?, ?>) invoke(view, "swarm.network.state", null)).get("relayAllowed")), "YR12 default relay disabled");
        Map<String, Object> watch = (Map<String, Object>) invoke(view, "swarm.watch", Map.of("service", "catalog", "major", 1));
        List<Map<String, Object>> routes = (List<Map<String, Object>>) watch.get("routes");
        check(routes != null && !routes.isEmpty(), "Expected discovered catalog routes");
        Map<String, Object> localRoute = routes.stream().filter(r -> "local".equals(r.get("path"))).findFirst().orElse(null);
        Map<String, Object> relayRoute = routes.stream().filter(r -> "relay".equals(r.get("path"))).findFirst().orElse(null);
        check((localRoute == null) == nativeSelection, "YR12 unexpected cross-device loopback eligibility");
        check(relayRoute != null, "Expected relay route");
        Map<String, Object> offer = (Map<String, Object>) relayRoute.get("offer");
        String offerId = String.valueOf(offer.get("id"));
        String targetInst = String.valueOf(offer.get("instanceId"));
        String targetDev = String.valueOf(offer.get("deviceId"));
        if (args.length > 8 && !"0".equals(args[8])) {
            var probe = Map.of("service", "catalog", "instanceId", targetInst,
                "deviceId", targetDev, "offerId", offerId, "path", "relay", "requestPath", "/page", "method", "POST",
                "body", Map.of("probe", "yr01-android"));
            var response = (Map<?, ?>) invoke(view, "swarm.request", probe);
            check(Integer.valueOf(200).equals(response.get("status")) && response.get("body") instanceof Map<?, ?> res
                && "yr01-android".equals(res.get("echo")), "YR01 incorrect device relay response");
            bridge.updateNetworkState(true, "cellular", false, true, false, true);
            expectReject("YR12 stale relay after LAN denial", "transportFailedBeforeDispatch", null, view, "swarm.request", probe);
            bridge.setForeground(false);
            bridge.updateNetworkState(true, "wifi", true, true, false, true);
            bridge.setForeground(true);
            invoke(view, "swarm.watch", Map.of("service", "catalog"));
            invoke(view, "swarm.stream.open", Map.of("service", "catalog", "instanceId", targetInst, "deviceId", targetDev,
                "offerId", offerId, "path", "relay", "requestPath", "/watch", "streamId", "resumed"));
            view.awaitEvent("swarm.stream.event", "type", "changed");
            bridge.shutdown();
            return;
        }

        // 6. Real encrypted service-v1 request over Direct TCP (local)
        Map<String, Object> directReq = new LinkedHashMap<>();
        directReq.put("service", "catalog");
        directReq.put("instanceId", targetInst);
        directReq.put("deviceId", targetDev);
        directReq.put("offerId", offerId);
        directReq.put("path", "local");
        directReq.put("endpoint", localRoute == null ? args[7] : localRoute.get("endpoint"));
        directReq.put("method", "POST");
        directReq.put("requestPath", "/page");
        directReq.put("body", Map.of("collection", "sessions"));
        Map<String, Object> directRes;
        if (nativeSelection) {
            // Test the real same-host TCP transport separately from cross-device discovery.
            var auth = bridge.currentCredentialSnapshot();
            var key = new SwarmStreamTransport.OfferKey(expectedIssuerId, accountId, networkId, "yuri", targetDev, targetInst, "catalog", offerId);
            var raw = SwarmStreamTransport.performServiceRequest(new SwarmStreamTransport.ServiceRequestSpec(auth.caller,
                auth.deviceSeed, auth.callerGrant, key, ((Number) offer.get("generation")).intValue(), (String) offer.get("revision"),
                "local", args[7], "POST", "/page", Map.of(), "{}".getBytes(StandardCharsets.UTF_8)));
            directRes = Map.of("status", raw.status, "body", RuntimeBridgeJson.parse(new String(raw.bodyData, StandardCharsets.UTF_8)));
        } else {
            directRes = (Map<String, Object>) invoke(view, "swarm.request", directReq);
        }
        check(((Number) directRes.get("status")).intValue() == 200, "Encrypted TCP status != 200: " + directRes);
        Map<String, Object> directBody = (Map<String, Object>) directRes.get("body");
        check("gw-req-android-1".equals(directBody.get("requestId")), "Unexpected TCP response body: " + directBody);

        // 7. Real encrypted service-v1 request over Tandem TCP relay (with LAN disabled!)
        bridge.updateNetworkState(true, "cellular", false, true, false, true);
        int pathEvents;
        synchronized (view) { pathEvents = view.events.size(); }
        for (int i = 0; i < 50; i++) bridge.updateNetworkState(true, "cellular", false, true, false, true);
        synchronized (view) {
            check(view.events.subList(pathEvents, view.events.size()).stream().noneMatch(ev -> "swarm.network.changed".equals(ev.getKey())),
                "YR12 unchanged path woke observers");
        }
        var blocked = new LinkedHashMap<>(directReq);
        blocked.put("path", "lan");
        expectReject("YR12 LAN denied", "transportFailedBeforeDispatch", null, view, "swarm.request", blocked);
        if (nativeSelection) expectReject("YR12 stale loopback", "transportFailedBeforeDispatch", null, view, "swarm.request", directReq);
        var network = (Map<?, ?>) invoke(view, "swarm.network.state", null);
        check(Boolean.TRUE.equals(network.get("externalVpnActive")) && Boolean.FALSE.equals(network.get("lanAllowed"))
            && Boolean.TRUE.equals(network.get("relayAllowed")), "YR12 VPN policy lost");
        System.out.println("YR12 Android injected VPN / LAN denied / duplicate path x50");
        Map<String, Object> relayReq = new LinkedHashMap<>();
        relayReq.put("service", "catalog");
        relayReq.put("instanceId", targetInst);
        relayReq.put("deviceId", targetDev);
        relayReq.put("offerId", offerId);
        relayReq.put("path", "relay");
        relayReq.put("endpoint", "https://untrusted.invalid");
        relayReq.put("method", "POST");
        relayReq.put("requestPath", "/page");
        String probe = "a跨帧".repeat(75000);
        relayReq.put("body", Map.of("collection", "sessions", "probe", probe));
        Map<String, Object> relayRes = (Map<String, Object>) invoke(view, "swarm.request", relayReq);
        check(((Number) relayRes.get("status")).intValue() == 200, "Encrypted Relay status != 200: " + relayRes);
        Map<String, Object> relayBody = (Map<String, Object>) relayRes.get("body");
        check("gw-req-android-1".equals(relayBody.get("requestId")) && probe.equals(relayBody.get("echo")),
            "Encrypted Tandem TCP relay fragmented response mismatch");

        profile.put("allowRelay", false);
        invoke(view, "swarm.configure", profile);
        profile.remove("allowRelay");
        invoke(view, "swarm.configure", profile);
        bridge.onDefaultNetworkChanged(true, "wifi", true);
        var restricted = (Map<?, ?>) invoke(view, "swarm.network.state", null);
        check(Boolean.FALSE.equals(restricted.get("relayAllowed")) && Boolean.FALSE.equals(restricted.get("lanAllowed")),
            "YR12 reconfigure reopened disabled relay or LAN");
        expectReject("YR12 cached route after opt-out", "transportFailedBeforeDispatch", null, view, "swarm.request", relayReq);
        profile.put("allowRelay", true);
        invoke(view, "swarm.configure", profile);
        System.out.println("YR12 Android default / legacy opt-out / explicit re-enable");

        // 8. Real encrypted SSE stream (/watch) over Tandem TCP relay + background suspend cleanup
        Map<String, Object> sseReq = new LinkedHashMap<>();
        sseReq.put("streamId", "android-sse-real-1");
        sseReq.put("service", "catalog");
        sseReq.put("instanceId", targetInst);
        sseReq.put("deviceId", targetDev);
        sseReq.put("offerId", offerId);
        sseReq.put("path", "relay");
        sseReq.put("endpoint", String.valueOf(relayRoute.get("endpoint")));
        sseReq.put("requestPath", "/watch");
        invoke(view, "swarm.stream.open", sseReq);
        view.awaitEvent("swarm.stream.event", "type", "changed");
        synchronized (view) {
            check(view.events.stream().anyMatch(ev -> "swarm.stream.event".equals(ev.getKey()) && ev.getValue() instanceof Map<?, ?> m
                && "changed".equals(m.get("type")) && m.get("data") instanceof Map<?, ?> d
                && "Android 加密流 🚀".equals(d.get("text"))), "Missing encrypted SSE UTF-8 event");
        }

        bridge.setForeground(false);
        boolean gotSuspended;
        synchronized (view) {
            gotSuspended = view.events.stream().anyMatch(ev ->
                "swarm.stream.closed".equals(ev.getKey()) && ev.getValue() instanceof Map<?, ?> m && "suspended".equals(m.get("reason")));
        }
        check(gotSuspended, "Expected suspended close on background");
        var before = (Number) postControlJson(controlBase + "/activity", Map.of()).get("authorityClockReads");
        long networkEvents;
        synchronized (view) {
            networkEvents = view.events.stream().filter(ev -> "swarm.network.changed".equals(ev.getKey())).count();
        }
        bridge.onDefaultNetworkChanged(true, "cellular", true);
        synchronized (view) {
            check(view.events.stream().filter(ev -> "swarm.network.changed".equals(ev.getKey())).count() == networkEvents,
                "YR12 background network wake");
        }
        expectReject("YR12 suspended request", "cancelled", null, view, "swarm.request", relayReq);
        expectReject("YR12 suspended watch", "cancelled", null, view, "swarm.watch", Map.of("service", "catalog"));
        expectReject("YR12 suspended stream", "cancelled", null, view, "swarm.stream.open", sseReq);
        for (int i = 0; i < 50; i++) {
            invoke(view, "swarm.observe", null);
            Map<?, ?> idle = (Map<?, ?>) invoke(view, "swarm.observe", Map.of("sample", true));
            check(Integer.valueOf(0).equals(idle.get("active")), "YR12 background stream retained");
        }
        var after = postControlJson(controlBase + "/activity", Map.of()).get("authorityClockReads");
        check(before.longValue() > 0 && before.equals(after), "YR12 directory activity while suspended");
        bridge.setForeground(true);
        synchronized (view) {
            var changes = view.events.stream().filter(ev -> "swarm.network.changed".equals(ev.getKey())).toList();
            check(changes.size() == networkEvents + 1 && changes.get(changes.size() - 1).getValue() instanceof Map<?, ?> latest
                && "cellular".equals(latest.get("transportType")) && Boolean.TRUE.equals(latest.get("externalVpnActive")),
                "YR12 missing resumed network state");
        }
        Map<?, ?> resumed = (Map<?, ?>) invoke(view, "swarm.request", relayReq);
        check(Integer.valueOf(200).equals(resumed.get("status")), "YR12 resume failed");
        synchronized (view) {
            check(view.events.stream().filter(ev -> "swarm.stream.closed".equals(ev.getKey()) && ev.getValue() instanceof Map<?, ?> m
                && "android-sse-real-1".equals(m.get("streamId"))).count() == 1, "YR12 duplicate SSE terminal");
        }
        System.out.println("YR12 Android suspend / observe x50 / directory clock delta 0 / resume");

        // 9. Refused TCP port -> transportFailedBeforeDispatch
        try {
            Map<String, Object> badTcp = new LinkedHashMap<>(directReq);
            badTcp.put("offerId", "probe-refused-offer");
            badTcp.put("endpoint", "127.0.0.1:" + refusedPort);
            invoke(view, "swarm.request", badTcp);
            throw new AssertionError("Expected refused port to throw");
        } catch (Exception e) {
            check(e.getMessage().contains("transportFailedBeforeDispatch"), "Expected transportFailedBeforeDispatch: " + e.getMessage());
        }

        // 10. Path traversal rejected
        try {
            Map<String, Object> badPath = new LinkedHashMap<>(relayReq);
            badPath.put("requestPath", "/../etc/passwd");
            invoke(view, "swarm.request", badPath);
            throw new AssertionError("Expected traversal to throw");
        } catch (Exception e) {
            check(e.getMessage().contains("denied"), "Expected denied: " + e.getMessage());
        }

        Map<?, ?> observed = (Map<?, ?>) invoke(view, "swarm.observe", Map.of("sample", true));
        check(((Number) observed.get("sent")).longValue() > 0 && ((Number) observed.get("received")).longValue() > 0,
            "Expected bidirectional service bytes after direct, relay and SSE");
        // 11. Real revocation: Host A revokes Android device -> rejected with revoked
        postControl(controlBase + "/revoke", Map.of("targetDeviceId", mobileDeviceId));
        view.awaitEvent("swarm.status.changed", "reason", "revoked");
        try {
            invoke(view, "swarm.request", nativeSelection ? relayReq : directReq);
            throw new AssertionError("Expected revoked device to be rejected");
        } catch (Exception e) {
            check(e.getMessage().contains("revoked"), "Expected revoked error: " + e.getMessage());
        }

        bridge.shutdown();
        System.out.println("OK: Android JNI host Tandem E2E (login, approval, discovery, TCP, relay, SSE, revocation)");
    }
}
