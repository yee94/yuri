package com.yee94.yuri.nsh;

import java.util.LinkedHashMap;
import java.util.Map;

/** Input projection parity with RemoteDesktopBridge.projectInput. */
public final class RemoteDesktopInputTest {
    public static void main(String[] args) throws Exception {
        Map<String, Object> pointer = input("pointer");
        pointer.put("action", "down");
        pointer.put("x", 0.25d);
        pointer.put("y", 0.75d);
        Map<String, Object> projected = RemoteDesktopBridge.projectInput(Map.of("input", pointer));
        Check.equal("pointer", projected.get("type"), "pointer type");
        Check.equal("down", projected.get("action"), "action");
        Check.equal(0.25d, projected.get("x"), "x");
        Check.equal(0.75d, projected.get("y"), "y");

        Map<String, Object> v2Pointer = input("pointer");
        v2Pointer.put("action", "click");
        v2Pointer.put("x", 0.5d);
        v2Pointer.put("y", 0.5d);
        v2Pointer.put("button", 1);
        v2Pointer.put("buttons", 4);
        v2Pointer.put("modifiers", 9);
        Map<String, Object> projectedV2Pointer = RemoteDesktopBridge.projectInput(Map.of("input", v2Pointer));
        Check.equal(1, projectedV2Pointer.get("button"), "pointer button");
        Check.equal(4, projectedV2Pointer.get("buttons"), "pointer buttons");
        Check.equal(9, projectedV2Pointer.get("modifiers"), "pointer modifiers");

        Map<String, Object> release = RemoteDesktopBridge.projectInput(Map.of("input", input("release")));
        Check.equal(1, release.size(), "release has only type");

        Map<String, Object> scroll = input("scroll");
        scroll.put("dx", 5_000d);
        scroll.put("dy", -5_000d);
        Map<String, Object> clamped = RemoteDesktopBridge.projectInput(Map.of("input", scroll));
        Check.equal(1000d, clamped.get("dx"), "dx clamp");
        Check.equal(-1000d, clamped.get("dy"), "dy clamp");

        Map<String, Object> v2Scroll = input("scroll");
        v2Scroll.put("dx", 10d);
        v2Scroll.put("dy", -20d);
        v2Scroll.put("x", 0.4d);
        v2Scroll.put("y", 0.6d);
        v2Scroll.put("modifiers", 2);
        Map<String, Object> projectedV2Scroll = RemoteDesktopBridge.projectInput(Map.of("input", v2Scroll));
        Check.equal(0.4d, projectedV2Scroll.get("x"), "scroll x");
        Check.equal(0.6d, projectedV2Scroll.get("y"), "scroll y");
        Check.equal(2, projectedV2Scroll.get("modifiers"), "scroll modifiers");

        Map<String, Object> text = input("text");
        text.put("text", "hello");
        Check.equal("hello", RemoteDesktopBridge.projectInput(Map.of("input", text)).get("text"), "text");

        Map<String, Object> key = input("key");
        key.put("key", "Enter");
        Check.equal("Enter", RemoteDesktopBridge.projectInput(Map.of("input", key)).get("key"), "key");

        Map<String, Object> keyEvent = input("keyEvent");
        keyEvent.put("action", "down");
        keyEvent.put("code", "KeyC");
        keyEvent.put("modifiers", 8);
        keyEvent.put("repeat", false);
        Map<String, Object> projectedKeyEvent = RemoteDesktopBridge.projectInput(Map.of("input", keyEvent));
        Check.equal("keyEvent", projectedKeyEvent.get("type"), "keyEvent type");
        Check.equal("down", projectedKeyEvent.get("action"), "keyEvent action");
        Check.equal("KeyC", projectedKeyEvent.get("code"), "keyEvent code");
        Check.equal(8, projectedKeyEvent.get("modifiers"), "keyEvent modifiers");
        Check.equal(Boolean.FALSE, projectedKeyEvent.get("repeat"), "keyEvent repeat");

        Map<String, Object> clipSet = input("clipboard");
        clipSet.put("action", "set");
        clipSet.put("text", "copied text");
        Map<String, Object> projectedClipSet = RemoteDesktopBridge.projectInput(Map.of("input", clipSet));
        Check.equal("clipboard", projectedClipSet.get("type"), "clipboard set type");
        Check.equal("set", projectedClipSet.get("action"), "clipboard set action");
        Check.equal("copied text", projectedClipSet.get("text"), "clipboard set text");

        Map<String, Object> clipGet = input("clipboard");
        clipGet.put("action", "get");
        Map<String, Object> projectedClipGet = RemoteDesktopBridge.projectInput(Map.of("input", clipGet));
        Check.equal("get", projectedClipGet.get("action"), "clipboard get action");
        Check.equal(2, projectedClipGet.size(), "clipboard get omits text");

        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", input("drag"))), "unknown type");
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of()), "missing input");
        Map<String, Object> badPointer = input("pointer");
        badPointer.put("action", "down");
        badPointer.put("x", 1.5d);
        badPointer.put("y", 0.5d);
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badPointer)), "x range");
        Map<String, Object> badButton = input("pointer");
        badButton.put("action", "down");
        badButton.put("x", 0.5d);
        badButton.put("y", 0.5d);
        badButton.put("button", 3);
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badButton)), "pointer button range");
        Map<String, Object> badPointerMod = input("pointer");
        badPointerMod.put("action", "down");
        badPointerMod.put("x", 0.5d);
        badPointerMod.put("y", 0.5d);
        badPointerMod.put("modifiers", 32);
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badPointerMod)), "pointer modifiers range");
        Map<String, Object> badKey = input("key");
        badKey.put("key", "F1");
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badKey)), "key allowlist");
        Map<String, Object> badKeyEventCode = input("keyEvent");
        badKeyEventCode.put("action", "down");
        badKeyEventCode.put("code", "F13");
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badKeyEventCode)), "keyEvent code allowlist");
        Map<String, Object> badKeyEventAction = input("keyEvent");
        badKeyEventAction.put("action", "press");
        badKeyEventAction.put("code", "KeyA");
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badKeyEventAction)), "keyEvent action");
        Map<String, Object> badClipTooLong = input("clipboard");
        badClipTooLong.put("action", "set");
        badClipTooLong.put("text", "a".repeat(65_537));
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badClipTooLong)), "clipboard max bytes");
        Map<String, Object> badClipGetText = input("clipboard");
        badClipGetText.put("action", "get");
        badClipGetText.put("text", "unexpected");
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", badClipGetText)), "clipboard get rejects text");
        Map<String, Object> emptyText = input("text");
        emptyText.put("text", "");
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", emptyText)), "empty text");
        Map<String, Object> longText = input("text");
        longText.put("text", "x".repeat(1025));
        Check.failure("invalid_message", () -> RemoteDesktopBridge.projectInput(Map.of("input", longText)), "text bound");
        System.out.println("RemoteDesktopInputTest OK");
    }

    private static Map<String, Object> input(String type) {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("type", type);
        return value;
    }
}
