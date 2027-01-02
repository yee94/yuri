import type { HostAccess } from './permissions.ts';

export function testAccess(access: ReturnType<HostAccess['read']> = 'full') {
  let listener: Parameters<HostAccess['subscribe']>[0] | undefined;
  return {
    read: () => access,
    subscribe(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; },
    set(value: typeof access) { access = value; listener?.(value); },
  };
}
