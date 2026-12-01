import { partitionAssistantContacts } from '@/components/assistants/sortAssistantContacts';
import { AssistantContactMenu } from '@/components/assistants/AssistantContactMenu';
import { AssistantPinnedContacts } from '@/components/assistants/AssistantPinnedContacts';
import * as React from 'react';
import { AssistantUnreadBadge } from '@/components/assistants/AssistantUnreadBadge';
import { AssistantMarkAllReadButton } from '@/components/assistants/AssistantMarkAllReadButton';
import { useEvent } from '@reactuses/core';

import assistantGuideHero from '@/assets/assistant-guide/assistant-guide-hero-wide.jpg';
import androidDirectShareImage from '@/assets/assistant-share-welcome/android-direct-share.jpg';
import iosShareSheetImage from '@/assets/assistant-share-welcome/ios-share-sheet.jpg';
import selectAssistantImage from '@/assets/assistant-share-welcome/select-assistant.jpg';
import { AssistantWorkingAvatar } from '@/components/assistants/AssistantWorkingAvatar';
import { useAssistantWorking } from '@/components/assistants/assistantWorking';
import { AssistantDeleteConfirmDialog } from '@/components/assistants/AssistantDeleteConfirmDialog';
import { getAssistantPresentation } from '@/components/assistants/assistantPresentation';
import { ASSISTANT_MESSAGE_PREVIEW_CLASS, getAssistantMessagePreview } from '@/components/assistants/assistantMessagePreview';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { MobileSwipeActionRail } from '@/components/ui/MobileSwipeActionRail';
import { useMobileSwipeActions } from '@/components/ui/useMobileSwipeActions';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  useAssistantCapabilityQuery,
  useAssistantSnapshotQuery,
  type AssistantDTO,
} from '@/queries/assistantQueries';
import { openAssistantSettings, useAssistantUIStore } from '@/stores/useAssistantUIStore';
import { useMobileAppActions } from '@/apps/mobileAppContext';

import { MobileFloatingSurface, MobileLabeledSurfaceGroup, MobileTabPageScaffold } from '../MobileSurface';
import { MobileTabAddMenu } from '../MobileTabAddMenu';

export type MobileAssistantTabProps = {
  onEnable: () => void;
  onOpenAssistant: (assistantID: string) => void;
  className?: string;
};

const assistantGuideShareSteps = [
  {
    image: iosShareSheetImage,
    titleKey: 'assistants.guide.share.ios.title',
    descriptionKey: 'assistants.guide.share.ios.description',
  },
  {
    image: androidDirectShareImage,
    titleKey: 'assistants.guide.share.android.title',
    descriptionKey: 'assistants.guide.share.android.description',
  },
  {
    image: selectAssistantImage,
    titleKey: 'assistants.guide.share.pick.title',
    descriptionKey: 'assistants.guide.share.pick.description',
  },
] as const;

function MobileAssistantSkeleton() {
  const { t } = useI18n();

  return (
    <div
      className="flex h-full min-h-0 flex-col gap-3 p-5"
      aria-busy="true"
      aria-label={t('common.loading')}
    >
      <div className="h-10 w-10 animate-pulse rounded-xl bg-[var(--surface-muted)] motion-reduce:animate-none" />
      <div className="mt-2 h-4 w-2/3 animate-pulse rounded-md bg-[var(--surface-muted)] motion-reduce:animate-none" />
      <div className="h-3.5 w-full animate-pulse rounded-md bg-[var(--surface-muted)] motion-reduce:animate-none" />
      <div className="h-3.5 w-4/5 animate-pulse rounded-md bg-[var(--surface-muted)] motion-reduce:animate-none" />
    </div>
  );
}

function MobileAssistantDisabledGuide({ onEnable }: { onEnable: () => void }) {
  const { t } = useI18n();

  return (
    <article className="yuri-mobile-assistant-guide">
      <div className="yuri-mobile-assistant-guide-hero" aria-hidden="true">
        <img src={assistantGuideHero} alt="" />
      </div>

      <div className="yuri-mobile-assistant-guide-body">
        <h2 className="yuri-mobile-assistant-guide-title">
          {t('assistants.guide.disabledTitle')}
        </h2>
        <p className="yuri-mobile-assistant-guide-description">
          {t('assistants.guide.disabledDescription')}
        </p>
        <Button type="button" size="lg" onClick={onEnable}>
          {t('assistants.guide.enableAction')}
        </Button>
      </div>

      <section className="yuri-mobile-assistant-guide-share">
        <h3 className="yuri-mobile-assistant-guide-share-title">
          {t('assistants.guide.shareTitle')}
        </h3>
        <div
          className="yuri-mobile-assistant-guide-steps"
          aria-label={t('assistants.guide.shareAria')}
        >
          {assistantGuideShareSteps.map((step) => (
            <article key={step.titleKey} className="yuri-mobile-assistant-guide-step">
              <div className="yuri-mobile-assistant-guide-step-image">
                <img src={step.image} alt="" />
              </div>
              <div className="yuri-mobile-assistant-guide-step-copy">
                <h4>{t(step.titleKey)}</h4>
                <p>{t(step.descriptionKey)}</p>
              </div>
            </article>
          ))}
        </div>
      </section>
    </article>
  );
}

