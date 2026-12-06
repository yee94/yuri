import { describe, expect, test } from 'vitest';
import { getThemeById, themes } from '../ui/src/lib/theme/themes';
import { withBaseTextFloor } from '../ui/src/lib/theme/baseTextColors';
import { appearanceFromSettings } from './appearance-core';

describe('native appearance base text floor', () => {
  test('applies the same primary-text floor as Web to every built-in theme', async () => {
    for (const theme of themes) {
      const variant = theme.metadata.variant;
      const settings = variant === 'dark'
        ? { themeVariant: 'dark', darkThemeId: theme.metadata.id }
        : { themeVariant: 'light', lightThemeId: theme.metadata.id };
      const appearance = await appearanceFromSettings(settings, async () => ({ themes: [] }));
      const expected = withBaseTextFloor(getThemeById(theme.metadata.id)!);
      const resolved = appearance.webTheme![variant];
      expect(resolved.colors.surface.foreground, theme.metadata.id).toBe(expected.colors.surface.foreground);
      expect(appearance.cssVars[variant].foreground, theme.metadata.id).toBe(expected.colors.surface.foreground);
      expect(appearance.cssVars[variant]['card-foreground'], theme.metadata.id).toBe(expected.colors.surface.elevatedForeground);
    }
  });
});
