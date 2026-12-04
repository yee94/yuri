import { expect, test } from 'vitest';
import { chatHeaderTitleWidth } from './chat-header-layout';

test('portrait widths balance the centered title with the back button and menu', () => {
  expect(chatHeaderTitleWidth(402, 0, 0)).toBeCloseTo(225.12);
  expect(chatHeaderTitleWidth(320, 0, 0)).toBeCloseTo(179.2);
  expect(chatHeaderTitleWidth(220, 0, 0)).toBe(84);
});

test('a wide display caps the capsule and budgets an asymmetric inset on either side', () => {
  expect(chatHeaderTitleWidth(844, 44, 0)).toBe(320);
  expect(chatHeaderTitleWidth(402, 24, 0)).toBe(chatHeaderTitleWidth(402, 0, 24));
  expect(chatHeaderTitleWidth(100, 60, 0)).toBe(0);
});
