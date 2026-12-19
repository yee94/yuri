import { record, sessionActivityAt, type Row } from './model';

/** Matches Electron `PINNED_SESSION_ORDER_SCOPE` (`packages/ui/src/components/session/sidebar/pinnedSessions.ts`). */
export const PINNED_SESSION_ORDER_SCOPE = '__pinned__';

/** Shared persistent scope for active task-view session ordering across desktop, mobile, and web. */
export const TASK_SESSION_ORDER_SCOPE = '__tasks__';

export function remoteOrderScopeKey(project: { path: string; id: string }): string {
  return project.path.replace(/\\/g, '/').replace(/\/+$/, '') || project.id;
}

export function effectiveRemoteOrder(summary: SessionOrderSnapshot | null, override?: SessionOrderSnapshot): SessionOrderSnapshot | null {
  return override && override.revision >= (summary?.revision ?? 0) ? override : summary;
}

export type SessionOrderSnapshot = {
  revision: number;
  sessionOrderByScope: Record<string, string[]>;
  sessionOrderActivityByScope: Record<string, Record<string, number>>;
};

export const EMPTY_SESSION_ORDER_SNAPSHOT: SessionOrderSnapshot = {
  revision: 0,
  sessionOrderByScope: {},
  sessionOrderActivityByScope: {},
};

type OrderableSession = {
  id: string;
  updated: number;
  created?: number;
  metadata?: Row;
};

export function parseSessionOrderSnapshot(payload: unknown): SessionOrderSnapshot {
  const v = record(payload);
  const rawOrders = v.sessionOrderByScope;
  const rawActivity = v.sessionOrderActivityByScope;
  if (
    !Number.isSafeInteger(v.revision) ||
    Number(v.revision) < 0 ||
    !rawOrders ||
    typeof rawOrders !== 'object' ||
    Array.isArray(rawOrders) ||
    !rawActivity ||
    typeof rawActivity !== 'object' ||
    Array.isArray(rawActivity)
  ) {
    throw new Error('Invalid session order snapshot');
  }
  const orders = rawOrders as Record<string, unknown>;
  const activity = rawActivity as Record<string, unknown>;
  if (
    !Object.values(orders).every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string')) ||
    !Object.values(activity).every(
      entry =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        Object.values(entry as Record<string, unknown>).every(t => typeof t === 'number' && Number.isFinite(t)),
    )
  ) {
    throw new Error('Invalid session order entries');
  }
  return {
    revision: Number(v.revision),
    sessionOrderByScope: orders as Record<string, string[]>,
    sessionOrderActivityByScope: activity as Record<string, Record<string, number>>,
  };
}

/**
 * Ranks pinned sessions by saved `__pinned__` manual order, falling back to
 * activity time (then creation time) descending.
 */
export function orderPinnedSessions<T extends OrderableSession>(
  sessions: readonly T[],
  snapshot: SessionOrderSnapshot | null | undefined,
  getActivity: (item: T) => number = sessionActivityAt,
): T[] {
  const manualOrder = snapshot?.sessionOrderByScope[PINNED_SESSION_ORDER_SCOPE];
  const rank = manualOrder && manualOrder.length > 0 ? new Map(manualOrder.map((id, i) => [id, i])) : null;
  const fallbackRank = manualOrder?.length ?? 0;
  return [...sessions].sort((a, b) => {
    if (rank) {
      const diff = (rank.get(a.id) ?? fallbackRank) - (rank.get(b.id) ?? fallbackRank);
      if (diff !== 0) return diff;
    }
    const activityDiff = getActivity(b) - getActivity(a);
    if (activityDiff !== 0) return activityDiff;
    return (b.created ?? 0) - (a.created ?? 0);
  });
}

/**
 * Applies saved manual drag order + activity-bump promotion matching Electron
 * `buildEffectiveSessionOrder` (`packages/ui/src/components/session/sidebar/sessionSortableOrder.ts`).
 */
