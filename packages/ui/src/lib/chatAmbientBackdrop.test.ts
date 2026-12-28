import { describe, expect, it } from 'vitest';
import {
  buildChatAmbientArtworkSvg,
  buildChatAmbientArtworkUri,
  CHAT_AMBIENT_BACKDROP_IDS,
  CHAT_AMBIENT_BACKDROP_PROFILES,
  chatAmbientBackdropSeedFromKey,
  isChatAmbientBackdropId,
  pickChatAmbientBackdropId,
  remapChatAmbientTransformOrigin,
  resolveChatAmbientBackdropPresentation,
  resolveChatAmbientElementDimensions,
  resolveChatAmbientMotionPadding,
  scoreChatAmbientBackdrops,
  shouldRealignChatAmbientBackdropForModel,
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

  it('keeps valley clouds clear of both ridges throughout their drift at the smallest scale', () => {
    const range = CHAT_AMBIENT_BACKDROP_PROFILES['mist-peaks'].elements.find(el => el.id === 'mountain-range')!;
    const { width, height } = resolveChatAmbientElementDimensions(range.size!, 320, 360, true);
    const scale = Math.min(width / 560, height / 176);
    const beads = (key: string) => {
      const svg = buildChatAmbientArtworkSvg('mist-peaks', key, true);
      return Array.from(svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)"/g), m => ({ x: +m[1]!, y: +m[2]! }));
    };
    const mist = range.parts.find(part => part.id === 'valley-mist')!;
    const clouds = beads(mist.artworkKey);
    for (const ridge of range.parts.filter(part => part !== mist)) {
      const peaks = beads(ridge.artworkKey);
      const travel = (part: typeof mist) => Math.max(0, ...[part.idle, part.loading].flatMap(track =>
        track?.keyframes.map(frame => Math.abs(frame.translateX ?? 0)) ?? []));
      const drift = (travel(mist) + travel(ridge)) / scale;
      let clearance = Infinity;
      for (const cloud of clouds) {
        for (const peak of peaks) {
          const dx = Math.max(0, Math.abs(cloud.x - peak.x) - drift);
          clearance = Math.min(clearance, Math.hypot(dx, cloud.y - peak.y));
        }
      }
      expect(clearance).toBeGreaterThanOrEqual(12); // Two bead diameters between centers.
    }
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

  it('scores models with gentle thematic affinity while keeping diversity and neutral fallback', () => {
    // DeepSeek V4.1 Flash Max: strongly prefers whale-deep, secondary wind-chime, still leaves base weight for others.
    const dsFlash = scoreChatAmbientBackdrops({
      modelID: 'deepseek-v4.1-flash-max',
      providerID: 'openrouter',
    });
    expect(dsFlash['whale-deep']).toBe(11);
    expect(dsFlash['wind-chime']).toBe(3);
    expect(dsFlash['mist-peaks']).toBe(2);
    expect(dsFlash['bamboo-grove']).toBe(1);

    // Sibling models in the same Claude family diverge gracefully by poetic imagery.
    const haiku = scoreChatAmbientBackdrops({ modelID: 'anthropic/claude-3-5-haiku', providerID: 'openrouter' });
    const sonnet = scoreChatAmbientBackdrops({ modelID: 'claude-sonnet-4-5', providerID: 'anthropic' });
    const opus = scoreChatAmbientBackdrops({ modelID: 'claude-opus-4-7', providerID: 'anthropic' });
    expect(haiku['wind-chime']).toBeGreaterThan(haiku['bamboo-grove']);
    expect(sonnet['bamboo-grove']).toBeGreaterThan(sonnet['wind-chime']);
    expect(opus['arcane-magic']).toBeGreaterThan(sonnet['arcane-magic']);

    // Other major families align with their thematic scenes.
    expect(scoreChatAmbientBackdrops({ modelID: 'mistral-large-latest' })['wind-chime']).toBe(11);
    expect(scoreChatAmbientBackdrops({ modelID: 'gemini-4-neon', providerID: 'magpie-us/agy-tui' })['arcane-magic']).toBeGreaterThan(10);
    expect(scoreChatAmbientBackdrops({ modelID: 'kimi-k2.5', providerID: 'moonshot' })['arcane-magic']).toBe(10);
    expect(scoreChatAmbientBackdrops({ modelID: 'gpt-5.4-codex', providerID: 'openai' })['desk-figurine']).toBeGreaterThan(10);
    expect(scoreChatAmbientBackdrops({ modelID: 'grok-4', providerID: 'xai' })['desk-figurine']).toBe(10);
    expect(scoreChatAmbientBackdrops({ modelID: 'hunyuan-turbos', providerID: 'tencent' })['mist-peaks']).toBe(10);
    expect(scoreChatAmbientBackdrops({ modelID: 'qwen3-coder', providerID: 'aliyun' })['mist-peaks']).toBe(8);
    expect(scoreChatAmbientBackdrops({ modelID: 'qwen3-coder', providerID: 'aliyun' })['desk-figurine']).toBe(5);

    // Routing prefixes in providerID or slashed model path do not pollute semantic tokens.
    const routedNeutral = scoreChatAmbientBackdrops({
      modelID: 'vps-ocean-cloud/custom-plain-v1',
      providerID: 'cloud-flash-star-router',
    });
    for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
      expect(routedNeutral[id]).toBe(1);
    }

    // Gentle deterministic distribution: DeepSeek tilts heavily toward whale-deep (~50%-75%) while still showing variety.
    let whaleCount = 0;
    const seenForDeepSeek = new Set<string>();
    const sampleSize = 600;
    for (let i = 0; i < sampleSize; i += 1) {
      const id = pickChatAmbientBackdropId(
        chatAmbientBackdropSeedFromKey(`ses_ds_${i}`),
        { modelID: 'deepseek-v4.1-flash-max', providerID: 'deepseek' },
      );
      if (id === 'whale-deep') whaleCount += 1;
      seenForDeepSeek.add(id);
    }
    expect(whaleCount / sampleSize).toBeGreaterThan(0.45);
    expect(whaleCount / sampleSize).toBeLessThan(0.75);
    expect(seenForDeepSeek.size).toBe(CHAT_AMBIENT_BACKDROP_IDS.length);

    // Neutral model matches legacy uniform seed behavior identically.
    for (let i = 0; i < 20; i += 1) {
      const seed = chatAmbientBackdropSeedFromKey(`ses_neutral_${i}`);
      expect(
        pickChatAmbientBackdropId(seed, { modelID: 'plain-model-v1', providerID: 'custom-gateway' }),
      ).toBe(pickChatAmbientBackdropId(seed));
    }

    // Realignment gate only requests a draft swap when the new model has affinity and current scene has none.
    expect(shouldRealignChatAmbientBackdropForModel('whale-deep', { modelID: 'deepseek-v4.1-flash' })).toBe(false);
    expect(shouldRealignChatAmbientBackdropForModel('wind-chime', { modelID: 'deepseek-v4.1-flash' })).toBe(false);
    expect(shouldRealignChatAmbientBackdropForModel('desk-figurine', { modelID: 'deepseek-v4.1-flash' })).toBe(true);
    expect(shouldRealignChatAmbientBackdropForModel('desk-figurine', { modelID: 'plain-model-v1' })).toBe(false);
  });

  it('renders the redesigned brass observatory telescope scene under the persisted desk-figurine slot with zero overlapping rig beads', () => {
    const profile = CHAT_AMBIENT_BACKDROP_PROFILES['desk-figurine'];
    expect(profile.elements.map(el => el.id)).toEqual([
      'observatory-telescope',
      'ringed-planet',
      'crescent-moon',
    ]);

    const hero = profile.elements[0]!;
    expect(hero.parts.map(p => p.id)).toEqual(['stand', 'tube']);
    expect(hero.parts[1]!.transformOrigin).toBeDefined();

    const standSvg = buildChatAmbientArtworkSvg('desk-figurine', 'bead:telescope-stand', true);
    const tubeSvg = buildChatAmbientArtworkSvg('desk-figurine', 'bead:telescope-tube', true);
    const extractCoords = (svg: string) =>
      new Set(Array.from(svg.matchAll(/<circle cx="([^"]+)" cy="([^"]+)"/g), m => `${m[1]},${m[2]}`));
    const standCoords = extractCoords(standSvg);
    const tubeCoords = extractCoords(tubeSvg);
    expect(standCoords.size).toBeGreaterThan(40);
    expect(tubeCoords.size).toBeGreaterThan(60);
    for (const coord of tubeCoords) {
      expect(standCoords.has(coord)).toBe(false);
    }
  });

  it('computes motion padding that encloses every idle/loading transform across all 6 scenes and preserves remapped hinge pivots', () => {
    const viewports = [
      { width: 320, height: 640, mobile: true },
      { width: 360, height: 780, mobile: true },
      { width: 390, height: 844, mobile: true },
      { width: 820, height: 1180, mobile: false },
      { width: 1280, height: 820, mobile: false },
    ] as const;

    const parseOrigin = (origin: string | undefined, w: number, h: number): [number, number] => {
      if (!origin) return [w / 2, h / 2];
      const [sx, sy] = origin.trim().split(/\s+/);
      return [(parseFloat(sx!) / 100) * w, (parseFloat(sy!) / 100) * h];
    };

    const transformCorners = (
      rect: { minX: number; maxX: number; minY: number; maxY: number },
      kf: { translateX?: number; translateY?: number; rotate?: number; scale?: number; scaleX?: number; scaleY?: number },
      ox: number,
      oy: number,
    ) => {
      const rad = ((kf.rotate ?? 0) * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const sx = kf.scaleX ?? kf.scale ?? 1;
      const sy = kf.scaleY ?? kf.scale ?? 1;
      const tx = kf.translateX ?? 0;
      const ty = kf.translateY ?? 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [x, y] of [
        [rect.minX, rect.minY],
        [rect.maxX, rect.minY],
        [rect.minX, rect.maxY],
        [rect.maxX, rect.maxY],
      ]) {
        const dx = (x - ox) * sx;
        const dy = (y - oy) * sy;
        const rx = ox + dx * cos - dy * sin + tx;
        const ry = oy + dx * sin + dy * cos + ty;
        minX = Math.min(minX, rx);
        maxX = Math.max(maxX, rx);
        minY = Math.min(minY, ry);
        maxY = Math.max(maxY, ry);
      }
      return { minX, maxX, minY, maxY };
    };

    for (const id of CHAT_AMBIENT_BACKDROP_IDS) {
      const profile = CHAT_AMBIENT_BACKDROP_PROFILES[id];
      for (const el of profile.elements) {
        if (el.anchor === 'fill' || !el.size) {
          expect(resolveChatAmbientMotionPadding(el, 390, 844)).toEqual({ x: 0, y: 0 });
          continue;
        }
        for (const vp of viewports) {
          const { width, height } = resolveChatAmbientElementDimensions(el.size, vp.width, vp.height, vp.mobile);
          const pad = resolveChatAmbientMotionPadding(el, width, height);
          const totalW = width + pad.x * 2;
          const totalH = height + pad.y * 2;

          // Verify remapped transformOrigin keeps the exact pixel pivot inside the padded container.
          if (el.rigMotion?.transformOrigin) {
            const [origX, origY] = parseOrigin(el.rigMotion.transformOrigin, width, height);
            const remapped = remapChatAmbientTransformOrigin(el.rigMotion.transformOrigin, width, height, pad.x, pad.y);
            const [newX, newY] = parseOrigin(remapped, totalW, totalH);
            expect(Math.abs(newX - (pad.x + origX))).toBeLessThan(0.15);
            expect(Math.abs(newY - (pad.y + origY))).toBeLessThan(0.15);
          }

          const rigFrames = el.rigMotion
            ? [{}, ...el.rigMotion.idle.keyframes, ...el.rigMotion.loading.keyframes]
            : [{}];
          const [rox, roy] = parseOrigin(
            remapChatAmbientTransformOrigin(el.rigMotion?.transformOrigin, width, height, pad.x, pad.y),
            totalW,
            totalH,
          );
          const artInPadded = { minX: pad.x, maxX: pad.x + width, minY: pad.y, maxY: pad.y + height };

          for (const part of el.parts) {
            const remappedPartOrigin = remapChatAmbientTransformOrigin(
              part.transformOrigin,
              width,
              height,
              pad.x,
              pad.y,
            );
            if (part.transformOrigin) {
              const [origX, origY] = parseOrigin(part.transformOrigin, width, height);
              const [newX, newY] = parseOrigin(remappedPartOrigin, totalW, totalH);
              expect(Math.abs(newX - (pad.x + origX))).toBeLessThan(0.15);
              expect(Math.abs(newY - (pad.y + origY))).toBeLessThan(0.15);
            }

            const [pox, poy] = parseOrigin(remappedPartOrigin, totalW, totalH);
            const partFrames =
              part.idle || part.loading
                ? [{}, ...(part.idle?.keyframes ?? []), ...(part.loading?.keyframes ?? [])]
                : [{}];
            for (const pk of partFrames) {
              const afterPart = transformCorners(artInPadded, pk, pox, poy);
              for (const rk of rigFrames) {
                const afterRig = transformCorners(afterPart, rk, rox, roy);
                expect(afterRig.minX).toBeGreaterThanOrEqual(0);
                expect(afterRig.maxX).toBeLessThanOrEqual(totalW);
                expect(afterRig.minY).toBeGreaterThanOrEqual(0);
                expect(afterRig.maxY).toBeLessThanOrEqual(totalH);
              }
            }
          }
        }
      }
    }
  });
});
