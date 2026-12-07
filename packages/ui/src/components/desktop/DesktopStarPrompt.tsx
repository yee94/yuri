import { useEffect, useRef, useState } from 'react';
import { useDocumentVisibility, useEvent, useEventListener, useIdle, useWindowsFocus } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { getDesktopGitHubStarBridge } from '@/lib/desktop';
import { useI18n } from '@/lib/i18n';
import { sessionEvents } from '@/lib/sessionEvents';
import { useUIStore } from '@/stores/useUIStore';
import { useGlobalSessionStatusStore } from '@/sync/global-session-status';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionIdsWithPendingRequests } from '@/sync/sync-context';

const STORAGE_KEY = 'yuri.github-star';
const TOAST_ID = 'desktop-github-star';
const REQUIRED_TURNS = 5;
const IDLE_MS = 15_000;
const ACTIVITY: (keyof WindowEventMap)[] = ['pointerdown', 'keydown', 'wheel', 'focusin', 'focusout', 'focus'];

type StarBridge = NonNullable<ReturnType<typeof getDesktopGitHubStarBridge>>;
type StarMode = 'cli' | 'browser';

function readProgress(): string[] | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'dismissed') return null;
    const receipts: unknown = stored ? JSON.parse(stored) : [];
    return Array.isArray(receipts)
      ? [...new Set(receipts.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, REQUIRED_TURNS)
      : [];
  } catch {
    return null;
  }
}

function canPresentPrompt(): boolean {
  if (!getDesktopGitHubStarBridge() || !document.hasFocus() || document.hidden) return false;
  if (document.querySelector('[data-slot="dialog-content"], [aria-modal="true"]')) return false;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return !active.value.trim();
  return !active?.closest('[contenteditable="true"]')?.textContent?.trim();
}

function StarCard({ bridge, mode, dismiss }: { bridge: StarBridge; mode: StarMode; dismiss: () => void }) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);

  const star = async () => {
    if (submitting.current || !getDesktopGitHubStarBridge()) return;
    submitting.current = true;
    setPending(true);
    try {
      const result = await bridge.star(mode === 'cli');
      dismiss();
      if (result === 'starred' && getDesktopGitHubStarBridge()) {
        toast.message(t('desktop.star.thanks'), { icon: <Icon name="star-fill" className="size-5" /> });
      }
    } catch {
      if (getDesktopGitHubStarBridge()) toast.message(t('desktop.star.failed'));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-muted)] text-[var(--primary-base)]">
          <Icon name="star" className="size-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="typography-ui-label font-semibold">{t('desktop.star.title')}</p>
          <p className="typography-meta mt-1 whitespace-normal wrap-anywhere font-normal text-muted-foreground">{t(mode === 'cli' ? 'desktop.star.cliDescription' : 'desktop.star.browserDescription')}</p>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={dismiss}>{t('desktop.star.dismiss')}</Button>
        <Button type="button" size="sm" disabled={pending} aria-busy={pending} onClick={() => void star()}>
          {t(mode === 'cli' ? 'desktop.star.starAction' : 'desktop.star.browserAction')}
        </Button>
      </div>
    </div>
  );
}

function EligibleStarPrompt({ bridge, dismiss }: { bridge: StarBridge; dismiss: () => void }) {
  const [mode, setMode] = useState<StarMode | 'done' | null>(null);
  const [readyToShow, setReadyToShow] = useState(false);
  const check = useRef<ReturnType<StarBridge['check']> | null>(null);
  const focused = useWindowsFocus();
  const visibility = useDocumentVisibility();
  const idle = useIdle(IDLE_MS, false, ACTIVITY);
  const pendingRequests = useSessionIdsWithPendingRequests().size > 0;
  const settingsOpen = useUIStore((state) => state.isSettingsDialogOpen);
  const sessionId = useSessionUIStore((state) => state.currentSessionId);
  const busy = useGlobalSessionStatusStore((state) => sessionId !== null && state.statusById.has(sessionId));
  const available = focused && visibility === 'visible' && !pendingRequests && !settingsOpen && !busy;

  useEffect(() => {
    if (!available || !idle || !canPresentPrompt()) return;
    if (mode === 'cli' || mode === 'browser') {
      setReadyToShow(true);
      return;
    }
    if (mode === 'done') return;
    let current = true;
    check.current ??= bridge.check();
    void check.current.then((result) => {
      if (!current) return;
      if (result === 'starred') dismiss();
      else setMode(result);
    }, () => { if (current) setMode('done'); });
    return () => { current = false; };
  }, [available, idle, mode, bridge, dismiss]);

  useEffect(() => {
    if (!available || !readyToShow || (mode !== 'cli' && mode !== 'browser') || !canPresentPrompt()) return;
    toast.custom(() => <StarCard bridge={bridge} mode={mode} dismiss={dismiss} />, {
      id: TOAST_ID, duration: Infinity, dismissible: false,
    });
    return () => { toast.dismiss(TOAST_ID); };
  }, [available, readyToShow, mode, bridge, dismiss]);

  return null;
}

function StarPromptProgress({ bridge }: { bridge: StarBridge }) {
  const [turns, setTurns] = useState(() => readProgress()?.length ?? null);
  const collecting = turns !== null && turns < REQUIRED_TURNS;

  useEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY || event.key === null) setTurns(readProgress()?.length ?? null);
  });

  useEffect(() => {
    if (!collecting) return;
    return sessionEvents.onViewedTurnSuccess((receiptId) => {
      if (!document.hasFocus() || document.hidden || !getDesktopGitHubStarBridge()) return;
      const receipts = readProgress();
      if (!receipts || receipts.length >= REQUIRED_TURNS || receipts.includes(receiptId)) return;
      receipts.push(receiptId);
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(receipts));
        setTurns(receipts.length);
      } catch {
        setTurns(null);
      }
    });
  }, [collecting]);

  const dismiss = useEvent(() => {
    try { window.localStorage.setItem(STORAGE_KEY, 'dismissed'); } catch { /* Hide for this window. */ }
    setTurns(null);
  });

  return turns === REQUIRED_TURNS ? <EligibleStarPrompt bridge={bridge} dismiss={dismiss} /> : null;
}

export function DesktopStarPrompt() {
  const bridge = getDesktopGitHubStarBridge();
  return bridge ? <StarPromptProgress bridge={bridge} /> : null;
}
