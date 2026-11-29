import { useEvent } from '@reactuses/core';
import { useState, useEffect } from 'react';
import { getProviderLogoCandidates } from '../lib/providerBrand';

type LogoSource = 'local' | 'none';

interface UseProviderLogoReturn {
    src: string | null;
    onError: () => void;
    hasLogo: boolean;
}

const localLogoModules = import.meta.glob<string>('../assets/provider-logos/*.svg', {
    eager: true,
    import: 'default',
});

const LOCAL_PROVIDER_LOGO_MAP = new Map<string, string>();
const PRELOADED_LOGO_SRCS = new Set<string>();
const AVAILABLE_PROVIDER_LOGOS = new Set<string>();

const LOGO_ALIAS = new Map<string, string>([
    ['codex', 'openai'],
    ['chatgpt', 'openai'],
    ['claude', 'anthropic'],
    ['gemini', 'google'],
    ['antigravity', 'google'],
    ['agy', 'google'],
    ['evroc-ai', 'evroc'],
    ['evrocai', 'evroc'],
    ['ollama-cloud', 'ollama'],
    ['opencode-go', 'opencode'],
    ['grok', 'xai'],
    ['supergrok', 'xai'],
    ['zcode', 'zai-coding-plan'],
    ['wafer-ai', 'wafer.ai'],
    ['wafer', 'wafer.ai'],
]);

const normalizeProviderId = (providerId: string | null | undefined) => {
    return (providerId ?? '')
        .toLowerCase()
        .trim()
        .replace(/^models\./, '')
        .replace(/^provider\./, '')
        .replace(/\s+/g, '-');
};

const buildLogoCandidates = (providerId: string | null | undefined) => {
    const fallback = providerId?.toLowerCase().includes('magpie') ? ['magpie'] : [];
    let brandId = providerId;
    const magpie = providerId?.match(/^magpie:[^:]+:(.+)$/i);
    if (magpie) {
        try { brandId = decodeURIComponent(magpie[1]); }
        catch { return fallback; }
    }
    if (brandId && /%[0-9a-f]{2}/i.test(brandId)) {
        try { brandId = decodeURIComponent(brandId); }
        catch { /* keep the raw id; keyword matching still applies */ }
    }
    const normalized = normalizeProviderId(brandId);
    if (!normalized) {
        return fallback;
    }

    const compact = normalized.replace(/[^a-z0-9_\-./:]/g, '');
    const primary = compact.split(/[/:]/)[0] || compact;
    const candidates = [LOGO_ALIAS.get(compact), LOGO_ALIAS.get(primary), compact, primary]
        .filter((value): value is string => Boolean(value && value.length > 0));

    for (const keyword of normalized.split(/[^a-z0-9]+/)) {
        const brand = LOGO_ALIAS.get(keyword) ?? keyword;
        if (LOCAL_PROVIDER_LOGO_MAP.has(brand)) candidates.push(brand);
    }

    return [...new Set(candidates.filter((candidate) => candidate !== 'magpie')), ...fallback];
};

const resolveProviderLogoSrc = (providerId: string | null | undefined): string | null => {
    const candidates = buildLogoCandidates(providerId);
    const localResolvedId = candidates.find((candidate) => LOCAL_PROVIDER_LOGO_MAP.has(candidate)) ?? null;
    return localResolvedId ? LOCAL_PROVIDER_LOGO_MAP.get(localResolvedId) ?? null : null;
};

const preloadProviderLogo = (providerId: string | null | undefined): void => {
    if (typeof Image === 'undefined') return;
    const src = resolveProviderLogoSrc(providerId);
    if (!src || PRELOADED_LOGO_SRCS.has(src)) return;

    PRELOADED_LOGO_SRCS.add(src);
    const image = new Image();
    image.decoding = 'async';
    image.onerror = () => {
        PRELOADED_LOGO_SRCS.delete(src);
    };
    image.src = src;
    void image.decode?.().catch(() => undefined);
};

export const preloadProviderLogos = (providerIds: readonly (string | null | undefined)[]): void => {
    for (const providerId of providerIds) {
        preloadProviderLogo(providerId);
    }
};

for (const [path, url] of Object.entries(localLogoModules)) {
    const match = path.match(/provider-logos\/([^/]+)\.svg$/i);
    if (match?.[1] && url) {
        LOCAL_PROVIDER_LOGO_MAP.set(match[1].toLowerCase(), url);
        AVAILABLE_PROVIDER_LOGOS.add(match[1].toLowerCase());
    }
}

export function useProviderLogo(providerId: string | null | undefined): UseProviderLogoReturn {
    const candidates = buildLogoCandidates(providerId);
    const localResolvedId = candidates.find((candidate) => LOCAL_PROVIDER_LOGO_MAP.has(candidate)) ?? null;
    const hasLocalLogo = Boolean(localResolvedId);
    const localLogoSrc = localResolvedId ? LOCAL_PROVIDER_LOGO_MAP.get(localResolvedId) ?? null : null;

    const [source, setSource] = useState<LogoSource>(hasLocalLogo ? 'local' : 'none');

    useEffect(() => {
        setSource(hasLocalLogo ? 'local' : 'none');
    }, [hasLocalLogo, localResolvedId]);

    const handleError = useEvent(() => {
        setSource('none');
    });

    if (!localResolvedId) {
        return { src: null, onError: handleError, hasLogo: false };
    }

    if (source === 'local' && localLogoSrc) {
        return {
            src: localLogoSrc,
            onError: handleError,
            hasLogo: true,
        };
    }

    return { src: null, onError: handleError, hasLogo: false };
}
