import { Window } from 'happy-dom';
import { expect, it } from 'vitest';
import { assistantAvatarArtboard, assistantAvatarSvg, createAssistantAvatarPlayer, mountAssistantAvatarRenderer } from '../ui/src/lib/assistant-avatar/engine';
import { AVATAR_SHAPES, encodeAssistantAvatar, resolveAssistantAvatar } from '../ui/src/lib/assistant-avatar/recipe';
import { createInteractiveAssistantFrames, createNativeAssistantFrames, workingAvatarModelSvg } from './assistants-avatar-frame';

it.each(AVATAR_SHAPES)('native working %s uses the exact reference paths, pigments, cutouts and whole-scene fit', shape => {
  const window = new Window(), document = window.document as unknown as Document;
  for (const color of ['mint', 'graphite'] as const) {
    const recipe = { ...resolveAssistantAvatar('native-test'), shape, color };
    const seed = encodeAssistantAvatar(recipe), board = assistantAvatarArtboard(recipe);
    const native = createNativeAssistantFrames(seed), player = createAssistantAvatarPlayer(recipe, seed, 'working', true);
    const reference = mountAssistantAvatarRenderer(document, 'reference', recipe);
    for (const dt of [0, 1 / 30, 0.1, 0.1]) {
      const sample = player.advance(dt); reference.paint(sample);
      const container = document.createElement('div'); container.innerHTML = decodeURIComponent(native.sample(dt).split(',').slice(1).join(','));
      const actual = container.querySelector('svg')!;
      expect(actual.getAttribute('viewBox')).toBe(board.viewBox);
      expect(actual.lastElementChild!.getAttribute('transform')).toBe(reference.svg.lastElementChild!.getAttribute('transform'));
      const body = reference.svg.querySelectorAll('path[fill-rule="evenodd"]')[1];
      expect(actual.querySelector(`path[fill="${sample.model.inkPaint}"][fill-rule="evenodd"]`)?.getAttribute('d')).toBe(body.getAttribute('d'));
      if (sample.model.mode === 'morph' && sample.model.cutout) {
        expect(actual.querySelector('mask path')?.getAttribute('d')).toBe(reference.svg.querySelector('mask path')?.getAttribute('d'));
      } else {
        const referenceEye = [...reference.svg.querySelectorAll('path')].find(path => path.getAttribute('fill') === sample.model.spotPaint && !!path.getAttribute('d'));
        expect(actual.querySelector(`path[fill="${sample.model.spotPaint}"]`)?.getAttribute('d') ?? null).toBe(referenceEye?.getAttribute('d') ?? null);
      }
    }
    expect(native.still()).toBe('data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed)));
  }
});
it('refuses an expanded future model instead of fabricating a compact lookalike', () => {
  const player = createAssistantAvatarPlayer({ ...resolveAssistantAvatar('x'), shape: 'square' }, 'x', 'working', true);
  const model = player.advance(0).model;
  if (model.mode !== 'morph') throw new Error('expected reference compact model');
  expect(() => workingAvatarModelSvg({ ...model, zoom: 2 }, '0 0 256 256', '')).toThrow('unsupported_native_working_avatar_model');
});

it.each(AVATAR_SHAPES)('interactive %s supports hover, blink, and pointer gaze without throwing and settles cleanly to idle', shape => {
  const recipe = { ...resolveAssistantAvatar('desktop-interactive'), shape, color: 'mint' as const };
  const seed = encodeAssistantAvatar(recipe);
  const interactive = createInteractiveAssistantFrames(seed);

  const rest = interactive.sample(0);
  expect(rest.uri.startsWith('data:image/svg+xml,')).toBe(true);
  expect(decodeURIComponent(rest.uri.split(',').slice(1).join(','))).toContain('<svg ');
  expect(rest.hovering).toBe(false);
  expect(rest.blinking).toBe(false);
  expect(rest.settled).toBe(true);
  expect(interactive.still()).toBe('data:image/svg+xml,' + encodeURIComponent(assistantAvatarSvg(seed)));

  // Hover reaction plays and settles cleanly.
  interactive.hover();
  const hoverMid = interactive.sample(0.15);
  expect(hoverMid.hovering).toBe(true);
  expect(hoverMid.uri).not.toBe(rest.uri);
  expect(hoverMid.uri.startsWith('data:image/svg+xml,')).toBe(true);
  let hoverEnd = hoverMid;
  for (let i = 0; i < 30; i++) hoverEnd = interactive.sample(1 / 30);
  expect(hoverEnd.hovering).toBe(false);
  expect(hoverEnd.blinking).toBe(false);
  expect(hoverEnd.settled).toBe(true);

  // Blink reaction plays and settles cleanly.
  interactive.blink();
  const blinkMid = interactive.sample(0.08);
  expect(blinkMid.blinking).toBe(true);
  expect(blinkMid.uri.startsWith('data:image/svg+xml,')).toBe(true);
  let blinkEnd = blinkMid;
  for (let i = 0; i < 30; i++) blinkEnd = interactive.sample(1 / 30);
  expect(blinkEnd.blinking).toBe(false);
  expect(blinkEnd.hovering).toBe(false);
  expect(blinkEnd.settled).toBe(true);

  // Pointer gaze shifts the pose away from rest, then eases back to settled rest when cleared.
  interactive.setGaze([0.6, -0.3]);
  let gazed = interactive.sample(1 / 30);
  for (let i = 0; i < 20; i++) gazed = interactive.sample(1 / 30);
  expect(gazed.uri.startsWith('data:image/svg+xml,')).toBe(true);
  expect(gazed.uri).not.toBe(rest.uri);
  expect(gazed.hovering).toBe(false);
  expect(gazed.blinking).toBe(false);

  interactive.setGaze(null);
  let gazeReset = interactive.sample(1 / 30);
  for (let i = 0; i < 45; i++) gazeReset = interactive.sample(1 / 30);
  expect(gazeReset.settled).toBe(true);
  expect(gazeReset.hovering).toBe(false);
  expect(gazeReset.blinking).toBe(false);
});