export function orderScopedSessions<T extends OrderableSession>(
  sessions: readonly T[],
  scopeKey: string,
  snapshot: SessionOrderSnapshot | null | undefined,
  getActivity: (item: T) => number = sessionActivityAt,
  options?: { preserveNaturalOrder?: boolean; pinnedIds?: ReadonlySet<string> },
): T[] {
  const pinnedIds = options?.pinnedIds;
  if (pinnedIds && pinnedIds.size > 0 && sessions.length > 1) {
    const pinned: T[] = [];
    const unpinned: T[] = [];
    for (let i = 0; i < sessions.length; i++) {
      const item = sessions[i]!;
      if (pinnedIds.has(item.id)) pinned.push(item);
      else unpinned.push(item);
    }
    if (pinned.length > 0 && unpinned.length > 0) {
      const partitionOptions = options?.preserveNaturalOrder ? { preserveNaturalOrder: true } : undefined;
      const orderedPinned =
        pinned.length > 1 ? orderScopedSessions(pinned, scopeKey, snapshot, getActivity, partitionOptions) : pinned;
      const orderedUnpinned = orderScopedSessions(unpinned, scopeKey, snapshot, getActivity, partitionOptions);
      return [...orderedPinned, ...orderedUnpinned];
    }
  }
  let natural: T[];
  if (options?.preserveNaturalOrder || sessions.length <= 1) {
    natural = [...sessions];
  } else {
    let alreadySorted = true;
    let prevAct = getActivity(sessions[0]!);
    for (let i = 1; i < sessions.length; i++) {
      const act = getActivity(sessions[i]!);
      if (act > prevAct) {
        alreadySorted = false;
        break;
      }
      prevAct = act;
    }
    natural = alreadySorted
      ? [...sessions]
      : [...sessions].sort((a, b) => getActivity(b) - getActivity(a));
  }
  const saved = snapshot?.sessionOrderByScope[scopeKey];
  if (!saved || saved.length === 0) return natural;

  let baseOrder: T[];
  const byId = new Map<string, T>();
  let uniqueIds = true;
  for (let i = 0; i < natural.length; i++) {
    const item = natural[i]!;
    if (byId.has(item.id)) {
      uniqueIds = false;
      break;
    }
    byId.set(item.id, item);
  }
  if (uniqueIds) {
    baseOrder = [];
    for (let i = 0; i < saved.length; i++) {
      const id = saved[i]!;
      const item = byId.get(id);
      if (item !== undefined) {
        baseOrder.push(item);
        byId.delete(id);
      }
    }
    if (byId.size > 0) {
      for (let i = 0; i < natural.length; i++) {
        const item = natural[i]!;
        if (byId.has(item.id)) baseOrder.push(item);
      }
    }
  } else {
    const savedRank = new Map(saved.map((id, i) => [id, i]));
    baseOrder = [...natural].sort(
      (a, b) => (savedRank.get(a.id) ?? Number.POSITIVE_INFINITY) - (savedRank.get(b.id) ?? Number.POSITIVE_INFINITY),
    );
  }
  const savedActivity = snapshot?.sessionOrderActivityByScope[scopeKey] ?? {};

  let savedSet: Set<string> | null = null;
  let maxSavedBaseline = 0;
  for (const ts of Object.values(savedActivity)) {
    if (ts > maxSavedBaseline) maxSavedBaseline = ts;
  }

  const bumped: T[] = [];
  const savedStable: T[] = [];
  const unseenUnbumped: T[] = [];
  for (let i = 0; i < baseOrder.length; i++) {
    const item = baseOrder[i]!;
    const baseline = savedActivity[item.id];
    if (baseline !== undefined) {
      if (getActivity(item) > baseline) bumped.push(item);
      else savedStable.push(item);
      continue;
    }
    if (!savedSet) savedSet = new Set(saved);
    if (savedSet.has(item.id)) {
      savedStable.push(item);
      continue;
    }
    // Only promote an unseen session above manual order if its activity is genuinely newer than
    // the recorded manual-order baseline. Older sessions loaded asynchronously (e.g. remote SSH
    // hosts connecting after local tasks were ordered) merge by activity among stable rows.
    if (maxSavedBaseline > 0 && getActivity(item) > maxSavedBaseline) {
      bumped.push(item);
    } else {
      unseenUnbumped.push(item);
    }
  }

  if (bumped.length === 0 && unseenUnbumped.length === 0) return baseOrder;

  const baseIndex = new Map(baseOrder.map((item, i) => [item.id, i]));
  bumped.sort((left, right) => {
    const activityDelta = getActivity(right) - getActivity(left);
    if (activityDelta !== 0) return activityDelta;
    return (baseIndex.get(left.id) ?? 0) - (baseIndex.get(right.id) ?? 0);
  });

  if (unseenUnbumped.length === 0) {
    return [...bumped, ...savedStable];
  }

  unseenUnbumped.sort((left, right) => {
    const activityDelta = getActivity(right) - getActivity(left);
    if (activityDelta !== 0) return activityDelta;
    return (baseIndex.get(left.id) ?? 0) - (baseIndex.get(right.id) ?? 0);
  });

  // Merge unseen older sessions into savedStable using suffix-max baselines so an older
  // remote session never jumps above a newer saved row (or a row manually dragged above it),
  // while preserving savedStable's exact manual relative order.
  const suffixMax = new Array<number>(savedStable.length);
  for (let i = savedStable.length - 1; i >= 0; i--) {
    const item = savedStable[i]!;
    const stamp = savedActivity[item.id] ?? getActivity(item);
    suffixMax[i] = i + 1 < savedStable.length ? Math.max(stamp, suffixMax[i + 1]!) : stamp;
  }
  const mergedStable: T[] = [];
  let sIdx = 0;
  let uIdx = 0;
  while (sIdx < savedStable.length && uIdx < unseenUnbumped.length) {
    const unseenItem = unseenUnbumped[uIdx]!;
    if (getActivity(unseenItem) > suffixMax[sIdx]!) {
      mergedStable.push(unseenItem);
      uIdx++;
    } else {
      mergedStable.push(savedStable[sIdx++]!);
    }
  }
  while (sIdx < savedStable.length) mergedStable.push(savedStable[sIdx++]!);
  while (uIdx < unseenUnbumped.length) mergedStable.push(unseenUnbumped[uIdx++]!);
  return [...bumped, ...mergedStable];
}

