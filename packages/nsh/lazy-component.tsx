import { signal, type JSX } from 'nsh';

export function createLazyComponent<P extends object = Record<string, never>>(
  loader: () => Promise<(...args: any[]) => JSX.Element>,
) {
  let resolved: ((...args: any[]) => JSX.Element) | null = null;
  let pending: Promise<void> | null = null;
  const ready = signal(false);
  return function LazySlot(props: P) {
    if (!resolved && !pending) {
      pending = loader()
        .then(Comp => {
          resolved = Comp;
          ready.set(true);
        })
        .catch(() => {})
        .finally(() => {
          pending = null;
        });
    }
    return <If when={ready() && resolved !== null}>{() => resolved!(props)}</If>;
  };
}
