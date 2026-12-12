import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import * as model from './text-motion-model';

function harness(os = 'ios') {
  let listener: (() => void) | undefined;
  let ownerDisposals: Array<() => void> = [];
  const rootDisposals: Array<() => void> = ownerDisposals;
  const states: Array<() => unknown> = [];
  const signal = <T,>(initial: T) => {
    let value = initial;
    const listeners = new Set<() => void>();
    const read = () => { if (listener) listeners.add(listener); return value; };
    states.push(read);
    return Object.assign(read, {
      set(next: T) { if (Object.is(value, next)) return; value = next; for (const callback of [...listeners]) callback(); },
      subscriberCount: () => listeners.size,
    });
  };
  const untracked = <T,>(fn: () => T) => { const saved = listener; listener = undefined; try { return fn(); } finally { listener = saved; } };
  const lifecycle = signal('active'), reduceMotion = signal(false), navigating = signal(false);
  const values: ReturnType<typeof animated>[] = [], motions: ReturnType<typeof motion>[] = [];
  function animated() {
    return { set: vi.fn(), stop: vi.fn(async () => ({ value: 0 })), keyframes: vi.fn(() => new Promise(() => {})) };
  }
  function motion() {
    let resolve: ((result: { finished: boolean }) => void) | undefined;
    return {
      opacity: animated(), translateY: animated(),
      play: vi.fn(() => new Promise<{ finished: boolean }>(done => { resolve = done; })),
      stop: vi.fn(() => { resolve?.({ finished: false }); resolve = undefined; }),
      finish: () => { resolve?.({ finished: true }); resolve = undefined; },
    };
  }
  type VNode = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };
  function mountNode(node: unknown): unknown {
    if (!node || typeof node !== 'object' || !('type' in node)) return node;
    const vnode = node as VNode;
    if (typeof vnode.type === 'function') {
      return mountNode((vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props ?? {}));
    }
    if (vnode.type === 'If') {
      const when = Boolean(vnode.props?.when);
      const branch = when ? vnode.children[0] : vnode.props?.else;
      return mountNode(typeof branch === 'function' ? (branch as () => unknown)() : branch);
    }
    return {
      ...vnode,
      children: vnode.children.map(child => (child && typeof child === 'object' && 'type' in child && (child as VNode).type === 'If' ? child : mountNode(child))),
    };
  }
  function withOwner<T>(fn: () => T): { result: T; dispose: () => void } {
    const prev = ownerDisposals;
    const local: Array<() => void> = [];
    ownerDisposals = local;
    try {
      const result = fn();
      return { result, dispose: () => { for (const d of local.splice(0)) d(); } };
    } finally {
      ownerDisposals = prev;
    }
  }
  const exports: Record<string, (props: Record<string, unknown>) => unknown> = {};
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'text-motion.tsx'), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, {
    exports, If: 'If', Each: 'Each', jsx: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props, children }),
    require(name: string) {
      if (name === './text-motion-model') return model;
      if (name === './glass-surface') return { androidMotionInFlight: navigating };
      if (name !== 'nsh' && name !== './appearance-colors') throw new Error(`Unexpected dependency: ${name}`);
      return { signal, untracked, lifecycle, reduceMotion, platform: { os }, Text: 'Text', View: 'View', ShaderEffect: 'ShaderEffect', token: (name: string) => name,
        cleanup: (fn: () => void) => ownerDisposals.push(fn),
        createAnimatedValue: () => { const value = animated(); values.push(value); return value; },
        createMotion: () => { const value = motion(); motions.push(value); return value; },
        effect: (fn: () => (() => void) | undefined) => {
          let dispose: (() => void) | undefined;
          let activeEffect = true;
          const run = () => {
            if (!activeEffect) return;
            dispose?.();
            const saved = listener;
            listener = run;
            try { dispose = fn(); } finally { listener = saved; }
          };
          run();
          ownerDisposals.push(() => { activeEffect = false; dispose?.(); dispose = undefined; });
        },
      };
    },
  });
  /** Renders NativeShimmerText with reactive NSH `<If>` semantics (mounts only the active branch and disposes it when `when` flips). */
  function mountShimmer(props: Record<string, unknown>) {
    let branchDispose: (() => void) | undefined;
    let currentTree: unknown;
    let lastWhen: boolean | undefined;
    const render = () => {
      const saved = listener;
      listener = render;
      let node: VNode;
      try {
        node = exports.NativeShimmerText(props) as VNode;
      } finally {
        listener = saved;
      }
      const when = Boolean(node.props?.when);
      if (when === lastWhen) return;
      lastWhen = when;
      branchDispose?.();
      const owned = withOwner(() => mountNode(when ? node.children[0] : node.props?.else));
      branchDispose = owned.dispose;
      currentTree = owned.result;
    };
    render();
    rootDisposals.push(() => { branchDispose?.(); branchDispose = undefined; });
    return { tree: () => currentTree as VNode };
  }
  return {
    exports, signal, values, motions, lifecycle, reduceMotion, navigating, mountShimmer,
    dispose: () => { for (const fn of rootDisposals.splice(0)) fn(); },
    flip: () => states.map(read => read()).find(value => typeof value === 'object' && value !== null && 'shown' in value),
  };
}
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

