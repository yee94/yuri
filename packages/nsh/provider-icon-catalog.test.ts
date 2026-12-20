import { expect, it, vi } from 'vitest';
import { customProviderIcon, setProviderIcons } from './provider-icon-catalog';

const theme = vi.hoisted(() => ({ mode: 'dark' }));
vi.mock('nsh', () => ({
  colorScheme: () => theme.mode,
  signal: <T>(value: T) => Object.assign(() => value, { set: (next: T) => { value = next; } }),
}));

it('keeps provider icons isolated by Host and lease while replacing and clearing each scope', () => {
  const first = { hostID: 'a', lease: 'one' };
  const second = { hostID: 'b', lease: 'two' };
  let firstCurrent = first;
  let secondCurrent = second;
  const firstRead = () => firstCurrent;
  const secondRead = () => secondCurrent;
  const firstIcon = { providerID: 'custom-free', dark: 'first-night', light: 'first-day' };
  const secondIcon = { providerID: 'custom-free', dark: 'second-night', light: 'second-day' };

  setProviderIcons(first, firstRead, [firstIcon]);
  setProviderIcons(second, secondRead, [secondIcon]);
  expect(customProviderIcon('custom-free', firstRead)).toBe('first-night');
  expect(customProviderIcon('custom-free', secondRead)).toBe('second-night');
  expect(customProviderIcon('custom', firstRead)).toBeUndefined();

  theme.mode = 'light';
  expect(customProviderIcon('custom-free', firstRead)).toBe('first-day');
  expect(customProviderIcon('custom-free', secondRead)).toBe('second-day');

  setProviderIcons(first, firstRead, [{ ...firstIcon, light: 'first-replaced' }]);
  expect(customProviderIcon('custom-free', firstRead)).toBe('first-replaced');
  expect(customProviderIcon('custom-free', secondRead)).toBe('second-day');

  setProviderIcons(first, firstRead, []);
  expect(customProviderIcon('custom-free', firstRead)).toBeUndefined();
  expect(customProviderIcon('custom-free', secondRead)).toBe('second-day');

  firstCurrent = { hostID: 'a', lease: 'expired' };
  expect(customProviderIcon('custom-free', firstRead)).toBeUndefined();
  secondCurrent = { hostID: 'b', lease: 'expired' };
  expect(customProviderIcon('custom-free', secondRead)).toBeUndefined();
});
