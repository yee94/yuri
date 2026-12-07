import { readNotificationSessionRecord } from './template-runtime.js';
import { completionEvent, createFamilyCompletionGate } from './family-completion-gate.js';
import { makeOpenCodeV2Client } from '../opencode/v2-client.js';
import { getNativeSessionGoal } from '../opencode/native-goal.js';
import { isVisibleSession } from '../session-index/service.js';
import { Goal } from '@opencode/schema/goal';
import { Schema } from 'effect';
import { createNotificationAdmission } from './admission-event.js';

const trimmedText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '');

const readNotificationEventFields = (payload) => {
  const properties = payload?.properties && typeof payload.properties === 'object' && !Array.isArray(payload.properties)
    ? payload.properties
    : {};
  const data = payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? payload.data
    : {};
  const form = (properties.form && typeof properties.form === 'object' ? properties.form : null)
    || (data.form && typeof data.form === 'object' ? data.form : null);
  const questions = Array.isArray(properties.questions)
    ? properties.questions
    : (Array.isArray(data.questions) ? data.questions : []);
  const firstQuestion = questions[0] && typeof questions[0] === 'object' ? questions[0] : null;
  const field = Array.isArray(form?.fields)
    ? form.fields.find((item) => item && typeof item === 'object' && item.hidden !== true)
    : null;
  return {
    requestId: trimmedText(properties.id)
      || trimmedText(properties.requestID)
      || trimmedText(properties.requestId)
      || trimmedText(data.id)
      || trimmedText(data.requestID)
      || trimmedText(data.requestId)
      || trimmedText(form?.id),
    permission: trimmedText(properties.permission) || trimmedText(data.permission) || trimmedText(data.action),
    message: trimmedText(data.message) || trimmedText(properties.message),
    header: trimmedText(firstQuestion?.header) || trimmedText(field?.title) || trimmedText(form?.title),
    questionText: trimmedText(firstQuestion?.question)
      || trimmedText(field?.description)
      || trimmedText(field?.title)
      || trimmedText(form?.title),
  };
};

