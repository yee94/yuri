import { render } from 'pele';
import type { Theme } from '../../../types/theme';

export const layoutMermaidDiagram = (source: string) => render(source, {
  fontFamily: 'system-ui, sans-serif',
  autoDirection: false,
  links: false,
  images: false,
});

export function mermaidThemeColors(theme: Theme): Record<string, string> {
  const { surface, interactive, primary, status } = theme.colors;
  return {
    bg: surface.elevated,
    fg: surface.foreground,
    muted: surface.mutedForeground,
    line: interactive.border,
    surface: surface.muted,
    'surface-alt': surface.background,
    border: interactive.border,
    accent: primary.base,
    critical: status.error,
    error: status.error,
    'series-1': primary.base,
    'series-2': status.info,
    'series-3': status.success,
    'series-4': status.warning,
    'series-5': status.error,
    'series-6': primary.hover ?? primary.base,
    'series-7': status.infoForeground,
    'series-8': status.successForeground,
  };
}
