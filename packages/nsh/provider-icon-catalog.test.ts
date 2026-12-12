import { expect, it, vi } from 'vitest';
import { customProviderIcon, setProviderIcons } from './provider-icon-catalog';

const theme = vi.hoisted(() => ({ mode: 'dark' }));
vi.mock('nsh', () => ({
  colorScheme: () => theme.mode,
  signal: <T>(value: T) => Object.assign(() => value, { set: (next: T) => { value = next; } }),
}));

it('selects the exact provider and theme, fences late catalogs and clears icons on disable', () => {
  const first = { hostID: 'a', lease: 'one' };
  let scope = first;
  const current = () => scope;
  const icon = { providerID: 'custom-free', dark: 'night', light: 'day' };
  setProviderIcons(first, current, [icon]);
  expect(customProviderIcon('custom-free')).toBe('night');
  expect(customProviderIcon('custom')).toBeUndefined();
  theme.mode = 'light';
  expect(customProviderIcon('custom-free')).toBe('day');
  scope = { hostID: 'a', lease: 'two' };
  expect(customProviderIcon('custom-free')).toBeUndefined();
  setProviderIcons(scope, current, [{ ...icon, light: 'new' }]);
  setProviderIcons(first, current, [icon]);
  expect(customProviderIcon('custom-free')).toBe('new');
  setProviderIcons(scope, current, []);
  expect(customProviderIcon('custom-free')).toBeUndefined();
});
