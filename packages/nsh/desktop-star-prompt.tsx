import { cleanup, computed, effect, openUrl, signal, Storage, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { Icon } from './Icon';
import { useHostRuntime } from './desktop-host-pool';
import { desktopButtonHoverStyle, desktopButtonStyle, desktopPalette } from './desktop-theme';
import { NativeToast, noticeSurfaceStyle } from './error-notice';
import { t } from './i18n';
import { eventSessionID, type ChatTarget } from './model';
import { native } from './runtime';
import { sameRuntimeScope } from './runtime-scope';

const STORAGE_KEY = 'yuri.github-star';
const REQUIRED_TURNS = 5;
const IDLE_MS = 15_000;
const REPOSITORY_URL = 'https://github.com/yee94/yuri';
type StarMode = 'cli' | 'browser';
type Progress = string[] | 'dismissed' | null;

function parseProgress(value: string | null): Progress {
  if (value === 'dismissed') return value;
  try {
    const ids: unknown = value ? JSON.parse(value) : [];
    return Array.isArray(ids)
      ? [...new Set(ids.filter((id): id is string => typeof id === 'string' && !!id))].slice(0, REQUIRED_TURNS)
      : [];
  } catch {
    return null;
  }
}

export function DesktopStarPrompt(props: {
  focused: () => boolean;
  available: () => boolean;
  composerBlocked: () => boolean;
  viewedChat: () => ChatTarget | null;
}) {
  const progress = signal<Progress>(null);
  const shown = signal<StarMode | null>(null);
  const pending = signal(false);
  const feedback = signal<'thanks' | 'failed' | null>(null);
  const blocking = signal(false);
  const runtime = computed(useHostRuntime);
  const localScope = computed(() => {
    const rt = runtime();
    const connection = rt?.connection();
    if (!connection || connection.transport === 'relay' || connection.transport === 'ssh' || connection.sshHostId) return null;
    try {
      const host = new URL(connection.url).hostname;
      if (host !== 'localhost' && host !== '[::1]' && !/^127(?:\.\d{1,3}){3}$/.test(host)) return null;
    } catch {
      return null;
    }
    return rt?.ready() && rt.online() ? rt.runtimeScope() : null;
  });
  let disposed = false;
  cleanup(() => { disposed = true; });
  let writes = Promise.resolve();

  void Storage.getItem(STORAGE_KEY).then(value => {
    if (!disposed) progress.set(parseProgress(value ?? null));
  }).catch(() => {});

  const save = (next: string[] | 'dismissed') => {
    progress.set(next);
    writes = writes.then(() => Storage.setItem(STORAGE_KEY, next === 'dismissed' ? next : JSON.stringify(next)))
      .catch(() => { if (!disposed && progress() === next && next !== 'dismissed') progress.set(null); });
  };

  const collecting = computed(() => {
    const value = progress();
    return Array.isArray(value) && value.length < REQUIRED_TURNS;
  });
  const eligible = computed(() => {
    const value = progress();
    return Array.isArray(value) && value.length === REQUIRED_TURNS;
  });

  effect(() => {
    const rt = runtime();
    const scope = localScope();
    if (!collecting() || !rt || !scope) return;
    return rt.subscribeEvents(event => {
      if (event.type !== 'session.execution.succeeded' || !event.id || !props.focused()) return;
      const chat = props.viewedChat();
      if (!chat || chat.kind !== 'session' || chat.remote || eventSessionID(event) !== chat.id) return;
      const session = rt.sessions().find(row => row.id === chat.id);
      if (!session || !isVisibleGlobalSession(session) || normalizePath(event.directory || session.directory) !== normalizePath(chat.directory)) return;
      const ids = progress();
      const receipt = JSON.stringify([scope.hostID, event.id]);
      if (Array.isArray(ids) && ids.length < REQUIRED_TURNS && !ids.includes(receipt)) save([...ids, receipt]);
    });
  });

  effect(() => {
    const rt = runtime();
    const scope = localScope();
    if (!eligible() || !rt || !scope) return;
    const key = JSON.stringify([rt.epoch(), scope.hostID]);
    const update = () => blocking.set(Object.values(rt.attention.snapshot(key).blockingByDirectory).some(directory =>
      [directory.questions, directory.permissions].some(domain => Object.values(domain.bySession).some(ids => ids.length > 0)),
    ));
    update();
    return rt.attention.observe(key, update);
  });

  const canShow = computed(() => {
    if (!eligible() || !localScope() || !props.focused() || !props.available() || blocking()) return false;
    const chat = props.viewedChat();
    const work = runtime()?.sessionWork();
    return !chat || !work || (!work.executing.has(chat.id) && !work.running.has(chat.id));
  });

  let statusCheck: { scope: NonNullable<ReturnType<typeof localScope>>; result: Promise<'starred' | StarMode> } | undefined;
  effect(() => {
    const scope = localScope();
    if (!scope || !canShow()) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitForIdle = async () => {
      const idle = await native<number | null>('desktop.githubStar', { action: 'idle', expectedHost: scope });
      if (!current || idle === null || !Number.isFinite(idle)) return;
      if (idle < IDLE_MS || props.composerBlocked()) {
        timer = setTimeout(() => { void waitForIdle().catch(() => {}); }, idle < IDLE_MS ? Math.max(50, IDLE_MS - idle) : IDLE_MS);
        return;
      }
      if (!statusCheck || !sameRuntimeScope(statusCheck.scope, scope)) {
        statusCheck = { scope, result: native('desktop.githubStar', { action: 'check', expectedHost: scope }) };
      }
      const mode = await statusCheck.result;
      if (!current) return;
      if (mode === 'starred') { save('dismissed'); return; }
      if (mode !== 'cli' && mode !== 'browser') return;
      const latestIdle = await native<number | null>('desktop.githubStar', { action: 'idle', expectedHost: scope });
      if (!current || latestIdle === null || !Number.isFinite(latestIdle)) return;
      if (latestIdle >= IDLE_MS && !props.composerBlocked()) shown.set(mode);
      else timer = setTimeout(() => { void waitForIdle().catch(() => {}); }, latestIdle < IDLE_MS ? Math.max(50, IDLE_MS - latestIdle) : IDLE_MS);
    };
    untracked(() => { void waitForIdle().catch(() => {}); });
    return () => { current = false; clearTimeout(timer); shown.set(null); };
  });

  const dismiss = () => { if (!pending() && canShow() && shown()) save('dismissed'); };
  const star = async () => {
    const scope = localScope(), mode = shown(), rt = runtime();
    if (!scope || !mode || !rt || !canShow() || pending()) return;
    const current = () => !disposed && runtime() === rt && sameRuntimeScope(scope, rt.runtimeScope());
    pending.set(true);
    feedback.set(null);
    try {
      const starred = mode === 'cli' && await native('desktop.githubStar', { action: 'star', expectedHost: scope }) === 'starred';
      if (!current()) return;
      if (!starred) {
        if (!props.focused()) return;
        if (!(await openUrl(REPOSITORY_URL)).opened) throw new Error('github_open_failed');
      }
      if (current()) {
        save('dismissed');
        if (starred) feedback.set('thanks');
      }
    } catch {
      if (current()) feedback.set('failed');
    } finally {
      if (!disposed) pending.set(false);
    }
  };

  const palette = () => desktopPalette();
  return <>
    <If when={canShow() && shown() !== null}>
      <View testID="desktop-github-star" style={{ ...noticeSurfaceStyle(14), position: 'absolute', right: 24, bottom: 18, width: 320, maxWidth: '90%', padding: 12, gap: 12, zIndex: 50 }}>
        <View class="flex-row items-start gap-3">
          <View accessibilityElementsHidden class="size-9 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: palette().muted }}>
            <Icon name="star" size={20} color={palette().primary} />
          </View>
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-sm font-semibold" style={{ color: palette().foreground }}>{t('desktop.star.title')}</Text>
            <Text class="text-sm" style={{ color: palette().mutedForeground }}>{t(shown() === 'cli' ? 'desktop.star.cliDescription' : 'desktop.star.browserDescription')}</Text>
          </View>
        </View>
        <View class="flex-row flex-wrap justify-end gap-2">
          <Button testID="desktop-github-star-dismiss" disabled={pending()} style={desktopButtonStyle('ghost')} hoverStyle={desktopButtonHoverStyle('ghost')} onPress={dismiss}>
            <Text class="text-sm font-medium" style={{ color: palette().foreground }}>{t('desktop.star.dismiss')}</Text>
          </Button>
          <Button testID="desktop-github-star-action" disabled={pending()} style={desktopButtonStyle()} hoverStyle={desktopButtonHoverStyle()} onPress={() => { void star(); }}>
            <Text class="text-sm font-medium" style={{ color: palette().foreground }}>{t(shown() === 'cli' ? 'desktop.star.starAction' : 'desktop.star.browserAction')}</Text>
          </Button>
        </View>
      </View>
    </If>
    <NativeToast testID="desktop-github-star-feedback" active={props.focused() && !!localScope()} message={feedback() === 'thanks'
      ? { kind: 'success', icon: 'star-fill', title: t('desktop.star.thanks') }
      : feedback() === 'failed' ? { kind: 'error', title: t('desktop.star.failed') } : null} />
  </>;
}
