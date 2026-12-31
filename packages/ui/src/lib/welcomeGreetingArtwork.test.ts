import { describe, expect, it } from 'vitest';
import {
  WELCOME_GREETING_ARTWORK_IDS,
  WELCOME_GREETING_ARTWORK_SIZE,
  buildWelcomeGreetingArtworkSvg,
  buildWelcomeGreetingArtworkUri,
  pickWelcomeGreetingArtworkId,
  welcomeGreetingSeedFromKey,
} from './welcomeGreetingArtwork';

const DARK_PALETTE = {
  dark: true,
  foreground: '#f1ece8',
  mutedForeground: '#9f9a96',
  card: '#1c1c1f',
} as const;

const LIGHT_PALETTE = {
  dark: false,
  foreground: '#1c1c1e',
  mutedForeground: '#666461',
  card: '#ffffff',
} as const;

describe('welcomeGreetingArtwork', () => {
  it('renders valid theme-projected SVG data URIs for every greeting artwork in dark and light modes', () => {
    expect(WELCOME_GREETING_ARTWORK_IDS).toHaveLength(7);

    for (const id of [...WELCOME_GREETING_ARTWORK_IDS, 'source-offline'] as const) {
      const darkUri = buildWelcomeGreetingArtworkUri(id, DARK_PALETTE);
      const lightUri = buildWelcomeGreetingArtworkUri(id, LIGHT_PALETTE);

      expect(darkUri.startsWith('data:image/svg+xml,')).toBe(true);
      expect(lightUri.startsWith('data:image/svg+xml,')).toBe(true);

      const darkSvg = decodeURIComponent(darkUri.slice('data:image/svg+xml,'.length));
      const lightSvg = decodeURIComponent(lightUri.slice('data:image/svg+xml,'.length));

      expect(darkSvg).toContain(
        `viewBox="0 0 ${WELCOME_GREETING_ARTWORK_SIZE.width} ${WELCOME_GREETING_ARTWORK_SIZE.height}"`,
      );
      expect(darkSvg).toContain(DARK_PALETTE.foreground);
      expect(darkSvg).toContain(DARK_PALETTE.mutedForeground);
      expect(darkSvg).toContain(DARK_PALETTE.card);
      expect(darkSvg).not.toContain('var(--');
      expect(darkSvg).not.toContain('currentColor');

      expect(lightSvg).toContain(LIGHT_PALETTE.foreground);
      expect(lightSvg).toContain(LIGHT_PALETTE.mutedForeground);
      expect(lightSvg).toContain(LIGHT_PALETTE.card);
      expect(lightSvg).not.toBe(darkSvg);
    }
  });

  it('uses slightly stronger stroke/fill opacities on light surfaces for legibility', () => {
    const darkSvg = buildWelcomeGreetingArtworkSvg('hi-bubble', DARK_PALETTE);
    const lightSvg = buildWelcomeGreetingArtworkSvg('hi-bubble', LIGHT_PALETTE);
    expect(darkSvg).toContain('fill-opacity="0.06"');
    expect(lightSvg).toContain('fill-opacity="0.07"');
  });

  it('supports deterministic seeded selection and avoids back-to-back random repeats', () => {
    const seeded = pickWelcomeGreetingArtworkId(welcomeGreetingSeedFromKey('ses_demo_123'));
    expect(pickWelcomeGreetingArtworkId(welcomeGreetingSeedFromKey('ses_demo_123'))).toBe(seeded);
    expect(pickWelcomeGreetingArtworkId(-1)).toBe(
      WELCOME_GREETING_ARTWORK_IDS[WELCOME_GREETING_ARTWORK_IDS.length - 1],
    );

    let prev = pickWelcomeGreetingArtworkId();
    for (let i = 0; i < 20; i += 1) {
      const next = pickWelcomeGreetingArtworkId();
      expect(WELCOME_GREETING_ARTWORK_IDS).toContain(next);
      expect(next).not.toBe(prev);
      prev = next;
    }
  });
});
