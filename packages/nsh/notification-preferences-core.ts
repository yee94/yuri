import { createNotificationDelivery, notificationConfiguration, notificationObject, sameNotificationScope, type NotificationCall, type NotificationLanguage, type NotificationScope } from './notification-core';

export const notificationEventFields = [
  { key: 'notifyOnCompletion', title: 'settings.notifications.page.events.completionLabel' },
  { key: 'notifyOnSubtasks', title: 'settings.notifications.page.events.subtaskLabel' },
  { key: 'notifyOnError', title: 'settings.notifications.page.events.errorLabel' },
  { key: 'notifyOnQuestion', title: 'settings.notifications.page.events.questionLabel' },
  { key: 'notifyOnPermission', title: 'settings.notifications.page.events.permissionLabel' },
  { key: 'notifyOnScheduledTasks', title: 'settings.notifications.page.events.scheduledTasksLabel' },
  { key: 'notifyOnAssistants', title: 'settings.notifications.page.events.assistantsLabel' },
  { key: 'notifyOnGoals', title: 'settings.notifications.page.events.goalsLabel' },
] as const;
export type NotificationPreferenceKey = 'nativeNotificationsEnabled' | typeof notificationEventFields[number]['key'];
export type NotificationPreferences = Readonly<Partial<Record<NotificationPreferenceKey, boolean>>>;
const keys: readonly NotificationPreferenceKey[] = ['nativeNotificationsEnabled', ...notificationEventFields.map(f => f.key)];

const object = (value: unknown): Record<string, unknown> => {
  const d = notificationObject(value);
  if (!d || d.ok === false || d.success === false) throw new Error('notification_invalid_preferences');
  return d;
};
/** Ignore browser-only mode/templates without modifying them on the Host. Never copy arbitrary settings. */
export function notificationPreferences(value: unknown): NotificationPreferences {
  const d = object(value), result: Partial<Record<NotificationPreferenceKey, boolean>> = {};
  for (const key of keys) if (key in d) { if (typeof d[key] !== 'boolean') throw new Error('notification_invalid_preferences'); result[key] = d[key]; }
  return Object.freeze(result);
}
export const notificationPreferenceValue = (snapshot: NotificationPreferences, key: NotificationPreferenceKey) =>
  snapshot[key] ?? (key !== 'nativeNotificationsEnabled' && key !== 'notifyOnSubtasks');
const patch = (value: NotificationPreferences) => {
  if (Object.keys(value).some(k => !keys.includes(k as NotificationPreferenceKey))) throw new Error('notification_invalid_patch');
  return notificationPreferences(value);
};