export const createNotificationTriggerRuntime = (deps) => {
  const {
    readSettingsFromDisk,
    prepareNotificationLastMessage,
    buildTemplateVariables,
    extractLastMessageText,
    fetchLastAssistantMessageText,
    resolveNotificationTemplate,
    shouldApplyResolvedTemplateMessage,
    emitDesktopNotification,
    broadcastUiNotification,
    sendPushToAllUiSessions,
    sendApnsToAllUiSessions,
    sendLiveActivityEnd,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
  } = deps;
  let getIsSessionAutoAccepting = deps.getIsSessionAutoAccepting;
  const setGetIsSessionAutoAccepting = (resolver) => {
    getIsSessionAutoAccepting = typeof resolver === 'function' ? resolver : undefined;
  };

  // App-icon badge for native push: the set of DISTINCT collapse-ids (the push
  // `tag`, e.g. `ready-<sessionId>` / `permission-<requestKey>`) we've sent since
  // the app was last foregrounded. The badge is the absolute APNs `aps.badge`.
  //
  // We key by `tag`, not sessionId, because the tag IS the banner identity: iOS
  // uses it as `apns-collapse-id`, so same-tag pushes REPLACE one banner while
  // different tags are distinct banners. One session can raise several banners
  // (ready + question + permission are different tags), so counting sessionIds
  // both over- and under-counts the lock-screen stack; counting tags mirrors it.
  //
  // We deliberately do NOT derive this from the live attention snapshot
  // (needsAttention/isViewed): that machinery is for in-app indicators on
  // connected clients — a backgrounded client stays "viewing", and needsAttention
  // is set by a separate session.status event that races the push trigger. The
  // set is cleared when a UI client reports visible (`clearPendingPushBadge`),
  // the same moment the device zeroes its icon badge on becomeActive.
  const pendingPushTags = new Set();
  const clearPendingPushBadge = () => {
    pendingPushTags.clear();
  };
  const trackPushAndCountBadge = (tag) => {
    if (typeof tag === 'string' && tag.length > 0) {
      pendingPushTags.add(tag);
    }
    return pendingPushTags.size;
  };

  const stringifyApnsData = (data) => {
    if (!data || typeof data !== 'object') return undefined;
    const next = {};
    for (const [key, value] of Object.entries(data)) {
      if (typeof value !== 'string' || value.length === 0) continue;
      next[key] = value;
    }
    return Object.keys(next).length > 0 ? next : undefined;
  };

  // Generic notification for native push (per the mobile design): a fixed, scenario-based
  // title + the session name as the body. No model/project/message content crosses the relay.
  // Title strings are localized per device token locale inside sendApnsToAllUiSessions.
  // Contact turns opt out via preserveAlert — those keep nickname + spoken text.
  const toApnsGenericPayload = (payload, scheduleTarget) => {
    const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
    const sessionName = typeof data.sessionName === 'string' && data.sessionName.trim().length > 0
      ? data.sessionName.trim()
      : '';
    const type = typeof data.type === 'string' ? data.type : undefined;
    return {
      type,
      sessionName,
      badge: trackPushAndCountBadge(typeof payload?.tag === 'string' ? payload.tag : undefined),
      tag: payload?.tag,
      // sessionId is forwarded so a tapped push can deep-link; it is an opaque id, not content.
      data: typeof data.sessionId === 'string' ? { sessionId: data.sessionId } : undefined,
      ...(typeof scheduleTarget?.taskID === 'string' && typeof scheduleTarget?.projectID === 'string' ? { scheduleTarget } : {}),
    };
  };

  const toApnsContactPayload = (payload) => {
    const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
    const title = typeof payload?.title === 'string' && payload.title.trim()
      ? payload.title.trim()
      : 'Assistant';
    const body = typeof payload?.body === 'string' ? payload.body : '';
    return {
      title,
      body,
      badge: trackPushAndCountBadge(typeof payload?.tag === 'string' ? payload.tag : undefined),
      tag: payload?.tag,
      data: stringifyApnsData({
        assistantID: data.assistantID,
        url: typeof data.assistantID === 'string' && data.assistantID.trim()
          ? `yuri://assistant/${encodeURIComponent(data.assistantID.trim())}`
          : (typeof data.url === 'string' ? data.url : undefined),
      }),
    };
  };

  // Fan a notification out to every delivery channel: browser web-push (full templated
  // payload) and native iOS APNs (generic model-based text, unless preserveAlert).
  // Both share the dedup tag; a failure in one channel must not block the other.
  // Visibility on any other client never suppresses delivery — every subscribed
  // surface gets the push.
  const fanoutPush = (payload, options = {}) => Promise.all([
    Promise.resolve().then(() => deps.sendNativeNotification?.({
      title: payload.title,
      body: payload.body,
      tag: payload.tag,
      kind: payload.data?.type,
      sessionId: payload.data?.sessionId,
      assistantID: payload.data?.assistantID,
      requireHidden: true,
    })).catch(() => { console.warn('[Native notifications] fanout failed'); }),
    Promise.resolve(sendPushToAllUiSessions?.(payload, options)).catch((error) => {
      console.warn('[Push] web-push fanout failed:', error?.message ?? error);
    }),
    Promise.resolve(sendApnsToAllUiSessions?.(
      options.preserveAlert === true ? toApnsContactPayload(payload) : toApnsGenericPayload(payload, options.scheduleTarget),
      options,
    )).catch((error) => {
      console.warn('[APNs] fanout failed:', error?.message ?? error);
    }),
  ]);

  let getIsWindowFocused = typeof deps.getIsWindowFocused === 'function'
    ? deps.getIsWindowFocused
    : null;

  const setGetIsWindowFocused = (cb) => {
    getIsWindowFocused = typeof cb === 'function' ? cb : null;
  };

  const PUSH_QUESTION_DEBOUNCE_MS = 500;
  const PUSH_PERMISSION_DEBOUNCE_MS = 500;
  const pushQuestionDebounceTimers = new Map();
  const pushPermissionDebounceTimers = new Map();
  const notifiedPermissionRequests = new Set();

  const sessionMetaCache = new Map();
  const SESSION_META_CACHE_TTL_MS = 60 * 1000;
  const HIDDEN_SESSION_TITLES = new Set(['smartfetch-secondary']);
  const nonEmptySystemID = (value) => typeof value === 'string' && value.length > 0;

  // Sessions where the client has enabled Permission Auto-Accept. Mirrored
  // from the client-side permissionStore via POST /api/notifications/auto-accept
  // so the server can suppress permission notifications BEFORE dispatch (the
  // 500ms debounce race otherwise leaks notifications for auto-accepted
  // permissions when the replied round-trip is slower than the debounce).
  const autoAcceptingSessions = new Set();
  const setAutoAcceptSession = (sessionId, enabled) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (enabled) {
      autoAcceptingSessions.add(sessionId);
    } else {
      autoAcceptingSessions.delete(sessionId);
    }
  };

  const buildSessionDeepLinkUrl = (sessionId) => {
    if (!sessionId || typeof sessionId !== 'string') {
      return '/';
    }
    return `/?session=${encodeURIComponent(sessionId)}`;
  };

  const getSessionMetaCacheKey = (sessionId, directory) => `${directory || ''}\0${sessionId}`;

  const normalizeParentID = (value) => (
    typeof value === 'string' && value.length > 0 ? value : null
  );

  const normalizeSmallModelPurpose = (value) => (
    typeof value === 'string' && value.length > 0 ? value : null
  );

  const getCachedSessionMeta = (sessionId, directory) => {
    const requestedKey = getSessionMetaCacheKey(sessionId, directory);
    const cacheKey = sessionMetaCache.has(requestedKey) ? requestedKey : getSessionMetaCacheKey(sessionId, undefined);
    const entry = sessionMetaCache.get(cacheKey);
    if (!entry) return undefined;
    if (Date.now() - entry.at > SESSION_META_CACHE_TTL_MS) {
      sessionMetaCache.delete(cacheKey);
      return undefined;
    }
    return entry;
  };

  const setCachedSessionMeta = (sessionId, directory, meta) => {
    const previous = getCachedSessionMeta(sessionId, directory);
    sessionMetaCache.set(getSessionMetaCacheKey(sessionId, directory), {
      parentID: meta.parentID !== undefined ? meta.parentID : (previous?.parentID ?? null),
      workerParentSessionID: meta.workerParentSessionID !== undefined
        ? meta.workerParentSessionID : (previous?.workerParentSessionID ?? null),
      smallModelPurpose: meta.smallModelPurpose !== undefined
        ? meta.smallModelPurpose
        : (previous?.smallModelPurpose ?? null),
      llmPurpose: meta.llmPurpose !== undefined
        ? meta.llmPurpose
        : (previous?.llmPurpose ?? null),
      assistantID: meta.assistantID !== undefined ? meta.assistantID : (previous?.assistantID ?? null),
      assignedFrom: meta.assignedFrom !== undefined ? meta.assignedFrom : (previous?.assignedFrom ?? null),
      scheduledTaskID: meta.scheduledTaskID !== undefined
        ? meta.scheduledTaskID
        : (previous?.scheduledTaskID ?? null),
      title: meta.title !== undefined ? meta.title : (previous?.title ?? null),
      identity: meta.identity !== undefined ? meta.identity : (previous?.identity ?? null),
      complete: meta.complete === true || previous?.complete === true,
      at: Date.now(),
    });
  };

  const metaFromYuri = (yuri, extras = {}) => {
    const assignedFrom = typeof yuri?.assigned?.from === 'string'
      ? yuri.assigned.from
      : null;
    return {
      workerParentSessionID: normalizeParentID(yuri?.worker?.parentSessionID),
      smallModelPurpose: normalizeSmallModelPurpose(yuri?.smallModel?.purpose),
      // Throwaway LLM gateway sessions (`metadata.yuri.llm.purpose`) share
      // the same sidebar-hidden contract as small-model system sessions.
      llmPurpose: normalizeSmallModelPurpose(yuri?.llm?.purpose),
      assistantID: nonEmptySystemID(yuri?.assistant?.assistantID)
        ? yuri.assistant.assistantID
        : null,
      assignedFrom,
      scheduledTaskID: nonEmptySystemID(yuri?.scheduledTask?.taskID)
        ? yuri.scheduledTask.taskID
        : null,
      ...extras,
    };
  };

  const maybeCacheSessionMetaFromPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'session.metadata.updated') {
      const data = payload.data ?? payload.properties;
      if (typeof data?.sessionID === 'string' && data.metadata && typeof data.metadata === 'object') {
        const meta = metaFromYuri(data.metadata.yuri);
        for (const key of sessionMetaCache.keys()) {
          if (key.endsWith(`\0${data.sessionID}`)) {
            setCachedSessionMeta(data.sessionID, key.slice(0, -data.sessionID.length - 1), meta);
          }
        }
        setCachedSessionMeta(data.sessionID, undefined, meta);
      }
      return;
    }
    if (payload.type !== 'session.created' && payload.type !== 'session.updated') return;
    const info = payload.properties?.info;
    if (!info || typeof info !== 'object') return;
    const sessionId = extractSessionIdFromPayload(payload);
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const directory = extractDirectoryFromPayload(payload);
    setCachedSessionMeta(sessionId, directory, {
      parentID: normalizeParentID(info.parentID),
      title: typeof info.title === 'string' ? info.title : null,
      complete: true,
      identity: authoritativeSessionIdentity(info, sessionId, directory),
      ...metaFromYuri(info.metadata?.yuri),
    });
  };

  const authoritativeSessionIdentity = (session, sessionID, directory) => {
    const actualDirectory = trimmedText(session?.directory) || trimmedText(session?.location?.directory);
    if (session?.id !== sessionID || !actualDirectory || directory && actualDirectory !== directory
      || session.parentID !== undefined && session.parentID !== null && !nonEmptySystemID(session.parentID)) return null;
    return { sessionID, directory: actualDirectory, parentID: normalizeParentID(session.parentID) };
  };
  const fetchSessionMeta = async (sessionId, directory, requireIdentity = false) => {
    if (!sessionId) return undefined;

    const cached = getCachedSessionMeta(sessionId, directory);
    if (cached?.complete || isHiddenFromNavSession(cached)) return cached;

    try {
      const base = buildOpenCodeUrl(`/session/${encodeURIComponent(sessionId)}`, '');
      const url = directory ? `${base}?directory=${encodeURIComponent(directory)}` : base;
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...getOpenCodeAuthHeaders(),
        },
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) {
        return cached;
      }
      const session = readNotificationSessionRecord(await response.json().catch(() => null));
      if (!session) {
        return cached;
      }

      const meta = {
        parentID: normalizeParentID(session.parentID),
        title: trimmedText(session.title) || null,
        complete: true,
        identity: authoritativeSessionIdentity(session, sessionId, directory),
        ...metaFromYuri(session.metadata?.yuri),
      };
      setCachedSessionMeta(sessionId, directory, meta);
      return getCachedSessionMeta(sessionId, directory) ?? meta;
    } catch {
      return cached;
    }
  };

  const fetchSessionParentId = async (sessionId, directory) => {
    const meta = await fetchSessionMeta(sessionId, directory);
    return meta?.parentID;
  };

  // Mirrors client-side autoRespondsPermission: a session auto-accepts if it
  // OR any ancestor is flagged. Walks the parent chain via fetchSessionParentId.
  const isSessionAutoAccepting = async (sessionId, directory) => {
    if (!sessionId || autoAcceptingSessions.size === 0) return false;
    let current = sessionId;
    const seen = new Set();
    while (current && !seen.has(current)) {
      if (autoAcceptingSessions.has(current)) return true;
      seen.add(current);
      const parent = await fetchSessionParentId(current, directory);
      if (!parent) return false;
      current = parent;
    }
    return false;
  };

  const isHiddenFromNavSession = (meta) => {
    if (!meta) return false;
    if (typeof meta.parentID === 'string' && meta.parentID.length > 0) return true;
    if (meta.workerParentSessionID) return true;
    if (typeof meta.smallModelPurpose === 'string' && meta.smallModelPurpose.length > 0) return true;
    if (typeof meta.llmPurpose === 'string' && meta.llmPurpose.length > 0) return true;
    if (typeof meta.assistantID === 'string' && meta.assistantID.length > 0 && meta.assignedFrom !== 'contact') {
      return true;
    }
    if (typeof meta.scheduledTaskID === 'string' && meta.scheduledTaskID.length > 0) return true;
    if (typeof meta.title === 'string' && HIDDEN_SESSION_TITLES.has(meta.title)) return true;
    return false;
  };

  // Only sessions that can appear as sidebar roots get ordinary push. Child /
  // subagent sessions, archived Assistant bindings, scheduled-task sessions,
  // small-model / LLM gateway system sessions, and SmartFetch secondaries are
  // excluded. Contact-assigned worker sessions stay visible and still notify.
  const shouldSkipSystemSessionNotification = async (sessionId, directory) => {
    const meta = await fetchSessionMeta(sessionId, directory);
    return isHiddenFromNavSession(meta);
  };

  // Live Activity refresh ticks carry no directory, so the cache lookup must
  // match the session under ANY cached directory key before falling back to the
  // directory-less OpenCode session endpoint.
  const lookupSessionMetaAnyDirectory = (sessionId) => {
    const direct = getCachedSessionMeta(sessionId, undefined);
    if (direct?.complete) return direct;
    const suffix = `\0${sessionId}`;
    const now = Date.now();
    for (const [key, entry] of sessionMetaCache) {
      if (!key.endsWith(suffix)) continue;
      if (entry.complete && now - entry.at <= SESSION_META_CACHE_TTL_MS) return entry;
    }
    return direct;
  };

  // Sidebar candidate for a Live Activity row. Incomplete metadata can confirm
  // system ownership but cannot establish that a session is a visible root.
  const resolveLiveActivitySessionCandidate = async (sessionId) => {
    const cached = lookupSessionMetaAnyDirectory(sessionId);
    const meta = cached?.complete ? cached : await fetchSessionMeta(sessionId, undefined);
    if (!meta) return null;
    const visible = !isHiddenFromNavSession(meta) && isVisibleSession({ title: meta.title });
    if (visible && !meta.complete) return null;
    return { title: meta.title ?? '', visible };
  };

  const extractSessionIdFromPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return null;
    const props = payload.properties && typeof payload.properties === 'object'
      ? payload.properties
      : (payload.data && typeof payload.data === 'object' ? payload.data : null);
    const info = props?.info;
    const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? payload.data
      : null;
    const sessionId =
      info?.sessionID ??
      info?.sessionId ??
      props?.sessionID ??
      props?.sessionId ??
      props?.form?.sessionID ??
      props?.form?.sessionId ??
      data?.sessionID ??
      data?.sessionId ??
      data?.form?.sessionID ??
      data?.form?.sessionId ??
      props?.session ??
      null;
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
  };

  const extractDirectoryFromPayload = (payload) => {
    if (!payload || typeof payload !== 'object') return undefined;
    const props = payload.properties && typeof payload.properties === 'object' ? payload.properties : {};
    const data = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : {};
    const info = props.info && typeof props.info === 'object' ? props.info : {};
    const dataInfo = data.info && typeof data.info === 'object' ? data.info : {};
    const candidates = [
      props.directory,
      info.directory,
      info.location?.directory,
      payload.location?.directory,
      data.directory,
      data.location?.directory,
      dataInfo.directory,
      dataInfo.location?.directory,
    ];
    for (const value of candidates) {
      const directory = trimmedText(value);
      if (directory) return directory;
    }
    return undefined;
  };

  const admitted = new Set();
  const pendingAdmissions = new Map();
  const pendingPublications = new Map();
  const admissionVersions = new Map();
  const captureAdmissionCurrent = (sessionID) => {
    if (!admissionVersions.has(sessionID)) {
      admissionVersions.set(sessionID, {});
      if (admissionVersions.size > 4096) admissionVersions.delete(admissionVersions.keys().next().value);
    }
    const token = admissionVersions.get(sessionID);
    return () => !admissionClosed && admissionVersions.get(sessionID) === token;
  };
  let admissionClosed = false;
  const publishAdmission = (admission) => {
    if (admissionClosed || !admission || admitted.has(admission.eventID)) return !admissionClosed && !!admission;
    if (admission.source.type !== 'session' && typeof deps.publishNotificationAdmission === 'function') {
      pendingPublications.set(admission.eventID, admission);
      if (pendingPublications.size > 256) pendingPublications.delete(pendingPublications.keys().next().value);
    }
    try {
      if (deps.publishNotificationAdmission?.(admission) !== true) return false;
      admitted.add(admission.eventID);
      pendingPublications.delete(admission.eventID);
      if (admitted.size > 256) admitted.delete(admitted.values().next().value);
      return true;
    } catch { return false; }
  };
  const admitSession = async (kind, payload, boundaryID, isCurrent = () => true, expectedToken) => {
    if (typeof deps.publishNotificationAdmission !== 'function') return true;
    if (admissionClosed || !nonEmptySystemID(boundaryID)) return false;
    const sessionID = extractSessionIdFromPayload(payload), directory = extractDirectoryFromPayload(payload);
    if (!sessionID) return false;
    if (!admissionVersions.has(sessionID)) {
      admissionVersions.set(sessionID, {});
      if (admissionVersions.size > 4096) admissionVersions.delete(admissionVersions.keys().next().value);
    }
    const token = expectedToken ?? admissionVersions.get(sessionID);
    const valid = () => !admissionClosed && isCurrent() && admissionVersions.get(sessionID) === token;
    if (!valid()) return false;
    const field = { completion: 'notifyOnCompletion', subtask: 'notifyOnSubtasks', error: 'notifyOnError', question: 'notifyOnQuestion', permission: 'notifyOnPermission', goal: 'notifyOnGoals' }[kind];
    const pendingKey = JSON.stringify([kind, sessionID, boundaryID]);
    const identityPayload = { properties: { sessionID, ...(directory ? { directory } : {}) } };
    pendingAdmissions.set(pendingKey, { kind, payload: identityPayload, boundaryID, isCurrent, token });
    if (pendingAdmissions.size > 256) pendingAdmissions.delete(pendingAdmissions.keys().next().value);
    let settings;
    try { settings = await readSettingsFromDisk(); } catch { return false; }
    if (!valid()) { pendingAdmissions.delete(pendingKey); return false; }
    if (settings[field] === false || kind === 'subtask' && settings.notifyOnSubtasks !== true) { pendingAdmissions.delete(pendingKey); return true; }
    const meta = await fetchSessionMeta(sessionID, directory, true);
    if (!valid()) { pendingAdmissions.delete(pendingKey); return false; }
    if (!meta?.identity) return false;
    if (isHiddenFromNavSession(kind === 'subtask' ? { ...meta, parentID: null } : meta)) { pendingAdmissions.delete(pendingKey); return true; }
    let confirmedSettings;
    try { confirmedSettings = await readSettingsFromDisk(); } catch { return false; }
    if (!valid()) return false;
    if (confirmedSettings[field] === false || kind === 'subtask' && confirmedSettings.notifyOnSubtasks !== true) { pendingAdmissions.delete(pendingKey); return true; }
    const admission = createNotificationAdmission(kind, { kind: 'session', id: sessionID }, { type: 'session', ...meta.identity, boundaryID });
    const newlyAdmitted = admission && !admitted.has(admission.eventID);
    if (admission && publishAdmission(admission)) {
      pendingAdmissions.delete(pendingKey);
      if (newlyAdmitted && confirmedSettings.nativeNotificationsEnabled === true && (kind === 'subtask' || kind === 'error')) {
        const tag = `${kind}-${sessionID}`;
        try {
          await sendApnsToAllUiSessions?.(toApnsGenericPayload({ tag, data: {
            sessionId: sessionID, sessionName: meta.title, type: kind === 'subtask' ? 'ready' : 'error',
          } }), { boundOnly: true });
        } catch { console.warn('[APNs] admitted push failed'); }
      }
      return true;
    }
    return false;
  };
  let admissionRetry;
  const retryNotificationAdmissions = () => {
    if (admissionRetry) return admissionRetry;
    admissionRetry = (async () => {
      for (const item of [...pendingAdmissions.values()]) {
        try { await admitSession(item.kind, item.payload, item.boundaryID, item.isCurrent, item.token); }
        catch { /* A failed entity must not block unrelated pending decisions. */ }
      }
      for (const admission of [...pendingPublications.values()]) {
        try {
          const settings = await readSettingsFromDisk();
          const field = admission.source.type === 'schedule' ? 'notifyOnScheduledTasks' : 'notifyOnAssistants';
          if (admissionClosed) return;
          if (settings[field] === false) pendingPublications.delete(admission.eventID);
          else publishAdmission(admission);
        } catch { /* Retain this decision for an explicit retry or reconnect. */ }
      }
    })().finally(() => { admissionRetry = undefined; });
    return admissionRetry;
  };

  const resolvePushSessionName = async (variables, sessionId, directory) => {
    const fromTemplate = trimmedText(variables?.session_name);
    if (fromTemplate) return fromTemplate;
    const meta = await fetchSessionMeta(sessionId, directory);
    return trimmedText(meta?.title);
  };

  // The native goal remains active until OpenCode's own reviewer settles it.
  const hasActiveSessionGoal = async (sessionId, directory) => {
    if (!sessionId) return false;
    try {
      const client = makeOpenCodeV2Client({ baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''), authHeaders: getOpenCodeAuthHeaders() });
      const goal = await getNativeSessionGoal(client, sessionId, directory, AbortSignal.timeout(2000));
      return Boolean(goal && typeof goal === 'object' && goal.status === 'active');
    } catch {
      return false;
    }
  };

  const deliverTrigger = async (payload, isCurrent = () => true) => {
    if (!payload || typeof payload !== 'object') {
      return;
    }

    maybeCacheSessionMetaFromPayload(payload);

    const sessionId = extractSessionIdFromPayload(payload);
    const notificationDirectory = extractDirectoryFromPayload(payload);
    if ((payload.type === 'session.updated' || payload.type === 'session.created') && sessionId) {
      const title = payload.properties?.info?.title;
      if (
        typeof title === 'string'
        && title.trim()
        && !(await shouldSkipSystemSessionNotification(sessionId, notificationDirectory))
      ) {
        try {
          await sendLiveActivityEnd?.({ sessionId, title: title.trim() });
        } catch (error) {
          console.warn('[Live Activity] title update failed:', error?.message ?? error);
        }
      }
    }
    // Ticket 07: shutdown interrupt is not a completion terminal — no ready push.
    if (payload.type === 'session.execution.interrupted') {
      const reason = payload.properties?.reason ?? payload.data?.reason;
      if (reason === 'shutdown') return;
    }
    // v2 completion is session.execution.succeeded. session.idle is a deprecated
    // fallback; the family completion gate collapses the pair.
    if ((
      payload.type === 'session.idle'
      || payload.type === 'session.execution.succeeded'
      || payload.type === 'session.error'
      || payload.type === 'session.execution.failed'
    ) && sessionId) {
      const body = payload.properties && typeof payload.properties === 'object'
        ? payload.properties
        : (payload.data && typeof payload.data === 'object' ? payload.data : {});
      const error = body?.error;
      const errorText = typeof error?.message === 'string'
        ? error.message
        : typeof error === 'string' ? error : '';
      const failed = payload.type === 'session.error' || payload.type === 'session.execution.failed';
      return deliverTrigger({
        ...payload,
        type: 'message.updated',
        properties: {
          ...(payload.properties && typeof payload.properties === 'object' ? payload.properties : body),
          info: {
            sessionID: sessionId,
            role: 'assistant',
            finish: failed ? 'error' : 'stop',
            ...(errorText ? { parts: [{ type: 'text', text: errorText }] } : {}),
          },
        },
      }, isCurrent);
    }

    if (payload.type === 'message.updated') {
      const info = payload.properties?.info;
      const isAssistantTerminal = Boolean(
        sessionId
        && info?.role === 'assistant'
        && (info?.finish === 'stop' || info?.finish === 'error'),
      );
      if (isAssistantTerminal && await shouldSkipSystemSessionNotification(sessionId, notificationDirectory)) {
        return;
      }
      if (isAssistantTerminal && info.finish === 'error') {
        try {
          await sendLiveActivityEnd?.({
            sessionId,
            status: info.finish === 'error' ? 'error' : 'complete',
          });
        } catch (error) {
          console.warn('[Live Activity] end failed:', error?.message ?? error);
        }
      }
      if (info?.role === 'assistant' && info?.finish === 'stop' && sessionId) {
        const settings = await readSettingsFromDisk();

        if (settings.notifyOnCompletion === false) {
          return;
        }

        // While a goal drives the session, per-turn "ready" notifications are
        // noise produced by the goal loop itself — the goal's own settle
        // notification comes from OpenCode's native Goal changed event instead.
        if (await hasActiveSessionGoal(sessionId, notificationDirectory)) {
          return;
        }

        let title = 'Task completed';
        let body = '';
        let sessionName = '';

        try {
          const templates = settings.notificationTemplates || {};
          const completionTemplate = templates.completion || { title: 'Task completed', message: '{session_name}' };

          const variables = await buildTemplateVariables(payload, sessionId);
          sessionName = await resolvePushSessionName(variables, sessionId, notificationDirectory);

          const messageId = info?.id;
          let lastMessage = extractLastMessageText(payload);
          if (!lastMessage) {
            lastMessage = await fetchLastAssistantMessageText(sessionId, messageId, undefined, notificationDirectory);
          }

          variables.last_message = await prepareNotificationLastMessage({
            message: lastMessage,
            settings,
          });

          const resolvedTitle = resolveNotificationTemplate(completionTemplate.title, variables);
          const resolvedBody = resolveNotificationTemplate(completionTemplate.message, variables);
          if (resolvedTitle) title = resolvedTitle;
          if (shouldApplyResolvedTemplateMessage(completionTemplate.message, resolvedBody, variables)) body = resolvedBody;
          if (!body) body = sessionName || resolvedBody || 'Session';
        } catch (error) {
          console.warn('[Notification] Template resolution failed, using defaults:', error?.message || error);
          if (!body) body = sessionName || 'Session';
        }

        if (!isCurrent()) return false;
        if (settings.nativeNotificationsEnabled && (settings.notificationMode === 'always' || !getIsWindowFocused?.())) {
          const notificationPayload = {
            title,
            body,
            tag: `ready-${sessionId}`,
            kind: 'ready',
            sessionId,
            directory: notificationDirectory,
            requireHidden: settings.notificationMode !== 'always',
          };
          const desktopNotificationDelivered = emitDesktopNotification(notificationPayload);
          broadcastUiNotification(notificationPayload, { desktopNotificationDelivered });
        }

        await fanoutPush(
          {
            title,
            body,
            tag: `ready-${sessionId}`,
            data: {
              url: buildSessionDeepLinkUrl(sessionId),
              sessionId,
              sessionName,
              type: 'ready',
            },
          },
          { requireNoSse: true },
        );
        return true;
      }

      return;
    }

    if ((
      payload.type === 'form.replied'
      || payload.type === 'form.cancelled'
      || payload.type === 'question.replied'
      || payload.type === 'question.rejected'
    ) && sessionId) {
      const existingTimer = pushQuestionDebounceTimers.get(sessionId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        pushQuestionDebounceTimers.delete(sessionId);
      }
      return;
    }

    if ((payload.type === 'question.asked' || payload.type === 'form.created') && sessionId) {
      const admissionCurrent = captureAdmissionCurrent(sessionId);
      if (await shouldSkipSystemSessionNotification(sessionId, notificationDirectory)) {
        return;
      }
      const existingTimer = pushQuestionDebounceTimers.get(sessionId);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      const timer = setTimeout(async () => {
        pushQuestionDebounceTimers.delete(sessionId);

        const settings = await readSettingsFromDisk();
        if (settings.notifyOnQuestion === false) {
          return;
        }

        const prompt = readNotificationEventFields(payload);
        await admitSession('question', payload, prompt.requestId || payload.id, () => isCurrent() && admissionCurrent());
        const header = prompt.header;
        const questionText = prompt.questionText;

        let title = 'Needs your answer';
        let body = '';
        let sessionName = '';

        try {
          const variables = await buildTemplateVariables(payload, sessionId);
          sessionName = await resolvePushSessionName(variables, sessionId, notificationDirectory);
          variables.last_message = questionText || header || '';

          const templates = settings.notificationTemplates || {};
          const questionTemplate = templates.question || { title: 'Needs your answer', message: '{session_name}' };

          const resolvedTitle = resolveNotificationTemplate(questionTemplate.title, variables);
          const resolvedBody = resolveNotificationTemplate(questionTemplate.message, variables);
          if (resolvedTitle) title = resolvedTitle;
          if (shouldApplyResolvedTemplateMessage(questionTemplate.message, resolvedBody, variables)) body = resolvedBody;
          if (!body) body = sessionName || resolvedBody || 'Session';
        } catch (error) {
          console.warn('[Notification] Question template resolution failed, using defaults:', error?.message || error);
          if (!body) body = sessionName || 'Session';
        }

        if (settings.nativeNotificationsEnabled && (settings.notificationMode === 'always' || !getIsWindowFocused?.())) {
          const notificationPayload = {
            kind: 'question',
            title,
            body,
            tag: `question-${sessionId}`,
            sessionId,
            directory: notificationDirectory,
            requireHidden: settings.notificationMode !== 'always',
          };
          const desktopNotificationDelivered = emitDesktopNotification(notificationPayload);
          broadcastUiNotification(notificationPayload, { desktopNotificationDelivered });
        }

        void fanoutPush(
          {
            title,
            body,
            tag: `question-${sessionId}`,
            data: {
              url: buildSessionDeepLinkUrl(sessionId),
              sessionId,
              sessionName,
              type: 'question',
            },
          },
          { requireNoSse: true },
        );
      }, PUSH_QUESTION_DEBOUNCE_MS);

      pushQuestionDebounceTimers.set(sessionId, timer);
      return;
    }

    if (payload.type === 'permission.replied' && sessionId) {
      const requestId = readNotificationEventFields(payload).requestId;
      const requestKey = requestId ? `${sessionId}:${requestId}` : null;
      const pendingNotification = pushPermissionDebounceTimers.get(sessionId);
      if (!pendingNotification) {
        return;
      }

      // Some runtimes may omit requestID on permission.replied.
      // When request ID is missing, clear session debounce to avoid
      // showing stale permission notifications for auto-approved prompts.
      if (!requestKey || !pendingNotification.requestKey || pendingNotification.requestKey === requestKey) {
        clearTimeout(pendingNotification.timer);
        pushPermissionDebounceTimers.delete(sessionId);
      }
      return;
    }

    if (payload.type === 'permission.asked' && sessionId) {
      const admissionCurrent = captureAdmissionCurrent(sessionId);
      if (await shouldSkipSystemSessionNotification(sessionId, notificationDirectory)) {
        return;
      }
      const permissionFields = readNotificationEventFields(payload);
      const requestId = permissionFields.requestId;
      const permission = permissionFields.permission;
      const requestKey = requestId ? `${sessionId}:${requestId}` : null;
      if (requestKey && notifiedPermissionRequests.has(requestKey)) {
        return;
      }

      // Client may be in Permission Auto-Accept for this session (or any
      // ancestor). Skip the whole notification path — the client responds
      // directly and the user has opted out of approval prompts.
      if (await (getIsSessionAutoAccepting?.(sessionId, notificationDirectory)
        ?? isSessionAutoAccepting(sessionId, notificationDirectory))) {
        if (requestKey) notifiedPermissionRequests.add(requestKey);
        return;
      }

      const existingTimer = pushPermissionDebounceTimers.get(sessionId);
      if (existingTimer) {
        clearTimeout(existingTimer.timer);
      }

      const timer = setTimeout(async () => {
        pushPermissionDebounceTimers.delete(sessionId);

        if (await (getIsSessionAutoAccepting?.(sessionId, notificationDirectory)
          ?? isSessionAutoAccepting(sessionId, notificationDirectory))) {
          if (requestKey) notifiedPermissionRequests.add(requestKey);
          return;
        }

        const settings = await readSettingsFromDisk();

        if (settings.notifyOnPermission === false) {
          return;
        }
        await admitSession('permission', payload, requestId || payload.id, () => isCurrent() && admissionCurrent());

        const sessionTitle = payload.properties?.sessionTitle ?? payload.data?.sessionTitle;
        const permissionText = typeof permission === 'string' && permission.length > 0 ? permission : '';
        const detail = permissionFields.message;
        const fallbackMessage = typeof sessionTitle === 'string' && sessionTitle.trim().length > 0
          ? sessionTitle.trim()
          : detail || permissionText || 'Agent is waiting for your approval';

        let title = 'Needs permission';
        let body = '';
        let sessionName = '';

        try {
          const variables = await buildTemplateVariables(payload, sessionId);
          sessionName = await resolvePushSessionName(variables, sessionId, notificationDirectory);
          variables.last_message = fallbackMessage;

          const templates = settings.notificationTemplates || {};
          const questionTemplate = templates.question || { title: 'Needs permission', message: '{session_name}' };

          const resolvedBody = resolveNotificationTemplate(questionTemplate.message, variables);
          if (shouldApplyResolvedTemplateMessage(questionTemplate.message, resolvedBody, variables)) body = resolvedBody;
          if (!body) body = sessionName || fallbackMessage || 'Session';
        } catch (error) {
          console.warn('[Notification] Permission template resolution failed, using defaults:', error?.message || error);
          if (!body) body = sessionName || fallbackMessage || 'Session';
        }

        if (settings.nativeNotificationsEnabled && (settings.notificationMode === 'always' || !getIsWindowFocused?.())) {
          const notificationPayload = {
            kind: 'permission',
            title,
            body,
            tag: requestKey ? `permission-${requestKey}` : `permission-${sessionId}`,
            sessionId,
            directory: notificationDirectory,
            requireHidden: settings.notificationMode !== 'always',
          };
          const desktopNotificationDelivered = emitDesktopNotification(notificationPayload);
          broadcastUiNotification(notificationPayload, { desktopNotificationDelivered });
        }

        if (requestKey) {
          notifiedPermissionRequests.add(requestKey);
        }

        void fanoutPush(
          {
            title,
            body,
            tag: `permission-${sessionId}`,
            data: {
              url: buildSessionDeepLinkUrl(sessionId),
              sessionId,
              sessionName,
              type: 'permission',
            },
          },
          { requireNoSse: true },
        );
      }, PUSH_PERMISSION_DEBOUNCE_MS);

      pushPermissionDebounceTimers.set(sessionId, { timer, requestKey });
    }
  };

  const legacyFamilyDelivered = new Map();
  const explicitSuccess = new Map();
  const familyCompletion = createFamilyCompletionGate({
    rootsOnly: false,
    deduplicate: false,
    loadActiveSessionIds: deps.loadActiveSessionIds ?? (async () => {
      const response = await fetch(buildOpenCodeUrl('/session/active', ''), {
        headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) throw new Error('Session activity unavailable');
      const body = await response.json();
      const membership = body?.data ?? body;
      if (!membership || typeof membership !== 'object' || Array.isArray(membership)
        || Object.values(membership).some((entry) => entry?.type !== 'running')) {
        throw new Error('Invalid session activity snapshot');
      }
      return Object.keys(membership);
    }),
    loadParent: async (id) => {
      const cached = lookupSessionMetaAnyDirectory(id);
      const meta = cached?.complete ? cached : await fetchSessionMeta(id);
      if (!meta?.complete) throw new Error('Session ancestry unavailable');
      return meta.parentID;
    },
    onReady: async (payload, isCurrent) => {
      const sessionId = extractSessionIdFromPayload(payload);
      const directory = extractDirectoryFromPayload(payload);
      const meta = await fetchSessionMeta(sessionId, directory);
      if (meta?.parentID) {
        const settings = await readSettingsFromDisk();
        const proof = explicitSuccess.get(sessionId);
        if (settings.notifyOnSubtasks === true && proof && isCurrent()) {
          if (await admitSession('subtask', proof, proof.id, isCurrent) === false) return false;
          explicitSuccess.delete(sessionId);
        }
        return true;
      }
      if (await shouldSkipSystemSessionNotification(sessionId, directory)) return;
      if (!isCurrent()) return false;
      if (!legacyFamilyDelivered.has(sessionId)) {
        const delivered = await deliverTrigger(payload, isCurrent);
        if (delivered === false) return false;
        if (!isCurrent()) return false;
        legacyFamilyDelivered.set(sessionId, 'pending-end');
      }
      if (legacyFamilyDelivered.get(sessionId) === 'pending-end') {
        try { await sendLiveActivityEnd?.({ sessionId, status: 'complete' }); }
        catch (error) { console.warn('[Live Activity] end failed:', error?.message ?? error); }
        if (!isCurrent()) return false;
        legacyFamilyDelivered.set(sessionId, 'complete');
      }
      const proof = explicitSuccess.get(sessionId);
      if (proof) {
        // Only explicit runner success can produce the native admission. Legacy idle is never its proof.
        try {
          const client = makeOpenCodeV2Client({ baseUrl: buildOpenCodeUrl('/', '').replace(/\/$/, ''), authHeaders: getOpenCodeAuthHeaders() });
          const goal = await getNativeSessionGoal(client, sessionId, directory, AbortSignal.timeout(2000));
          if (!isCurrent()) return false;
          if (!goal || goal.status !== 'active') {
            if (await admitSession('completion', proof, proof.id, isCurrent) === false) return false;
          }
          explicitSuccess.delete(sessionId);
        } catch { return false; }
      }
      if (!isCurrent()) return false;
      return true;
    },
  });

  const nativeFailures = new Map();
  const maybeSendPushForTrigger = async (payload) => {
    if (payload.type === 'server.connected') { await retryNotificationAdmissions(); return; }
    if (['session.execution.started', 'session.deleted', 'session.execution.interrupted', 'form.replied', 'form.cancelled', 'question.replied', 'question.rejected', 'permission.replied'].includes(payload.type)) {
      const sessionID = extractSessionIdFromPayload(payload);
      if (sessionID) {
        admissionVersions.set(sessionID, {});
        if (admissionVersions.size > 4096) admissionVersions.delete(admissionVersions.keys().next().value);
      }
      for (const [key, item] of pendingAdmissions) if (extractSessionIdFromPayload(item.payload) === sessionID) pendingAdmissions.delete(key);
    }
    maybeCacheSessionMetaFromPayload(payload);
    if (payload.type === 'rpc.opencode.goal.changed') {
      const parsed = Schema.decodeUnknownExit(Goal.Definition.events.changed.schema)(payload.properties ?? payload.data);
      if (parsed._tag === 'Failure' || parsed.value.goal?.status !== 'complete') return;
      const { sessionID, goal } = parsed.value;
      const admissionCurrent = captureAdmissionCurrent(sessionID);
      const directory = extractDirectoryFromPayload(payload);
      if (await shouldSkipSystemSessionNotification(sessionID, directory)) return;
      await sendGoalSettlePush({
        sessionId: sessionID, directory, status: 'complete', title: 'Goal complete',
        body: [goal.objective, goal.reason].filter(Boolean).join(' — ').slice(0, 240),
        boundaryID: goal.id,
        isCurrent: admissionCurrent,
      });
      return;
    }
    const event = completionEvent(payload);
    if (event) {
      if (event.kind === 'running' || event.kind === 'cancel') {
        explicitSuccess.delete(event.sessionId);
        if (event.kind === 'running') legacyFamilyDelivered.delete(event.sessionId);
        else legacyFamilyDelivered.set(event.sessionId, 'complete');
      }
      if (typeof deps.publishNotificationAdmission === 'function' && payload.type === 'session.execution.succeeded' && typeof payload.id === 'string') {
        explicitSuccess.set(event.sessionId, { type: payload.type, id: payload.id, properties: { sessionID: event.sessionId, directory: extractDirectoryFromPayload(payload) } });
        if (explicitSuccess.size > 256) explicitSuccess.delete(explicitSuccess.keys().next().value);
      }
      if (event.kind === 'running' || payload.type === 'session.deleted') nativeFailures.delete(event.sessionId);
      await familyCompletion.observe(event, payload);
      if (event.kind === 'complete') return;
      const failed = payload.type === 'session.execution.failed' || payload.type === 'session.error'
        || (payload.type === 'message.updated' && payload.properties?.info?.finish === 'error');
      if (failed && !nativeFailures.has(event.sessionId)) {
        const admissionCurrent = captureAdmissionCurrent(event.sessionId);
        const marker = {};
        nativeFailures.set(event.sessionId, marker);
        if (nativeFailures.size > 1024) nativeFailures.delete(nativeFailures.keys().next().value);
        try {
          const settings = await readSettingsFromDisk();
          const directory = extractDirectoryFromPayload(payload);
          if (settings.notifyOnError !== false) await admitSession('error', payload, payload.id ?? payload.data?.assistantMessageID ?? payload.properties?.info?.id,
            () => admissionCurrent() && nativeFailures.get(event.sessionId) === marker);
          if (settings.notifyOnCompletion !== false && !await shouldSkipSystemSessionNotification(event.sessionId, directory)) {
            const variables = await buildTemplateVariables(payload, event.sessionId);
            const body = await resolvePushSessionName(variables, event.sessionId, directory);
            if (nativeFailures.get(event.sessionId) === marker) await deps.sendNativeNotification?.({
              title: 'Task failed', body, tag: `error-${event.sessionId}`, kind: 'error',
              sessionId: event.sessionId, directory, requireHidden: true,
            });
          }
        } catch {
          if (nativeFailures.get(event.sessionId) === marker) nativeFailures.delete(event.sessionId);
          console.warn('[Native notifications] failure alert unavailable');
        }
      }
    }
    return deliverTrigger(payload);
  };

  // Goal settle push: same fanout as the trigger paths (web-push with the
  // full text; APNs with the generic per-type title and the session name as
  // body, so the relay never sees content).
  const sendGoalSettlePush = async ({ sessionId, directory, status, title, body, boundaryID, isCurrent = captureAdmissionCurrent(sessionId) }) => {
    const settings = await readSettingsFromDisk();
    if (settings.notifyOnGoals === false) return;
    if (status === 'complete') await admitSession('goal', { properties: { sessionID: sessionId, directory } }, boundaryID, isCurrent);
    if (settings.nativeNotificationsEnabled && (settings.notificationMode === 'always' || !getIsWindowFocused?.())) {
      const notification = { title, body, tag: `goal-${sessionId}`, kind: 'goal', sessionId, directory };
      const desktopNotificationDelivered = emitDesktopNotification(notification);
      broadcastUiNotification(notification, { desktopNotificationDelivered });
    }
    let sessionName = '';
    try {
      const base = buildOpenCodeUrl(`/session/${encodeURIComponent(sessionId)}`, '');
      const url = directory ? `${base}?directory=${encodeURIComponent(directory)}` : base;
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...getOpenCodeAuthHeaders() },
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        const session = readNotificationSessionRecord(await response.json().catch(() => null));
        sessionName = trimmedText(session?.title);
      }
    } catch {
      // Session name is presentation sugar for the mobile push — never block on it.
    }
    const type = status === 'complete' ? 'goal_complete' : 'goal_blocked';
    await fanoutPush(
      {
        title,
        body,
        tag: `goal-${sessionId}`,
        data: {
          url: buildSessionDeepLinkUrl(sessionId),
          sessionId,
          sessionName,
          type,
        },
      },
      { requireNoSse: true },
    );
  };

  // Scheduled task run notification: fired by the scheduled-tasks runtime when
  // a scheduled (non-manual) run settles. Desktop/UI SSE carry the task name
  // and, on failure, the error text; push channels follow the same generic
  // contract as other triggers (APNs title is the localized scenario, body is
  // the task name). Manual runs skip — the user just clicked "run now".
  const sendScheduledTaskRunNotification = async ({
    projectID,
    taskID,
    taskName,
    status,
    sessionId,
    reason,
    errorMessage,
    runID,
    resultOwner,
  } = {}) => {
    if (typeof projectID !== 'string' || !projectID) return;
    if (typeof taskID !== 'string' || !taskID) return;
    if (reason === 'manual') return;
    if (status !== 'success' && status !== 'error') return;
    const settings = await readSettingsFromDisk();
    if (settings.notifyOnScheduledTasks === false) return;
    if (reason === 'scheduled' && resultOwner === 'unowned') publishAdmission(createNotificationAdmission('schedule',
      { kind: 'schedule', id: taskID }, { type: 'schedule', projectID, taskID, runID, trigger: 'scheduled', resultOwner: 'unowned', status }));

    const name = typeof taskName === 'string' && taskName.trim() ? taskName.trim() : 'Schedule';
    const isError = status === 'error';
    const title = isError ? 'Scheduled task failed' : 'Scheduled task completed';
    const trimmedError = typeof errorMessage === 'string' && errorMessage.trim() ? errorMessage.trim() : '';
    const body = isError && trimmedError ? `${name}: ${trimmedError}` : name;
    const tag = `scheduled-${projectID}-${taskID}`;

    if (settings.nativeNotificationsEnabled) {
      const notificationPayload = {
        kind: isError ? 'task-error' : 'task-complete',
        title,
        body,
        tag,
        ...(sessionId ? { sessionId } : {}),
        requireHidden: false,
      };
      const desktopNotificationDelivered = emitDesktopNotification(notificationPayload);
      broadcastUiNotification(notificationPayload, { desktopNotificationDelivered });
    }

    await fanoutPush(
      {
        title,
        body,
        tag,
        data: {
          url: typeof sessionId === 'string' && sessionId
            ? buildSessionDeepLinkUrl(sessionId)
            : '/',
          ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
          sessionName: name,
          type: isError ? 'task_error' : 'task_complete',
        },
      },
      { requireNoSse: true, scheduleTarget: { taskID, projectID } },
    );
  };

  const contactNotificationTitle = (name) => {
    if (typeof name !== 'string' || !name.trim()) return 'Assistant';
    const stripped = name.replace(/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\uFE0F\u200D])+\s*/u, '').trim();
    return stripped || name.trim();
  };

  const sendContactTurnNotification = async ({ assistantID, name, body, status, turnID } = {}) => {
    if (typeof assistantID !== 'string' || !assistantID.trim()) return;
    const settings = await readSettingsFromDisk();
    if (settings.notifyOnAssistants === false) return;
    publishAdmission(createNotificationAdmission('assistant', { kind: 'assistant', id: assistantID },
      { type: 'assistant', assistantID, turnID, status, publication: 'published' }));

    const title = contactNotificationTitle(name);
    const rawBody = typeof body === 'string' ? body : '';
    let text = '';
    try {
      text = await prepareNotificationLastMessage({ message: rawBody, settings });
    } catch {
      text = '';
    }
    if (!text) text = status === 'error' ? 'Something went wrong' : 'New message';
    const tag = `contact-${assistantID.trim()}`;

    if (settings.nativeNotificationsEnabled) {
      const notificationPayload = {
        title,
        body: text,
        tag,
        kind: 'contact',
        assistantID: assistantID.trim(),
        requireHidden: false,
      };
      const desktopNotificationDelivered = emitDesktopNotification(notificationPayload);
      broadcastUiNotification(notificationPayload, { desktopNotificationDelivered });
    }

    const assistantPath = `/assistant/${encodeURIComponent(assistantID.trim())}`;
    await fanoutPush(
      {
        title,
        body: text,
        tag,
        data: {
          url: assistantPath,
          assistantID: assistantID.trim(),
          type: 'contact',
        },
      },
      { requireNoSse: true, preserveAlert: true },
    );
  };

  return {
    maybeSendPushForTrigger,
    dispose: () => {
      admissionClosed = true;
      legacyFamilyDelivered.clear(); explicitSuccess.clear();
      admitted.clear(); pendingAdmissions.clear();
      pendingPublications.clear();
      admissionVersions.clear();
      familyCompletion.dispose();
      nativeFailures.clear();
      for (const timer of pushQuestionDebounceTimers.values()) clearTimeout(timer);
      for (const entry of pushPermissionDebounceTimers.values()) clearTimeout(entry.timer);
      pushQuestionDebounceTimers.clear();
      pushPermissionDebounceTimers.clear();
    },
    setAutoAcceptSession,
    setGetIsWindowFocused,
    setGetIsSessionAutoAccepting,
    clearPendingPushBadge,
    sendGoalSettlePush,
    sendContactTurnNotification,
    retryNotificationAdmissions,
    sendScheduledTaskRunNotification,
    resolveLiveActivitySessionCandidate,
  };
};