/**
 * Applies persisted `__tasks__` order over already-ranked active task sessions
 * (preserving attention-first natural ranking for unranked/fallback rows).
 */
export function orderTaskSessions<T extends OrderableSession>(
  sessions: readonly T[],
  snapshot: SessionOrderSnapshot | null | undefined,
  getActivity: (item: T) => number = sessionActivityAt,
): T[] {
  return orderScopedSessions(sessions, TASK_SESSION_ORDER_SCOPE, snapshot, getActivity, { preserveNaturalOrder: true });
}

export function buildSessionReorderMutation(input: {
  snapshot: SessionOrderSnapshot | null | undefined;
  scopeKey: string;
  visibleIds: readonly string[];
  allScopeIds: readonly string[];
  activityById: Readonly<Record<string, number>>;
  activeId: string;
  overId: string;
}): {
  order: string[];
  activity: Record<string, number>;
  optimistic: SessionOrderSnapshot;
} | null {
  const { snapshot, scopeKey, visibleIds, allScopeIds, activityById, activeId, overId } = input;
  if (!scopeKey || activeId === overId) return null;
  const nextVisible = [...new Set(visibleIds)];
  const visible = [...nextVisible];
  const from = nextVisible.indexOf(activeId);
  const to = nextVisible.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;

  nextVisible.splice(from, 1);
  nextVisible.splice(to, 0, activeId);

  const previousOrder = snapshot?.sessionOrderByScope[scopeKey] ?? [];
  const previousActivity = snapshot?.sessionOrderActivityByScope[scopeKey] ?? {};
  const visibleSet = new Set(visible);
  const loadedBase: string[] = [];
  const loadedSet = new Set<string>();
  for (const id of allScopeIds) {
    if (!loadedSet.has(id)) {
      loadedSet.add(id);
      loadedBase.push(id);
    }
  }
  for (const id of visible) {
    if (!loadedSet.has(id)) {
      loadedSet.add(id);
      loadedBase.push(id);
    }
  }
  // Rebuild loaded scope order by replacing only the visible slots with `nextVisible`,
  // keeping collapsed/off-screen loaded sessions in their exact current effective positions.
  const nextLoaded: string[] = [];
  let visibleSlot = 0;
  for (const id of loadedBase) {
    if (visibleSet.has(id)) {
      nextLoaded.push(nextVisible[visibleSlot++]!);
    } else {
      nextLoaded.push(id);
    }
  }
  while (visibleSlot < nextVisible.length) {
    nextLoaded.push(nextVisible[visibleSlot++]!);
  }

  // Newly active/bumped loaded items belong ahead of stale unloaded entries in `previousOrder`,
  // while still preserving unloaded slots (e.g. another host not loaded yet) among stable items.
  let promotedPrefixEnd = 0;
  if (scopeKey !== PINNED_SESSION_ORDER_SCOPE && previousOrder.length > 0) {
    const previousSet = new Set(previousOrder);
    let maxPreviousBaseline = 0;
    for (const ts of Object.values(previousActivity)) {
      if (ts > maxPreviousBaseline) maxPreviousBaseline = ts;
    }
    for (let i = 0; i < nextLoaded.length; i++) {
      const id = nextLoaded[i]!;
      const prevBase = previousActivity[id];
      const curAct = activityById[id] ?? 0;
      const promoted =
        prevBase !== undefined
          ? curAct > prevBase
          : !previousSet.has(id) && (maxPreviousBaseline === 0 || curAct > maxPreviousBaseline);
      if (promoted) promotedPrefixEnd = i + 1;
    }
  }

  const promotedLoaded = nextLoaded.slice(0, promotedPrefixEnd);
  const restLoaded = nextLoaded.slice(promotedPrefixEnd);
  const restLoadedSet = new Set(restLoaded);

  const order: string[] = [...promotedLoaded];
  const seenPrev = new Set<string>();
  let restSlot = 0;
  for (const id of previousOrder) {
    if (seenPrev.has(id)) continue;
    seenPrev.add(id);
    if (!loadedSet.has(id)) {
      order.push(id);
      continue;
    }
    if (restLoadedSet.has(id) && restSlot < restLoaded.length) {
      order.push(restLoaded[restSlot++]!);
    }
  }
  while (restSlot < restLoaded.length) {
    order.push(restLoaded[restSlot++]!);
  }
  const activity = scopeKey === PINNED_SESSION_ORDER_SCOPE ? {} : {
    ...snapshot?.sessionOrderActivityByScope[scopeKey], ...activityById,
  };
  const optimistic: SessionOrderSnapshot = {
    revision: snapshot?.revision ?? 0,
    sessionOrderByScope: {
      ...(snapshot?.sessionOrderByScope ?? {}),
      [scopeKey]: order,
    },
    sessionOrderActivityByScope: {
      ...(snapshot?.sessionOrderActivityByScope ?? {}),
      [scopeKey]: activity,
    },
  };
  return { order, activity, optimistic };
}

export type SessionReorderStep = Readonly<{
  activeId: string;
  overId: string;
  visibleIds: readonly string[];
}>;

/**
 * Resolves the adjacent neighbor target for moving `sessionId` up (`-1`) or down (`1`)
 * within `visibleIds`. Returns `null` when absent or already at the scope boundary.
 */
export function resolveAdjacentSessionReorder(
  visibleIds: readonly string[],
  sessionId: string,
  delta: -1 | 1,
): SessionReorderStep | null {
  if (!sessionId || visibleIds.length < 2) return null;
  const from = visibleIds.indexOf(sessionId);
  if (from < 0) return null;
  const to = from + delta;
  if (to < 0 || to >= visibleIds.length) return null;
  const overId = visibleIds[to];
  if (!overId || overId === sessionId) return null;
  return { activeId: sessionId, overId, visibleIds };
}