it('a live sweep submits one native loop, ignores text bursts, disposes on settlement/retirement/reduced motion, and pauses in background without remounting', () => {
  const h = harness(), text = h.signal('Thinking'), current = h.signal(true), active = h.signal(true);
  const mounted = h.mountShimmer({
    get text() { return text(); },
    get active() { return active(); },
    current,
  });
  expect(mounted.tree().type).toBe('ShaderEffect');
  for (let index = 0; index < 100; index++) text.set(`Thinking ${index}`);
  // Text bursts never restart keyframes and stay reactive on the original props reference.
  expect(h.values).toHaveLength(1);
  expect(h.values[0].keyframes).toHaveBeenCalledTimes(1);

  // Backgrounding pauses ShaderEffect without tearing down and remounting AnimatedValue.
  h.lifecycle.set('background');
  expect(h.values[0].stop).toHaveBeenCalledTimes(1);
  expect(h.values[0].set).toHaveBeenLastCalledWith(0);
  expect(h.values).toHaveLength(1);
  h.lifecycle.set('active');
  expect(h.values[0].keyframes).toHaveBeenCalledTimes(2);
  expect(h.values).toHaveLength(1);

  // Reduced motion unmounts ShaderEffect cleanly to plain Text, then remounts when re-enabled.
  h.reduceMotion.set(true);
  expect(mounted.tree().type).toBe('Text');
  expect(h.values[0].stop).toHaveBeenCalled();
  h.reduceMotion.set(false);
  expect(mounted.tree().type).toBe('ShaderEffect');
  expect(h.values).toHaveLength(2);
  expect(h.values[1].keyframes).toHaveBeenCalledTimes(1);

  // Settling (`active: false`) permanently disposes the shader wrapper even when mounted active.
  active.set(false);
  expect(mounted.tree()).toMatchObject({ type: 'Text', children: ['Thinking 99'] });
  expect(h.values[1].stop).toHaveBeenCalled();
  const callsAfterSettle = h.values[1].keyframes.mock.calls.length;
  h.lifecycle.set('background');
  h.lifecycle.set('active');
  expect(h.values[1].keyframes).toHaveBeenCalledTimes(callsAfterSettle);

  // Retirement (`current: false`) unmounts an active label.
  active.set(true);
  expect(mounted.tree().type).toBe('ShaderEffect');
  current.set(false);
  expect(mounted.tree().type).toBe('Text');
  h.dispose();
});

