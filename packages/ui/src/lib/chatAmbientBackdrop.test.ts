import { describe, expect, it } from 'vitest';
import {
  buildChatAmbientArtworkSvg,
  buildChatAmbientArtworkUri,
  CHAT_AMBIENT_BACKDROP_IDS,
  CHAT_AMBIENT_BACKDROP_PROFILES,
  chatAmbientBackdropSeedFromKey,
  isChatAmbientBackdropId,
  pickChatAmbientBackdropId,
  resolveChatAmbientBackdropPresentation,
  resolveChatAmbientElementDimensions,
} from './chatAmbientBackdrop';

describe('chatAmbientBackdrop', () => {
  it('defines 6 diverse curated Perler-bead scenes with restrained lighting, rigged motion, and calm idle/loading cadence', () => {
    expect(CHAT_AMBIENT_BACKDROP_IDS).toHaveLength(6);

    const layoutSignatures = new Set<string>();
    let scenesWithLightWash = 0;
    let scenesWithoutGlow = 0;

    for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
      const profile = CHAT_AMBIENT_BACKDROP_PROFILES[id];
      expect(profile.id).toBe(id);

      const lightElements = profile.elements.filter(el => el.role === 'light');
      const glintElements = profile.elements.filter(el => el.role === 'glint');
      const heroElements = profile.elements.filter(el => el.role === 'hero');
      expect(heroElements.length).toBe(1);
      expect(profile.elements.some(el => el.mobileVisible)).toBe(true);

      if (lightElements.length > 0) scenesWithLightWash += 1;
      if (lightElements.length === 0 && glintElements.length === 0) scenesWithoutGlow += 1;

      const hero = heroElements[0]!;
      layoutSignatures.add(
        `${hero.anchor}:${hero.size?.widthRatio}:${hero.size?.aspectRatio}:${lightElements.length}:${glintElements.length}:${profile.elements.length}`,
      );

      for (const el of profile.elements) {
        let elementHasAnimatedTrack = false;
        if (el.rigMotion) {
          elementHasAnimatedTrack = true;
          expect(el.rigMotion.loading.duration).toBeGreaterThanOrEqual(5000);
          expect(el.rigMotion.loading.duration).toBeLessThan(el.rigMotion.idle.duration * 0.65);
          expect(el.rigMotion.idle.keyframes.length).toBeGreaterThanOrEqual(3);
          expect(el.rigMotion.loading.keyframes.length).toBeGreaterThanOrEqual(3);
        }

        for (const part of el.parts) {
          if (part.idle || part.loading) {
            expect(part.idle).toBeDefined();
            expect(part.loading).toBeDefined();
            elementHasAnimatedTrack = true;
            expect(part.loading!.duration).toBeGreaterThanOrEqual(5000);
            expect(part.loading!.duration).toBeLessThan(part.idle!.duration * 0.65);
            expect(part.idle!.keyframes.length).toBeGreaterThanOrEqual(3);
            expect(part.loading!.keyframes.length).toBeGreaterThanOrEqual(3);
          }

          const darkSvg = buildChatAmbientArtworkSvg(id, part.artworkKey, true);
          const lightSvg = buildChatAmbientArtworkSvg(id, part.artworkKey, false);
          expect(darkSvg).toContain('<svg ');
          expect(lightSvg).not.toBe(darkSvg);
          if (part.artworkKey.startsWith('light:')) {
            // Strictly soft feathered radial ellipses — never hard polygon light beams.
            expect(darkSvg).toContain('<radialGradient');
            expect(darkSvg).not.toContain('<polygon');
          } else if (part.artworkKey.startsWith('glint:')) {
            expect(darkSvg).toContain('<radialGradient');
            expect(darkSvg).toContain('<path ');
          } else {
            // Authentic hollow Perler beads (fill="none" rings + specular highlight arcs).
            expect(darkSvg).toContain('fill="none"');
            expect(darkSvg).toContain('<circle ');
            expect(darkSvg).toContain('<path ');
          }

          expect(buildChatAmbientArtworkUri(id, part.artworkKey, true)).toBe(
            buildChatAmbientArtworkUri(id, part.artworkKey, true),
          );
        }

        expect(elementHasAnimatedTrack).toBe(true);
      }
    }

    // All 6 scenes have distinct layouts, and most scenes intentionally omit glow washes.
    expect(layoutSignatures.size).toBe(6);
    expect(scenesWithLightWash).toBe(1);
    expect(scenesWithoutGlow).toBeGreaterThanOrEqual(4);
  });

  it('scales responsive element dimensions smoothly across desktop resize and mobile bounds', () => {
    const whaleSize = CHAT_AMBIENT_BACKDROP_PROFILES['whale-deep'].elements.find(
      el => el.role === 'hero',
    )!.size!;
    const narrow = resolveChatAmbientElementDimensions(whaleSize, 720, 620, false);
    const wide = resolveChatAmbientElementDimensions(whaleSize, 1600, 960, false);
    const mobile = resolveChatAmbientElementDimensions(whaleSize, 390, 844, true);

    expect(wide.width).toBeGreaterThan(narrow.width);
    expect(wide.width).toBeLessThanOrEqual(whaleSize.maxWidth);
    expect(mobile.width).toBeLessThan(narrow.width);

    // Tall vertical bamboo scroll stays safely capped on short windows.
    const bambooSize = CHAT_AMBIENT_BACKDROP_PROFILES['bamboo-grove'].elements.find(
      el => el.role === 'hero',
    )!.size!;
    const shortWindow = resolveChatAmbientElementDimensions(bambooSize, 1400, 460, false);
    expect(shortWindow.height).toBeLessThanOrEqual(Math.round(460 * (bambooSize.maxHeightRatio ?? 0.56)));
  });

  it('deterministically assigns sessions across all 6 scenes and avoids immediate repeats when unseeded', () => {
    const first = pickChatAmbientBackdropId(chatAmbientBackdropSeedFromKey('ses_alpha_001'));
    expect(pickChatAmbientBackdropId(chatAmbientBackdropSeedFromKey('ses_alpha_001'))).toBe(first);
    expect(pickChatAmbientBackdropId(-1)).toBe(
      CHAT_AMBIENT_BACKDROP_IDS[CHAT_AMBIENT_BACKDROP_IDS.length - 1],
    );

    const observed = new Set<string>();
    for (let i = 0; i < 60; i += 1) {
      observed.add(pickChatAmbientBackdropId(chatAmbientBackdropSeedFromKey(`ses_distribution_${i}`)));
    }
    expect(observed.size).toBe(CHAT_AMBIENT_BACKDROP_IDS.length);

    let prev = pickChatAmbientBackdropId();
    for (let i = 0; i < 24; i += 1) {
      const next = pickChatAmbientBackdropId();
      expect(next).not.toBe(prev);
      prev = next;
    }

    for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
      expect(isChatAmbientBackdropId(id)).toBe(true);
    }
    expect(isChatAmbientBackdropId('unknown-scene')).toBe(false);
    expect(isChatAmbientBackdropId('')).toBe(false);
    expect(isChatAmbientBackdropId(null)).toBe(false);
    expect(isChatAmbientBackdropId(42)).toBe(false);
  });

  it('keeps idle opacity whisper-quiet and gently lifts lighting & bead presence during loading', () => {
    const darkIdle = resolveChatAmbientBackdropPresentation({
      dark: true,
      loading: false,
      mobile: false,
      variant: 'chat',
      reducedMotion: false,
    });
    const darkLoading = resolveChatAmbientBackdropPresentation({
      dark: true,
      loading: true,
      mobile: false,
      variant: 'chat',
      reducedMotion: false,
    });
    expect(darkIdle.heroOpacity).toBeLessThanOrEqual(0.11);
    expect(darkIdle.secondaryOpacity).toBeLessThanOrEqual(0.09);
    expect(darkLoading.heroOpacity).toBeGreaterThan(darkIdle.heroOpacity * 1.8);
    expect(darkLoading.secondaryOpacity).toBeGreaterThan(darkIdle.secondaryOpacity * 1.8);
    expect(darkLoading.lightOpacity).toBeGreaterThan(darkIdle.lightOpacity * 1.6);
    expect(darkLoading.glintOpacity).toBeGreaterThan(darkIdle.glintOpacity * 1.6);
    expect(darkLoading.heroOpacity).toBeLessThanOrEqual(0.24);

    const lightIdle = resolveChatAmbientBackdropPresentation({
      dark: false,
      loading: false,
      mobile: false,
      variant: 'chat',
      reducedMotion: false,
    });
    const lightLoading = resolveChatAmbientBackdropPresentation({
      dark: false,
      loading: true,
      mobile: false,
      variant: 'chat',
      reducedMotion: false,
    });
    expect(lightLoading.heroOpacity).toBeGreaterThan(lightIdle.heroOpacity);

    const mobileIdle = resolveChatAmbientBackdropPresentation({
      dark: true,
      loading: false,
      mobile: true,
      variant: 'chat',
      reducedMotion: false,
    });
    expect(mobileIdle.heroOpacity).toBeLessThan(darkIdle.heroOpacity);

    const reduced = resolveChatAmbientBackdropPresentation({
      dark: true,
      loading: true,
      mobile: false,
      variant: 'chat',
      reducedMotion: true,
    });
    expect(reduced.animate).toBe(false);
    expect(reduced.opacityTransitionMs).toBe(0);
  });
});
