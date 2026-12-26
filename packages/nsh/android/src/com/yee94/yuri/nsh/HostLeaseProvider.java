package com.yee94.yuri.nsh;

public interface HostLeaseProvider {
    /** expected == null uses the current scope; a stale or missing scope throws a RuntimeHostScopeFailure. */
    HostLease capture(HostLease.Scope expected) throws Exception;

    default HostLease captureVoice(HostLease.Scope expected, Object remote) throws Exception {
        if (remote != null) throw new IllegalStateException("remote_voice_unavailable");
        return capture(expected);
    }
}