type MobileAssistantCardProps = {
  assistant: AssistantDTO;
  avatarSeed?: string;
  unreadCount: number;
  assistantID: string;
  displayName: string;
  summary: string;
  editLabel: string;
  deleteLabel: string;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
  assignedSessionIDs?: string[];
  serverWorking?: boolean;
};

function MobileAssistantCard({
  assistant,
  avatarSeed,
  unreadCount,
  assistantID,
  displayName,
  summary,
  editLabel,
  deleteLabel,
  onOpen,
  onEdit,
  onDelete,
  // serverWorking is snapshot-authoritative; local store is temporary only.
  serverWorking = false,
}: MobileAssistantCardProps) {
  const working = useAssistantWorking(assistantID, serverWorking);
  const swipe = useMobileSwipeActions(`assistant:${assistantID}`, onOpen);
  const hoverTarget = React.useRef<HTMLButtonElement>(null);

  return (
      <MobileFloatingSurface className="yuri-mobile-assistant-card-shell relative isolate overflow-clip">
        <MobileSwipeActionRail swipe={swipe} actions={[
          { label: editLabel, icon: 'edit', onClick: onEdit },
          { label: deleteLabel, icon: 'delete-bin', destructive: true, onClick: onDelete },
        ]} />
          <AssistantContactMenu assistant={assistant} onEdit={onEdit} onDelete={onDelete} trigger={(
            <button
              ref={hoverTarget}
              type="button"
              role="option"
              aria-selected="false"
              data-mobile-press-feedback="soft"
              className={cn('yuri-mobile-assistant-card relative z-10 motion-reduce:transition-none',
                swipe.dragging ? 'transition-none' : 'transition-transform duration-150 ease-out')}
              onClick={swipe.handleSelect}
              onPointerDown={swipe.handlePointerDown}
              onPointerMove={swipe.handlePointerMove}
              onPointerUp={swipe.finishGesture}
              onPointerCancel={swipe.handlePointerCancel}
              style={{ touchAction: 'pan-y', transform: `translate3d(${swipe.offset}px, 0, 0)`, willChange: swipe.offset === 0 ? undefined : 'transform' }}
            >
          <span className="yuri-mobile-assistant-avatar">
            <AssistantWorkingAvatar
              name={assistantID}
              avatarSeed={avatarSeed}
              size={44}
              label={displayName}
              working={working}
              hoverTarget={hoverTarget}
            />
          </span>
          <span className="yuri-mobile-assistant-card-content min-w-0 flex-1">
            <span className="yuri-mobile-entity-title yuri-mobile-assistant-name block min-w-0 truncate font-semibold text-foreground">
              {displayName}
            </span>
            <span className={cn('yuri-mobile-assistant-summary', ASSISTANT_MESSAGE_PREVIEW_CLASS)}>
              {summary}
            </span>
          </span>
          <AssistantUnreadBadge count={unreadCount} />
        </button>
          )} />
      </MobileFloatingSurface>
  );
}

