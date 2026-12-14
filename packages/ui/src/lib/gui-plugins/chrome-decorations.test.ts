import { describe, expect, it } from 'vitest';
import {
  GUI_CHROME_DECORATIONS_REGISTRY,
  GuiPluginChromeDecorations,
  readGuiChromeDecorations,
} from './chrome-decorations';
import { BUILT_IN_CHROME_DECORATIONS } from './builtin-christmas-skin';
import { getThemeById } from '../theme/themes';

const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="#F26D7D"/></svg>';

describe('yuri.chrome-decorations contract', () => {
  it('registers built-in limited Christmas themes with parenthesized names and valid built-in skin', () => {
    const dark = getThemeById('christmas-dark');
    const light = getThemeById('christmas-light');
    expect(dark?.metadata.name).toBe('初雪圣夜（限定）');
    expect(light?.metadata.name).toBe('红莓初雪（限定）');
    expect(BUILT_IN_CHROME_DECORATIONS).toHaveLength(1);
    const skin = BUILT_IN_CHROME_DECORATIONS[0];
    expect(skin.whenThemeIds).toEqual(['christmas-dark', 'christmas-light']);
    expect(Object.keys(skin.slots).sort()).toEqual([
      'composer.frame',
      'empty.tasks',
      'sidebar.backdrop',
      'sidebar.brand-badge',
      'sidebar.footer-corner',
      'sidebar.top-canopy',
      'titlebar.leading',
      'welcome.hero',
      'workspace.backdrop',
    ]);
    expect(readGuiChromeDecorations(BUILT_IN_CHROME_DECORATIONS)).toHaveLength(1);
  });

  it('validates plugin contributions, converts raw SVG to data URIs, and rejects unsafe SVGs or unknown slots', () => {
    const catalog = new GuiPluginChromeDecorations();
    catalog.replace('acme.winter', [{
      id: 'festival',
      title: 'Festival',
      whenThemeIds: ['custom-dark'],
      chrome: { composerRim: { dark: '#FFFFFF', light: '#333333' } },
      slots: {
        'titlebar.leading': {
          layers: [{ id: 'star', asset: VALID_SVG, anchor: 'inline', width: 16, height: 16 }],
        },
      },
    }]);
    const snap = catalog.getSnapshot();
    expect(snap).toHaveLength(1);
    expect(snap[0].slots['titlebar.leading']?.layers[0].asset.dark).toMatch(/^data:image\/svg\+xml,/);
    expect(GUI_CHROME_DECORATIONS_REGISTRY).toBe('yuri.chrome-decorations');

    expect(() => catalog.replace('bad.svg', [{
      id: 'xss',
      slots: {
        'titlebar.leading': {
          layers: [{ id: 'bad', asset: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' }],
        },
      },
    }])).toThrow();

    expect(() => catalog.replace('bad.slot', [{
      id: 'unknown',
      slots: {
        'nonexistent.slot': {
          layers: [{ id: 'x', asset: VALID_SVG }],
        },
      },
    }])).toThrow();

    catalog.remove('acme.winter');
    expect(catalog.getSnapshot()).toHaveLength(0);
  });
});