it('Android renders live shimmer with paired sweeping mask animations, pauses during scroll without remounting, tolerates width jitter, and skips wrappers when settled', () => {
  const h = harness('android');
  const settled = h.mountShimmer({ text: 'Done', active: false });
  expect(settled.tree()).toMatchObject({ type: 'Text', children: ['Done'] });
  expect(h.values).toHaveLength(0);
  // Settled rows short-circuit before subscribing to scroll/lifecycle/reduceMotion signals.
  expect(h.navigating.subscriberCount()).toBe(0);
  expect(h.lifecycle.subscriberCount()).toBe(0);
  expect(h.reduceMotion.subscriberCount()).toBe(0);

  const active = h.signal(true);
  const label = h.signal('Calibrating');
  const live = h.mountShimmer({
    get text() { return label(); },
    get active() { return active(); },
    class: 'flex-1 min-w-0 text-muted-foreground',
    style: { height: 20, lineHeight: 20 },
  });
  const tree = live.tree() as {
    type: string;
    props: {
      style: Record<string, unknown>;
      onLayout?: (e: { bounds: { size: { width: number } } }) => void;
    };
    children: Array<{ type: string; props: Record<string, unknown>; children?: unknown[] }>;
  };
  expect(tree.type).toBe('View');
  expect(tree.props.style).toMatchObject({ flex: 1, minWidth: 0, height: 20, justifyContent: 'center' });
  expect(tree.children[0]).toMatchObject({
    type: 'Text',
    props: { class: 'text-muted-foreground', style: { width: '100%', lineHeight: 20 } },
    children: ['Calibrating'],
  });
  // Before measurement, no sweep keyframes run yet; base Text is already visible.
  expect(h.values).toHaveLength(2);
  expect(h.values[0].keyframes).not.toHaveBeenCalled();
  expect(h.values[1].keyframes).not.toHaveBeenCalled();

  // Once measured, paired opposite-direction linear sweeps start at SHIMMER_DURATION (1700ms).
  tree.props.onLayout?.({ bounds: { size: { width: 100 } } });
  expect(h.values[0].keyframes).toHaveBeenCalledWith([-56, 100], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });
  expect(h.values[1].keyframes).toHaveBeenCalledWith([56, -100], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });

  // Small layout jitter (e.g. timer digit width changing 100 -> 104 -> 96) does not restart keyframes.
  tree.props.onLayout?.({ bounds: { size: { width: 104 } } });
  tree.props.onLayout?.({ bounds: { size: { width: 96 } } });
  expect(h.values[0].keyframes).toHaveBeenCalledTimes(1);
  expect(h.values[1].keyframes).toHaveBeenCalledTimes(1);

  // Wide label caps spotlight band width at 220 to bound offscreen saveLayer FBO size.
  tree.props.onLayout?.({ bounds: { size: { width: 500 } } });
  expect(h.values[0].keyframes).toHaveBeenLastCalledWith([-220, 500], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });
  expect(h.values[1].keyframes).toHaveBeenLastCalledWith([220, -500], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });

  // Navigation / scroll motion pauses both sweep tracks WITHOUT tearing down or remounting the view tree.
  h.navigating.set(true);
  expect(live.tree().type).toBe('View');
  expect(h.values).toHaveLength(2);
  expect(h.values[0].stop).toHaveBeenCalled();
  expect(h.values[1].stop).toHaveBeenCalled();
  expect(h.values[0].set).toHaveBeenLastCalledWith(0);
  expect(h.values[1].set).toHaveBeenLastCalledWith(0);

  // Resumes immediately using cached width without waiting for another onLayout.
  h.navigating.set(false);
  expect(h.values).toHaveLength(2);
  expect(h.values[0].keyframes).toHaveBeenCalledTimes(3);
  expect(h.values[1].keyframes).toHaveBeenCalledTimes(3);

  // Settling disposes sweep wrapper and stops reacting to future scroll events.
  label.set('Done');
  active.set(false);
  expect(live.tree()).toMatchObject({ type: 'Text', children: ['Done'] });
  const stopCount = h.values[0].stop.mock.calls.length;
  h.navigating.set(true);
  h.navigating.set(false);
  expect(h.values[0].keyframes).toHaveBeenCalledTimes(3);
  expect(h.values[0].stop).toHaveBeenCalledTimes(stopCount);
  h.dispose();
});

it('macOS desktop renders always-visible base Text with paired sweeping spotlight mask animations and stops on reduced motion', () => {
  const h = harness('macos');
  const mounted = h.mountShimmer({ text: '运行中', active: true });
  const tree = mounted.tree() as {
    type: string;
    props: { onLayout?: (e: { bounds: { size: { width: number } } }) => void };
    children: Array<{ type: string; children?: unknown[] }>;
  };
  expect(tree.type).toBe('View');
  expect(tree.children[0]).toMatchObject({ type: 'Text', children: ['运行中'] });
  // Before measurement, no sweep keyframes run yet; base Text is already visible.
  expect(h.values[0].keyframes).not.toHaveBeenCalled();
  expect(h.values[1].keyframes).not.toHaveBeenCalled();
  // Once measured, paired opposite-direction linear sweeps start at SHIMMER_DURATION (1700ms).
  tree.props.onLayout?.({ bounds: { size: { width: 100 } } });
  expect(h.values[0].keyframes).toHaveBeenCalledWith([-56, 100], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });
  expect(h.values[1].keyframes).toHaveBeenCalledWith([56, -100], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });
  h.reduceMotion.set(true);
  expect(mounted.tree().type).toBe('Text');
  expect(h.values[0].stop).toHaveBeenCalled();
  expect(h.values[1].stop).toHaveBeenCalled();
  h.dispose();
});

