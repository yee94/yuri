type Context = { scope: string; active: boolean; visible: boolean; contentKey: string };
export type NativeHistoryNaturalRef = { measure(): Promise<{ bounds: { size: { height: number } } } | null | undefined> };

/** Natural-content reader. No held wrapper/ref, timers, or scroll geometry. */
export function createNaturalFooterReader(accept: (scope: string, height: number, contentKey: string) => boolean) {
  let context: Context | undefined, ref: NativeHistoryNaturalRef | null = null, ticket = 0, sourceGen = 0, bindingGen = 0, wasActive = false, initialLayout = true;
  const attach = (next: NativeHistoryNaturalRef | null) => { if (ref !== next) { ref = next; ticket++; sourceGen++; } };
  const layout = (node: NativeHistoryNaturalRef | null, scope: string, contentKey: string, height: number) => {
    if (!context || node !== ref || !ref || context.scope !== scope || context.contentKey !== contentKey || !context.visible || !context.active && (!initialLayout || wasActive)) return false;
    ticket++; // A newer real layout supersedes a pending ref read.
    return accept(scope, height, contentKey);
  };
  return {
    attach, layout,
    update(next: Context) {
      if (!context || context.scope !== next.scope || context.contentKey !== next.contentKey || context.visible !== next.visible || context.active && !next.active) sourceGen++;
      if (!context || context.scope !== next.scope) { wasActive = false; initialLayout = true; }
      if (context?.active && !next.active) initialLayout = false;
      if (!context || (Object.keys(next) as Array<keyof Context>).some(k => next[k] !== context![k])) ticket++;
      context = { ...next }; wasActive ||= next.active;
    },
    captureLayout(node: NativeHistoryNaturalRef | null, scope: string, contentKey: string) { const gen = sourceGen; return (height: number) => gen === sourceGen && layout(node, scope, contentKey, height); },
    captureSource(scope: string, contentKey: string) {
      const binding = ++bindingGen; attach(null);
      const born = sourceGen;
      let node: NativeHistoryNaturalRef | undefined, gen: number | undefined, retired = false;
      const alive = () => !retired && binding === bindingGen, retire = () => { if (alive() && node === ref) attach(null); retired = true; };
      return {
        current: () => alive() && gen === sourceGen, retire,
        ref(next: NativeHistoryNaturalRef | null) {
          if (!alive() || (!node && born !== sourceGen)) { retire(); return false; }
          if (!next) { retire(); return true; }
          if (node) { if (node !== next) { retire(); return false; } return gen === sourceGen; }
          node = next; attach(next); gen = sourceGen; return true;
        },
        onLayout: (e: { bounds: { size: { height: number } } }) => alive() && gen === sourceGen && !!node && layout(node, scope, contentKey, e.bounds.size.height),
      };
    },
    async measure() {
      if (!context?.active || !context.visible || !ref) return false;
      const captured = { ...context }, node = ref, id = ++ticket;
      const matches = () => id === ticket && node === ref && context?.active && context.visible && context.scope === captured.scope && context.contentKey === captured.contentKey;
      try {
        const height = (await node.measure())?.bounds.size.height;
        return matches() && height !== undefined && Number.isFinite(height) && height > 0 && accept(captured.scope, height, captured.contentKey);
      } catch (failure) { if (!matches()) return false; throw failure; }
    },
    invalidate() { ticket++; sourceGen++; bindingGen++; ref = null; context = undefined; wasActive = initialLayout = false; },
  };
}
