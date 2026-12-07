import { createNativeHistoryFooter, type NativeHistoryFooterSnapshot } from './history-footer';
import { createNaturalFooterReader, type NativeHistoryNaturalRef } from './history-footer-natural';
import type { NativeHistoryPresentation } from './history-presentation';

type OffsetEvent = { offset: { y: number } };
type LayoutEvent = { bounds: { size: { height: number } } };
export type NativeHistoryFooterControllerSnapshot = NativeHistoryFooterSnapshot & { naturalGeneration: number; eventGeneration: number; measuring: boolean; measurementError: string };
export type NativeHistoryFooterConfirmation = 'confirmed' | 'stale' | 'unavailable' | 'failed';

/** Presentation/measurement only. All scroll geometry writes remain inside inverted List. */
export function createNativeHistoryFooterController(options: { current: () => boolean; changed?: (value: NativeHistoryFooterControllerSnapshot) => void }) {
  let facts: NativeHistoryPresentation | undefined, enabled = false, contentKey = '', disposed = false, wasActive = false, naturalGeneration = 0, eventGeneration = 0, eventCapture = 0, confirmation = 0, measuring = false, measurementError = '', publishing = 0;
  const footer = createNativeHistoryFooter(() => publish()), reader = createNaturalFooterReader((scope, height, key) => footer.onLayout(scope, height, key));
  const snapshot = (): NativeHistoryFooterControllerSnapshot => ({ ...footer.snapshot(), naturalGeneration, eventGeneration, measuring, measurementError }), publish = () => { if (!publishing) options.changed?.(snapshot()); };
  const transaction = (work: () => void) => { publishing++; try { work(); } finally { publishing--; publish(); } }, resetMeasure = () => { confirmation++; measuring = false; footer.invalidateMeasurement(); }, bumpNatural = () => { naturalGeneration++; confirmation++; measuring = false; measurementError = ''; };
  const context = () => !facts ? null : { scope: JSON.stringify([facts.scope.hostID, facts.scope.generation, facts.scope.owner, facts.scope.historyGeneration, facts.scope.targetKind, facts.scope.targetID, facts.scope.directory]), active: !disposed && options.current(), enabled, visible: facts.more || !!facts.historyError || facts.boundaryMissing || facts.repairPending || facts.hasGap, readError: !!facts.readError, contentKey: JSON.stringify([facts.more, facts.historyError, facts.boundaryMissing, facts.repairPending, facts.hasGap, contentKey]) };
  const invalidateAll = (resetFooter = false) => { bumpNatural(); reader.invalidate(); footer.invalidateMeasurement(); eventGeneration++; eventCapture++; footer.invalidateScroll(); if (resetFooter) footer.reset(); };
  function apply(authority: NativeHistoryPresentation['authority'] = 'presentation') {
    const next = context(); if (!next) return;
    const prev = footer.snapshot(), scopeChanged = next.scope !== prev.scope, reset = authority === 'reset';
    if (scopeChanged || reset) wasActive = false;
    if (scopeChanged || (prev.active && !next.active) || (!scopeChanged && !prev.active && next.active && wasActive) || reset) invalidateAll(reset);
    // Keep the pre-hide height until successful authority has decided the footprint.
    else if (next.visible !== prev.visible || next.contentKey !== prev.contentKey) bumpNatural();
    footer.update(next, authority === 'successful-history' ? authority : 'presentation'); reader.update(next); wasActive ||= next.active;
  }
  const live = () => { if (!disposed && options.current()) return footer.snapshot().active; if (!disposed && footer.snapshot().active) transaction(() => apply()); return false; };
  return {
    snapshot,
    beforeHistoryPresentationFlush(next: NativeHistoryPresentation) { if (!disposed) transaction(() => { facts = next; apply(next.authority); }); },
    syncActivity() { if (!disposed) transaction(() => apply()); },
    setEnabled(value: boolean) { if (disposed || !value && footer.snapshot().minHeight > 0) return false; if (enabled !== value) transaction(() => { enabled = value; apply(); }); return true; },
    setContentKey(value: string) { if (!disposed && contentKey !== value) transaction(() => { contentKey = value; apply(); }); },
    captureNatural() {
      const { scope, contentKey: key = '' } = footer.snapshot(), generation = naturalGeneration, source = reader.captureSource(scope ?? '', key);
      let retired = false; transaction(() => { measurementError = ''; resetMeasure(); });
      const matches = () => !disposed && !retired && generation === naturalGeneration && footer.snapshot().scope === scope;
      const retire = () => { if (retired) return; const owned = matches() && source.current(); source.retire(); retired = true; if (owned) transaction(resetMeasure); };
      return {
        retire,
        ref(node: NativeHistoryNaturalRef | null) { if (!matches()) return false; if (!node) { retire(); return true; } const owned = source.current(), admitted = source.ref(node); if (owned && !admitted) transaction(resetMeasure); return admitted; },
        onLayout(event: LayoutEvent) { if (!matches() || !source.current()) return false; if (footer.snapshot().active && !options.current()) { live(); return false; } let admitted = false; transaction(() => { admitted = source.onLayout(event); if (admitted && footer.snapshot().measuredHeight > 0) measurementError = ''; }); return admitted; },
        async confirm(): Promise<NativeHistoryFooterConfirmation> {
          if (!matches() || !live() || !source.current() || !footer.snapshot().visible) return 'unavailable';
          const id = ++confirmation, stillValid = () => matches() && id === confirmation && live() && source.current();
          transaction(() => { measuring = true; measurementError = ''; });
          try { const admitted = await reader.measure(); if (!stillValid()) return 'stale'; if (admitted || footer.snapshot().measuredHeight > 0) return 'confirmed'; measurementError = 'unmeasured-natural-height'; return 'unavailable'; }
          catch { if (!stillValid()) return 'stale'; measurementError = 'natural-measurement-failed'; return 'failed'; }
          finally { if (matches() && id === confirmation) transaction(() => { measuring = false; }); }
        },
      };
    },
    captureEvents() {
      const generation = eventGeneration, capture = ++eventCapture; footer.invalidateScroll();
      let retired = false; const admit = () => !retired && capture === eventCapture && generation === eventGeneration && live();
      return {
        onScrollDragStart: (e: OffsetEvent) => { if (admit()) footer.onScrollDragStart(e.offset.y); }, onScroll: (e: OffsetEvent) => { if (admit()) footer.onScroll(e.offset.y); },
        onScrollEnd: (e: OffsetEvent) => { if (admit()) footer.onScrollEnd(e.offset.y); },
        // Call only from the existing historyScroll loadLatest admission, not another native listener.
        onLatest: () => { if (admit()) footer.onLatest(); },
        retire: () => { if (!retired && capture === eventCapture) footer.invalidateScroll(); retired = true; },
      };
    },
    reset() { if (!disposed) transaction(() => { facts = undefined; wasActive = false; invalidateAll(true); }); },
    dispose() { if (!disposed) transaction(() => { disposed = true; facts = undefined; invalidateAll(true); }); },
  };
}
