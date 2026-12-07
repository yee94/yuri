package com.yee94.yuri.nsh;

import android.os.Handler;
import android.os.Looper;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import java.util.function.Consumer;

/**
 * Android {@code androidx.webkit.ProxyController} adapter for {@link GuiNetworkLeases}.
 * Routes WebView traffic (including loopback and intranet hosts via {@code removeImplicitRules})
 * through the local SOCKS5 gateway while a plugin or HTML preview lease is active, and clears
 * the override once the last lease is released or revoked.
 */
final class GuiNetworkProxy implements GuiNetworkLeases.ProxyHook {
    static final GuiNetworkProxy INSTANCE = new GuiNetworkProxy();

    private final Handler main = new Handler(Looper.getMainLooper());

    private GuiNetworkProxy() {}

    @Override public boolean isSupported() {
        try {
            return WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE);
        } catch (Throwable unavailable) {
            return false;
        }
    }

    @Override public void apply(int port, Runnable onApplied, Consumer<Throwable> onFailed) {
        onMain(() -> {
            try {
                ProxyConfig config = new ProxyConfig.Builder()
                        .addProxyRule("socks://127.0.0.1:" + port)
                        .removeImplicitRules()
                        .build();
                ProxyController.getInstance().setProxyOverride(config, Runnable::run, onApplied);
            } catch (Throwable failure) {
                onFailed.accept(failure);
            }
        });
    }

    @Override public void clear(Runnable onCleared) {
        onMain(() -> {
            try {
                if (isSupported()) {
                    ProxyController.getInstance().clearProxyOverride(Runnable::run, onCleared);
                } else {
                    onCleared.run();
                }
            } catch (Throwable ignored) {
                onCleared.run();
            }
        });
    }

    private void onMain(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) action.run();
        else main.post(action);
    }
}