export function MobileAssistantTab({ onEnable, onOpenAssistant, className }: MobileAssistantTabProps) {
  const { t } = useI18n();
  const mobileActions = useMobileAppActions();
  const capability = useAssistantCapabilityQuery();
  const snapshot = useAssistantSnapshotQuery();
  const contacts = React.useMemo(() => partitionAssistantContacts(snapshot.data?.assistants ?? []), [snapshot.data?.assistants]);
  const requestCreate = useAssistantUIStore((state) => state.requestCreate);
  const [deleteTarget, setDeleteTarget] = React.useState<AssistantDTO | null>(null);
  const handleEnable = useEvent(() => onEnable());
  const handleCreate = useEvent(() => {
    requestCreate();
    mobileActions?.openSettings('assistants');
  });
  const handleOpenAssistant = useEvent((assistantID: string) => onOpenAssistant(assistantID));
  const handleEdit = useEvent((assistantID: string) => {
    openAssistantSettings(
      assistantID,
      mobileActions ? { openMobileSettings: mobileActions.openSettings } : undefined,
    );
  });
  const handleRequestDelete = useEvent((assistant: AssistantDTO) => {
    setDeleteTarget(assistant);
  });
  const handleDeleteDialogOpenChange = useEvent((open: boolean) => {
    if (!open) setDeleteTarget(null);
  });
  const pageTitle = t('assistants.title');
  const editLabel = t('assistants.menu.edit');
  const deleteLabel = t('assistants.settings.delete');
  const pageClassName = cn('yuri-assistant-mobile-catalog-page', className);

  if (capability.isPending || (capability.data?.supported && capability.data.enabled && snapshot.isPending)) {
    return (
      <MobileTabPageScaffold title={pageTitle} className={pageClassName} surface={false}>
        <MobileFloatingSurface className="yuri-mobile-assistant-loading">
          <MobileAssistantSkeleton />
        </MobileFloatingSurface>
      </MobileTabPageScaffold>
    );
  }

  if (capability.data?.supported && capability.data.enabled && snapshot.data?.enabled && snapshot.data.assistants.length > 0) {
    return (
      <MobileTabPageScaffold
        title={pageTitle}
        className={pageClassName}
        surface={false}
        scrollsWithPage
        trailing={(
          <>
            <AssistantMarkAllReadButton snapshot={snapshot.data} compact mobile />
            <MobileTabAddMenu label={t('assistants.settings.create')}>
              <DropdownMenuItem className="min-h-11" onSelect={handleCreate}>
                <Icon name="add" className="size-4" />
                {t('assistants.settings.create')}
              </DropdownMenuItem>
            </MobileTabAddMenu>
          </>
        )}
      >
        <div
          className="yuri-mobile-assistant-catalog"
          role="listbox"
          aria-label={t('assistants.listAria')}
        >
          <AssistantPinnedContacts contacts={contacts.pinned} onSelect={handleOpenAssistant} onEdit={handleEdit} onDelete={handleRequestDelete} />
          {contacts.unpinned.map((assistant) => {
            const presentation = getAssistantPresentation(assistant.name);
            const displayName = presentation.displayName || assistant.name;
            const summary = getAssistantMessagePreview(assistant.latestMessagePreview, t);

            return (
              <MobileAssistantCard
                key={assistant.id}
                assistant={assistant}
                assistantID={assistant.id}
                avatarSeed={assistant.avatarSeed}
                unreadCount={assistant.unreadCount ?? 0}
                displayName={displayName}
                summary={summary}
                editLabel={editLabel}
                deleteLabel={deleteLabel}
                assignedSessionIDs={assistant.assignedSessionIDs}
                serverWorking={assistant.working}
                onOpen={() => handleOpenAssistant(assistant.id)}
                onEdit={() => handleEdit(assistant.id)}
                onDelete={() => handleRequestDelete(assistant)}
              />
            );
          })}
        </div>
        <AssistantDeleteConfirmDialog
          assistant={deleteTarget}
          open={deleteTarget !== null}
          onOpenChange={handleDeleteDialogOpenChange}
        />
      </MobileTabPageScaffold>
    );
  }

  if (
    capability.data?.supported
    && capability.data.enabled
    && snapshot.data?.enabled
    && snapshot.data.assistants.length === 0
  ) {
    return (
      <MobileTabPageScaffold
        title={pageTitle}
        className={pageClassName}
        surface={false}
        surfaceClassName="yuri-mobile-assistant-state"
      >
        <MobileFloatingSurface className="yuri-mobile-assistant-onboarding">
          <span className="yuri-mobile-assistant-onboarding-icon">
            <Icon name="ai-agent" className="size-5" />
          </span>
          <h2>{t('assistants.onboarding.title')}</h2>
          <p>{t('assistants.onboarding.description')}</p>
          <Button type="button" size="lg" className="mt-6 w-full" onClick={handleCreate}>
            <Icon name="add" className="size-[18px]" />
            {t('assistants.onboarding.action')}
          </Button>
        </MobileFloatingSurface>
      </MobileTabPageScaffold>
    );
  }

  const unsupported = capability.isSuccess && capability.data.supported === false;
  const unavailable = capability.isError
    || (capability.data?.supported === true && capability.data.enabled && snapshot.isError);
  const instanceDisabled = capability.data?.supported === true
    && (capability.data.enabled === false || snapshot.data?.enabled === false);
  const title = unavailable
    ? t('assistants.state.unavailable')
    : unsupported
      ? t('assistants.state.unsupportedTitle')
      : t('assistants.state.instanceDisabled');

  if (instanceDisabled && !unavailable) {
    return (
      <MobileTabPageScaffold
        title={pageTitle}
        className={pageClassName}
        surface={false}
        surfaceClassName="yuri-mobile-assistant-guide-host"
      >
        <MobileAssistantDisabledGuide onEnable={handleEnable} />
      </MobileTabPageScaffold>
    );
  }

  return (
    <MobileTabPageScaffold
      title={pageTitle}
      className={pageClassName}
      surface={false}
      surfaceClassName="yuri-mobile-assistant-state"
    >
      <MobileLabeledSurfaceGroup
        label={<span className="yuri-mobile-page-section-label">{pageTitle}</span>}
        cardClassName="yuri-mobile-assistant-state-card"
      >
        <section className="w-full max-w-md py-2">
          <div className="flex size-12 items-center justify-center rounded-xl bg-interactive-selection text-interactive-selection-foreground">
            <Icon name={unsupported ? 'cloud-off' : 'sparkling'} weight="medium" className="size-5" />
          </div>
          <h2 className="mt-5 max-w-xs text-lg font-semibold leading-snug tracking-[-0.02em] text-foreground">
            {title}
          </h2>
          {unavailable ? null : (
            <p className="mt-2 max-w-sm typography-small leading-relaxed text-muted-foreground">
              {unsupported ? t('assistants.state.unsupportedDescription') : t('assistants.state.instanceDisabledDescription')}
            </p>
          )}
        </section>
      </MobileLabeledSurfaceGroup>
    </MobileTabPageScaffold>
  );
}
