import { describe, expect, it } from 'vitest';
import {
  GUI_CHROME_DECORATIONS_REGISTRY,
  GUI_CHROME_SLOT_IDS,
  GuiPluginChromeDecorations,
  readGuiBranding,
  readGuiChromeDecorations,
  readGuiThemeChrome,
} from './chrome-decorations';
import { BUILT_IN_CHROME_DECORATIONS } from './builtin-christmas-skin';
import { getThemeById } from '../theme/themes';

const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="#F26D7D"/></svg>';
const VALID_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const VALID_WEBP = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

describe('yuri.chrome-decorations contract', () => {
  it('registers built-in limited Christmas themes with full brand.mark replacement (no brand-badge overlay)', () => {
    const dark = getThemeById('christmas-dark');
    const light = getThemeById('christmas-light');
    expect(dark?.metadata.name).toBe('初雪圣夜（限定）');
    expect(light?.metadata.name).toBe('红莓初雪（限定）');
    expect(BUILT_IN_CHROME_DECORATIONS).toHaveLength(1);
    const skin = BUILT_IN_CHROME_DECORATIONS[0];
    expect(skin.whenThemeIds).toEqual(['christmas-dark', 'christmas-light']);
    expect(skin.brand?.mark?.dark).toMatch(/^data:image\/svg\+xml,/);
    expect(skin.brand?.mark?.light).toMatch(/^data:image\/svg\+xml,/);
    expect(Object.keys(skin.slots).sort()).toEqual([
      'composer.backdrop',
      'composer.frame',
      'empty.tasks',
      'sidebar.backdrop',
      'sidebar.footer-corner',
      'sidebar.top-canopy',
      'titlebar.leading',
      'welcome.hero',
      'window.backdrop',
      'workspace.backdrop',
    ]);
    expect(GUI_CHROME_SLOT_IDS).toContain('window.backdrop');
    expect(GUI_CHROME_SLOT_IDS).toContain('workspace.backdrop');
    expect(GUI_CHROME_SLOT_IDS).toContain('header.backdrop');
    expect(GUI_CHROME_SLOT_IDS).toContain('composer.backdrop');
    expect(GUI_CHROME_SLOT_IDS).toContain('panel.backdrop');
    expect(GUI_CHROME_SLOT_IDS).not.toContain('sidebar.brand-badge');
    expect(readGuiChromeDecorations(BUILT_IN_CHROME_DECORATIONS)).toHaveLength(1);
  });

  it('validates generic background texture overlays, gradient/fill layers, full brand replacement, and rejects unsafe inputs', () => {
    const catalog = new GuiPluginChromeDecorations();
    catalog.replace('acme.paper', [{
      id: 'paper-skin',
      title: 'Paper Skin',
      whenThemeIds: ['custom-dark'],
      brand: {
        mark: { dark: VALID_SVG, light: VALID_PNG },
        wordmark: VALID_WEBP,
      },
      chrome: { composerRim: { dark: '#FFFFFF', light: '#333333' } },
      slots: {
        'window.backdrop': {
          layers: [
            {
              id: 'ambient-glow',
              anchor: 'fill',
              gradient: {
                dark: 'radial-gradient(circle at 20% 0%, rgba(120, 160, 255, 0.14), transparent 60%)',
                light: 'linear-gradient(180deg, rgba(255, 248, 236, 0.7), rgba(246, 240, 230, 0.2))',
              },
            },
            {
              id: 'paper-grain',
              asset: VALID_SVG,
              anchor: 'fill',
              fit: 'tile',
              tileWidth: 240,
              tileHeight: 240,
              tintColor: { dark: 'foreground', light: '#332C24' },
              opacity: 0.06,
              mask: 'linear-gradient(to bottom, #000000, #00000000)',
            },
          ],
        },
        'workspace.backdrop': {
          layers: [
            {
              id: 'cover-art',
              asset: VALID_WEBP,
              anchor: 'fill',
              fit: 'cover',
              opacity: 0.14,
              quietOpacity: 0.5,
            },
            {
              id: 'readability-veil',
              anchor: 'fill',
              fill: { dark: 'background', light: 'rgba(255, 255, 255, 0.4)' },
              opacity: 0.35,
            },
          ],
        },
      },
    }]);
    const snap = catalog.getSnapshot();
    expect(snap).toHaveLength(1);
    expect(snap[0].brand?.mark?.dark).toMatch(/^data:image\/svg\+xml,/);
    expect(snap[0].brand?.mark?.light).toBe(VALID_PNG);
    expect(snap[0].brand?.wordmark?.dark).toBe(VALID_WEBP);
    expect(snap[0].slots['window.backdrop']?.layers).toHaveLength(2);
    expect(snap[0].slots['window.backdrop']?.layers[1].fit).toBe('tile');
    expect(snap[0].slots['window.backdrop']?.layers[1].tintColor).toEqual({ dark: 'foreground', light: '#332C24' });
    expect(snap[0].slots['workspace.backdrop']?.layers[0].fit).toBe('cover');
    expect(snap[0].slots['workspace.backdrop']?.layers[1].fill?.dark).toBe('background');
    expect(GUI_CHROME_DECORATIONS_REGISTRY).toBe('yuri.chrome-decorations');

    // Brand-only contribution without slots is valid
    catalog.replace('acme.brand-only', [{
      id: 'brand-only',
      brand: { mark: VALID_PNG },
    }]);
    expect(catalog.getSnapshot()).toHaveLength(2);

    // Unsafe SVG, unsafe gradient, unknown slot, or empty visual layer must fail
    expect(() => catalog.replace('bad.svg', [{
      id: 'xss',
      slots: {
        'titlebar.leading': {
          layers: [{ id: 'bad', asset: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' }],
        },
      },
    }])).toThrow();

    expect(() => catalog.replace('bad.gradient', [{
      id: 'bad-grad',
      slots: {
        'window.backdrop': {
          layers: [{ id: 'g', anchor: 'fill', gradient: 'linear-gradient(url(https://evil.example), #000)' }],
        },
      },
    }])).toThrow();

    expect(() => catalog.replace('bad.empty-layer', [{
      id: 'empty',
      slots: {
        'window.backdrop': {
          layers: [{ id: 'nothing', anchor: 'fill', opacity: 0.5 }],
        },
      },
    }])).toThrow();

    expect(() => catalog.replace('bad.slot', [{
      id: 'unknown',
      slots: {
        'sidebar.brand-badge': {
          layers: [{ id: 'x', asset: VALID_SVG }],
        },
      },
    }])).toThrow();

    catalog.remove('acme.paper');
    catalog.remove('acme.brand-only');
    expect(catalog.getSnapshot()).toHaveLength(0);
  });

  it('parses inline Host Theme JSON chrome and wire branding payloads safely', () => {
    const inline = readGuiThemeChrome('my-paper-dark', {
      brand: { mark: VALID_PNG },
      composerRim: { dark: '#AABBCC', light: '#334455' },
      slots: {
        'window.backdrop': {
          layers: [{ id: 'wash', anchor: 'fill', gradient: 'linear-gradient(180deg, #10141c, #18202c)', opacity: 0.5 }],
        },
      },
    });
    expect(inline).not.toBeNull();
    expect(inline?.whenThemeIds).toEqual(['my-paper-dark']);
    expect(inline?.brand?.mark?.dark).toBe(VALID_PNG);
    expect(inline?.chrome?.composerRim?.dark).toBe('#AABBCC');
    expect(inline?.slots['window.backdrop']?.layers[0].gradient?.dark).toContain('linear-gradient');
    expect(readGuiThemeChrome('bad', { slots: { 'bad.slot': { layers: [] } } })).toBeNull();

    const wireBrand = readGuiBranding([{
      key: '["acme","logo"]',
      pluginId: 'acme',
      title: 'Acme',
      whenThemeIds: ['my-paper-dark'],
      logo: { dark: VALID_PNG, light: VALID_PNG },
    }]);
    expect(wireBrand).toHaveLength(1);
    expect(wireBrand[0].logo?.dark).toBe(VALID_PNG);
    expect(() => readGuiBranding([{ key: 'k', pluginId: 'acme', title: 'Empty' }])).toThrow();
  });
});