it('Windows desktop renders live shimmer labels via ShaderEffect sweep and skips wrappers when settled', () => {
  const h = harness('windows');
  const settled = h.mountShimmer({ text: '已完成', active: false });
  expect(settled.tree()).toMatchObject({ type: 'Text', children: ['已完成'] });
  expect(h.values).toHaveLength(0);

  const mounted = h.mountShimmer({
    text: '运行中',
    active: true,
    class: 'flex-1 min-w-0 text-muted-foreground',
    shimmerBaseColor: '#848484cc',
    highlightColor: '#DEDEDE',
    style: { color: '#848484cc', height: 20, lineHeight: 20 },
  });
  const tree = mounted.tree() as {
    type: string;
    props: {
      source: string;
      uniforms: { base: string; highlight: string };
      style: Record<string, unknown>;
    };
    children: Array<{ type: string; props: { class?: string; style: Record<string, unknown> }; children?: unknown[] }>;
  };
  expect(tree.type).toBe('ShaderEffect');
  expect(tree.props.source).toBe(model.SHIMMER_SOURCE);
  expect(tree.props.uniforms).toEqual({ base: '#848484cc', highlight: '#DEDEDE' });
  expect(tree.props.style).toMatchObject({ flex: 1, minWidth: 0, height: 20, justifyContent: 'center' });
  expect(tree.children[0]).toMatchObject({
    type: 'Text',
    props: { class: 'text-muted-foreground', style: { color: '#848484ff', width: '100%', lineHeight: 20 } },
    children: ['运行中'],
  });
  expect(h.values[0].keyframes).toHaveBeenCalledWith([0, 1], {
    duration: model.SHIMMER_DURATION,
    easing: 'linear',
    iterations: 'infinite',
  });
  h.reduceMotion.set(true);
  expect(mounted.tree().type).toBe('Text');
  expect(h.values[0].stop).toHaveBeenCalled();
  h.dispose();
});

it('moving flip layers stay stable through bursts, then play only the newest pending label', async () => {
  const h = harness(), text = h.signal('1');
  h.exports.NativeFlipUpText({ get text() { return text(); }, active: true });
  text.set('2'); text.set('3'); text.set('4');
  expect(h.motions.map(motion => motion.play.mock.calls.length)).toEqual([1, 1]);
  expect(h.flip()).toEqual({ shown: '2', outgoing: '1' });
  h.motions.forEach(motion => motion.finish()); await flush();
  expect(h.motions.map(motion => motion.play.mock.calls.length)).toEqual([2, 2]);
  expect(h.flip()).toEqual({ shown: '4', outgoing: '2' });
  h.motions.forEach(motion => motion.finish()); await flush();
  expect(h.flip()).toEqual({ shown: '4', outgoing: null });
  h.dispose();
});

it('backgrounding lands even an unchanged target and stale completion cannot resume a flip', async () => {
  const h = harness(), text = h.signal('1');
  h.exports.NativeFlipUpText({ get text() { return text(); }, active: true });
  text.set('2');
  h.lifecycle.set('background'); await flush();
  expect(h.flip()).toEqual({ shown: '2', outgoing: null });
  expect(h.motions.map(motion => motion.play.mock.calls.length)).toEqual([1, 1]);
  h.motions.forEach(motion => motion.finish()); await flush();
  expect(h.flip()).toEqual({ shown: '2', outgoing: null });
  h.dispose();
});

it('iOS ShaderEffect strips hex alpha on glyph Text while preserving translucent base uniform', () => {
  const h = harness('ios');
  const tree = h.mountShimmer({
    text: '正在准备',
    active: true,
    shimmerBaseColor: '#848484cc',
    highlightColor: '#DEDEDE',
    style: { color: '#848484cc' },
  }).tree() as {
    type: string;
    props: { uniforms: { base: string; highlight: string } };
    children: Array<{ type: string; props: { style: { color: string } } }>;
  };
  expect(tree.type).toBe('ShaderEffect');
  expect(tree.props.uniforms).toEqual({ base: '#848484cc', highlight: '#DEDEDE' });
  expect(tree.children[0].props.style.color).toBe('#848484ff');
  h.dispose();
});
