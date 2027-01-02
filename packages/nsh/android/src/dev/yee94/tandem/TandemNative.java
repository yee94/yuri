package dev.yee94.tandem;

/**
 * Official JNI declarations for Tandem Embedded Network SDK (tandem.network/1).
 * Backed directly by libtandem_sdk.so and libtandem_jni.so from Tandem-SDK-android-arm64.
 * Strictly isolated from VpnService / TUN — requires only ordinary INTERNET permission.
 */
public final class TandemNative {
    public static final int ABI_MAJOR = 1;
    public static final long CAP_BASE = 0x3FL;
    public static final long CAP_ADAPTIVE_ROUTING = 0x40L;
    public static final long CAP_RELAY_SET = 0x80L;
    public static final long CAP_RELAY_CHAIN = 0x100L;
    public static final long CAP_ALL = CAP_BASE | CAP_ADAPTIVE_ROUTING | CAP_RELAY_SET | CAP_RELAY_CHAIN;

    static {
        System.loadLibrary("tandem_sdk");
        System.loadLibrary("tandem_jni");
    }

    private TandemNative() {}

    public static native int threadEnter();
    public static native void threadLeave();
    public static native int abiMajor();
    public static native long capabilities();
    public static native long networkOpen(byte[] configUtf8);
    public static native byte[] networkOp(long handle, byte[] reqUtf8);
    public static native int networkClose(long handle);
}