/** One shared root/page transport: only snapshots returned by its successful, current GET may configure native. */
export function createNotificationSettingsTransport(input: {
  scope: () => NotificationScope | null; language: () => NotificationLanguage; call: NotificationCall;
  read: () => Promise<unknown>; write: (changes: NotificationPreferences) => Promise<unknown>;
}) {
  const delivery = createNotificationDelivery(input);
  type Confirmation = { scope: NotificationScope; preferences: NotificationPreferences };
  type Receipt = { revision: number; scope: NotificationScope; language: NotificationLanguage };
  let revision = 0, confirmed: Confirmation | null = null;
  let reading: (Receipt & { promise: Promise<NotificationPreferences> }) | null = null;
  let configuring: { preferences: NotificationPreferences; revision: number; promise: Promise<void> } | null = null;
  const listeners = new Set<(value: Confirmation) => void>(), receipts = new WeakMap<NotificationPreferences, Receipt>();
  const matches = (r: Receipt) => r.revision === revision && sameNotificationScope(r.scope, input.scope()) && r.language === input.language();

  function read(): Promise<NotificationPreferences> {
    const captured = input.scope(), language = input.language();
    if (!captured) return Promise.reject(new Error('notification_stale'));
    if (reading && matches(reading) && sameNotificationScope(reading.scope, captured)) return reading.promise;
    const receipt: Receipt = { revision: ++revision, scope: { ...captured }, language };
    let promise!: Promise<NotificationPreferences>;
    promise = (async () => {
      try { const prefs = notificationPreferences(await input.read()); if (!matches(receipt)) throw new Error('notification_stale'); receipts.set(prefs, receipt); return prefs; }
      finally { if (reading?.promise === promise) reading = null; }
    })();
    reading = { ...receipt, promise };
    return promise;
  }
  function synchronize(preferences: NotificationPreferences): Promise<void> {
    const receipt = receipts.get(preferences);
    if (!receipt || !matches(receipt)) return Promise.reject(new Error('notification_stale'));
    if (configuring?.preferences === preferences && configuring.revision === revision) return configuring.promise;
    let promise!: Promise<void>;
    promise = (async () => {
      try { await delivery.configure(notificationConfiguration(receipt.scope.hostID, { ...preferences, notificationMode: 'hidden-only' }, input.language())); if (!matches(receipt)) throw new Error('notification_stale'); confirmed = { scope: receipt.scope, preferences }; listeners.forEach(fn => fn(confirmed!)); }
      finally { if (configuring?.promise === promise) configuring = null; }
    })();
    configuring = { preferences, revision, promise };
    return promise;
  }
  async function write(changes: NotificationPreferences) {
    const captured = input.scope(), body = patch(changes);
    if (!captured || !Object.keys(body).length) throw new Error('notification_invalid_patch');
    ++revision; delivery.invalidate();
    const result = await input.write(body);
    if (!sameNotificationScope(captured, input.scope())) throw new Error('notification_stale');
    if (result !== undefined && result !== null && result !== true) object(result);
  }
  return {
    delivery, scope: input.scope, read, synchronize, write,
    confirmed: () => confirmed && sameNotificationScope(confirmed.scope, input.scope()) ? confirmed : null,
    onConfirmed: (listener: (value: Confirmation) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh: async () => { const prefs = await read(); await synchronize(prefs); return prefs; },
    retireReads: () => { ++revision; },
    invalidate: () => { ++revision; delivery.invalidate(); },
  };
}

export type NotificationPreferencesState = {
  snapshot: NotificationPreferences | null; draft: NotificationPreferences; busy: boolean;
  error: 'readFailed' | 'saveUnconfirmed' | 'syncPending' | null; saved: boolean;
  pending: 'unknown' | 'acknowledged' | null; syncPending: boolean;
};

/** ACK, read-back and native synchronization are separate. Retrying synchronization never replays a write. */
export function createNotificationPreferencesController(input: {
  read: () => Promise<NotificationPreferences>; write: (changes: NotificationPreferences) => Promise<void>;
  synchronize: (snapshot: NotificationPreferences) => Promise<void>; current: () => boolean;
  changed: (state: NotificationPreferencesState) => void;
}) {
  let state: NotificationPreferencesState = { snapshot: null, draft: {}, busy: false, error: null, saved: false, pending: null, syncPending: false };
  let submitted: NotificationPreferences | null = null, flight = 0;
  const set = (change: Partial<NotificationPreferencesState>) => { if (input.current()) { state = { ...state, ...change }; input.changed(state); } };

  async function confirm(turn: number) {
    let snapshot: NotificationPreferences;
    try { snapshot = await input.read(); }
    catch { if (turn === flight) set({ error: state.pending === 'acknowledged' ? 'syncPending' : state.pending ? 'saveUnconfirmed' : 'readFailed' }); return; }
    if (!input.current() || turn !== flight) return;
    const expected = submitted, matched = !expected || Object.entries(expected).every(([k, v]) => notificationPreferenceValue(snapshot, k as NotificationPreferenceKey) === v);
    const draft = { ...state.draft };
    if (matched && expected) for (const k of keys) if (k in expected && draft[k] === expected[k]) delete draft[k];
    submitted = null;
    set({ snapshot, draft, pending: null, syncPending: true, error: matched ? null : 'saveUnconfirmed' });
    try {
      await input.synchronize(snapshot);
      if (input.current() && turn === flight) set({ syncPending: false, saved: !!expected && matched, error: matched ? null : 'saveUnconfirmed' });
    } catch { if (turn === flight) set({ error: 'syncPending' }); }
  }
  async function refresh() {
    if (state.busy || !input.current()) return;
    const turn = ++flight;
    set({ busy: true, saved: false });
    try { await confirm(turn); } finally { if (turn === flight) set({ busy: false }); }
  }
  return {
    state: () => state,
    value: (key: NotificationPreferenceKey) => state.draft[key] ?? notificationPreferenceValue(state.snapshot ?? {}, key),
    adopt(snapshot: NotificationPreferences) {
      if (!input.current() || state.busy || state.pending) return;
      const draft = { ...state.draft };
      for (const k of keys) if (k in draft && draft[k] === notificationPreferenceValue(snapshot, k)) delete draft[k];
      set({ snapshot, draft, syncPending: false, error: state.error === 'readFailed' || state.error === 'syncPending' ? null : state.error });
    },
    edit(key: NotificationPreferenceKey, value: boolean) {
      if (!input.current() || !state.snapshot || state.busy || state.pending) return;
      const next = { ...state.draft, ...patch({ [key]: value }) };
      if (value === notificationPreferenceValue(state.snapshot, key)) delete next[key];
      set({ draft: next, saved: false });
    },
    resume() { if (!input.current()) return false; flight++; if (state.busy) set({ busy: false }); return !state.snapshot || state.pending !== null || state.syncPending; },
    refresh,
    async save() {
      if (state.busy || !input.current() || !state.snapshot) return;
      if (state.pending || state.syncPending) { await refresh(); return; }
      if (!Object.keys(state.draft).length) return;
      const turn = ++flight; submitted = patch(state.draft);
      set({ busy: true, saved: false, error: null, pending: 'unknown' });
      try {
        try { await input.write(submitted); } catch { if (turn === flight) set({ error: 'saveUnconfirmed' }); return; }
        if (!input.current() || turn !== flight) return;
        set({ pending: 'acknowledged' }); await confirm(turn);
      } finally { if (turn === flight) set({ busy: false }); }
    },
  };
}
