import { cleanup, computed, effect, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { nativeAgentPaletteTokens, nativeAppearance } from './appearance';
import {
  BlockingCardFailure,
  BlockingCardFooter,
  BlockingCardFrame,
  BlockingCardHeader,
  BlockingCardInlineInputRow,
  BlockingCardPrompt,
  BlockingCardSeparator,
  BlockingCardSurface,
  blockingCardLayer,
} from './blocking-card';
import { chatPressFeedback } from './chat-haptics';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createStore } from './kit';
import type { Row } from './model';
import { GlassButton } from './native-glass-controls';
import {
  EMPTY_PERMISSION_DRAFT,
  buildPermissionPresentation,
  isPermissionRequestNotFound,
  permissionFromRow,
  permissionScope,
  stripTrailingColon,
  type PermissionDecision,
  type PermissionDiffLine,
  type PermissionDraft,
  type PermissionMetaRow,
  type PermissionRequestItem,
} from './permission-model';
import type { createChat } from './state';

export type PermissionScope = {
  chat: Pick<ReturnType<typeof createChat>, 'replyPermission'>;
  disabled: () => boolean;
  perform: (work: () => Promise<void>, failure: (message: string) => void) => Promise<void>;
  /** The optional note input owns the keyboard; the page composer must stay unfocused and docked. */
  onAnswerFocusChange?: (focused: boolean) => void;
};

// Drafts outlive the card, matching QuestionCard: remounting the transcript must not lose typed notes.
const drafts = signal<Record<string, PermissionDraft>>({});
const draftOf = (scope: string) => drafts()[scope] ?? EMPTY_PERMISSION_DRAFT;
const patchDraft = (scope: string, update: (draft: PermissionDraft) => PermissionDraft) =>
  drafts.set({ ...drafts(), [scope]: update(draftOf(scope)) });
const discardDraft = (scope: string) => {
  if (scope in drafts()) {
    const next = { ...drafts() };
    delete next[scope];
    drafts.set(next);
  }
};

const warningColor = () =>
  nativeAppearance.current()?.webTheme?.[colorScheme()]?.colors.status?.warning ??
  nativeAgentPaletteTokens()['--status-warning'] ??
  String(token('muted-foreground'));

const metaLabelKeyMap = {
  workingDirectory: 'chat.permissionCard.workingDirectory',
  timeout: 'chat.permissionCard.timeout',
  responseFormat: 'chat.permissionCard.responseFormat',
  headers: 'chat.permissionCard.headers',
  body: 'chat.permissionCard.body',
} as const;

function metaRowLabel(row: PermissionMetaRow): string {
  if (row.labelKey) return stripTrailingColon(t(metaLabelKeyMap[row.labelKey]));
  return row.label ?? row.key;
}

function diffLineStyle(kind: PermissionDiffLine['kind']) {
  if (kind === 'added') {
    return {
      backgroundColor: `color-mix(in srgb, ${token('success')} 12%, transparent)`,
      color: String(token('success')),
    };
  }
  if (kind === 'removed') {
    return {
      backgroundColor: `color-mix(in srgb, ${token('destructive')} 12%, transparent)`,
      color: String(token('destructive')),
    };
  }
  if (kind === 'hunk') {
    return {
      backgroundColor: platform.os === 'android' ? token('secondary') : blockingCardLayer(4),
      color: String(token('muted-foreground')),
    };
  }
  if (kind === 'meta') {
    return {
      backgroundColor: 'transparent',
      color: String(token('muted-foreground')),
    };
  }
  return {
    backgroundColor: 'transparent',
    color: String(token('foreground')),
  };
}

function PermissionBody(props: { request: () => PermissionRequestItem; scope: PermissionScope }) {
  const desktop = platform?.desktop === true;
  const android = platform?.os === 'android';
  const sectionPad = desktop ? 'px-2.5 py-2' : 'px-3 py-2.5';
  const codeTextClass = desktop ? 'text-xs leading-4' : 'text-xs leading-5';
  const valueTextClass = desktop ? 'text-xs' : 'text-sm';

  const req = props.request;
  const scope = () => permissionScope(req());
  const draft = () => draftOf(scope());
  const view = computed(() => buildPermissionPresentation(req(), t('chat.permissionToast.permissionFallback')));

  const [ui, setUi] = createStore({ failure: '', submitting: null as PermissionDecision | null });
  const alive = createActive(undefined, false);
  const disabled = () => props.scope.disabled() || ui.submitting() !== null;

  let answerFocused = false;
  const reportAnswerFocus = (focused: boolean) => {
    if (answerFocused !== focused) {
      answerFocused = focused;
      props.scope.onAnswerFocusChange?.(focused);
    }
  };
  cleanup(() => reportAnswerFocus(false));
  effect(() => {
    if (!draft().noteOpen) untracked(() => reportAnswerFocus(false));
  });

  async function reply(decision: PermissionDecision) {
    if (disabled()) return;
    chatPressFeedback();
    const submittedScope = scope();
    const requestID = req().id;
    const note = draft().note.trim();
    setUi({ failure: '', submitting: decision });
    await props.scope.perform(async () => {
      try {
        await props.scope.chat.replyPermission(requestID, decision, note || undefined);
        discardDraft(submittedScope);
      } catch (error) {
        if (isPermissionRequestNotFound(error)) {
          discardDraft(submittedScope);
          return;
        }
        const detail = error instanceof Error
          ? error.message
          : typeof (error as { message?: unknown })?.message === 'string'
            ? (error as { message: string }).message
            : '';
        throw detail ? new Error(detail) : new Error(t('chat.questionCard.submitFailed'));
      }
    }, message => setUi('failure', message));
    if (alive()) setUi('submitting', null);
  }

  const hasRequestLine = () => !!view().requestLine;
  const hasReplaceAll = () => view().replaceAll;
  const hasCodeBlock = () => !!view().codeBlock;
  const hasPatterns = () => view().patterns.length > 0;
  const hasAlwaysRules = () => view().alwaysRules.length > 0;
  const hasMetaRows = () => view().metaRows.length > 0;
  const hasAnyContent = () =>
    hasRequestLine() || hasReplaceAll() || hasCodeBlock() || hasPatterns() || hasAlwaysRules() || hasMetaRows();

  const requestLine = () => view().requestLine;
  const codeHeader = () => view().codeBlock?.header;
  const diffBlock = () => {
    const block = view().codeBlock;
    return block?.kind === 'diff' ? block : undefined;
  };
  const textBlock = () => {
    const block = view().codeBlock;
    return block && block.kind !== 'diff' ? block : undefined;
  };
  const textBlockTruncated = () => {
    const block = textBlock();
    return block?.kind === 'code' ? block.truncatedLines : 0;
  };

  const codeSurfaceStyle = () => ({
    borderRadius: desktop ? 8 : 10,
    backgroundColor: android ? token('secondary') : blockingCardLayer(4),
  });

  return (
    <BlockingCardFrame testID={`permission-card-${req().id}`}>
      <BlockingCardHeader
        icon="shield-keyhole"
        iconColor={warningColor()}
        caption={t('sessions.sidebar.session.status.permissionRequired')}
        captionTestID="permission-caption"
        trailing={
          <View
            testID="permission-tool-badge"
            class="shrink-0 flex-row items-center gap-1 px-2 py-0.5 rounded-full"
            style={{ backgroundColor: android ? token('secondary') : blockingCardLayer(9) }}
          >
            <Icon name={view().toolIcon} size={12} color={String(token('muted-foreground'))} />
            <Text class="text-xs font-medium" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>
              {view().toolDisplayName}
            </Text>
          </View>
        }
      />

      <If when={!!view().summary}>
        <BlockingCardPrompt testID="permission-summary" text={view().summary} />
      </If>

      <BlockingCardSurface>
        <If when={requestLine()}>
          {line => (
            <View testID="permission-request-line" class={`${sectionPad} gap-1.5`}>
              <Text class="text-xs" style={{ color: token('muted-foreground') }}>{stripTrailingColon(t('chat.permissionCard.request'))}</Text>
              <View class="flex-row items-start gap-2">
                <View class="shrink-0 px-1.5 py-0.5 rounded" style={{ backgroundColor: `color-mix(in srgb, ${token('primary')} 15%, transparent)` }}>
                  <Text class="text-xs font-semibold" style={{ color: token('primary'), fontFamily: 'monospace' }}>
                    {line().method}
                  </Text>
                </View>
                <View selectable class="flex-1 min-w-0">
                  <Text class={codeTextClass} style={{ color: token('foreground'), fontFamily: 'monospace' }}>
                    {line().url}
                  </Text>
                </View>
              </View>
            </View>
          )}
        </If>

        <If when={hasReplaceAll()}>
          <View testID="permission-replace-all" class={`${sectionPad} flex-row items-center gap-2`}>
            <If when={hasRequestLine()}><BlockingCardSeparator inset={12} /></If>
            <Icon name="error-warning" size={14} color={warningColor()} />
            <Text class={desktop ? 'text-xs font-medium' : 'text-sm font-medium'} style={{ color: token('foreground') }}>
              {t('chat.permissionCard.replaceAll')}
            </Text>
          </View>
        </If>

        <If when={hasCodeBlock()}>
          <View testID="permission-code-block" class={`${sectionPad} gap-1.5`}>
            <If when={hasRequestLine() || hasReplaceAll()}><BlockingCardSeparator inset={12} /></If>
            <If when={codeHeader()}>
              {header => (
                <View class="flex-row items-center gap-1.5">
                  <NativeFileTypeIcon path={header()} size={13} />
                  <Text
                    class="flex-1 min-w-0 text-xs font-medium"
                    style={{ color: token('muted-foreground'), fontFamily: 'monospace', numberOfLines: 1, textOverflow: 'ellipsis-middle' }}
                  >
                    {header()}
                  </Text>
                </View>
              )}
            </If>
            <If when={diffBlock()}>
              {block => (
                <View class="overflow-hidden" style={codeSurfaceStyle()}>
                  <Scroll style={{ maxHeight: desktop ? 220 : 180 }} contentClass="py-1">
                    <Each
                      of={block().lines}
                      key={(line, index) => `${index}:${line.kind}:${line.text.slice(0, 24)}`}
                    >
                      {line => {
                        const style = () => diffLineStyle(line().kind);
                        return (
                          <View class="px-2 py-0.5" style={{ backgroundColor: style().backgroundColor }}>
                            <Text class={codeTextClass} style={{ fontFamily: 'monospace', color: style().color }}>
                              {line().text || ' '}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                    <If when={block().truncatedLines > 0}>
                      <Text class="px-2 pt-1 text-xs" style={{ color: token('muted-foreground'), fontFamily: 'monospace' }}>
                        {`… (+${block().truncatedLines})`}
                      </Text>
                    </If>
                  </Scroll>
                </View>
              )}
            </If>
            <If when={textBlock()}>
              {block => (
                <View class="overflow-hidden" style={codeSurfaceStyle()}>
                  <Scroll style={{ maxHeight: desktop ? 200 : 160 }} contentClass="px-2.5 py-2">
                    <View selectable>
                      <Text class={codeTextClass} style={{ color: token('foreground'), fontFamily: 'monospace' }}>
                        {block().text}
                      </Text>
                    </View>
                    <If when={textBlockTruncated() > 0}>
                      <Text class="pt-1 text-xs" style={{ color: token('muted-foreground'), fontFamily: 'monospace' }}>
                        {`… (+${textBlockTruncated()})`}
                      </Text>
                    </If>
                  </Scroll>
                </View>
              )}
            </If>
          </View>
        </If>

        <If when={hasPatterns()}>
          <View testID="permission-patterns" class={`${sectionPad} gap-1`}>
            <If when={hasRequestLine() || hasReplaceAll() || hasCodeBlock()}><BlockingCardSeparator inset={12} /></If>
            <Text class="text-xs" style={{ color: token('muted-foreground') }}>{stripTrailingColon(t('chat.permissionCard.patterns'))}</Text>
            <View class="gap-1">
              <Each of={view().patterns} key={(line, index) => `${index}:${line}`}>
                {line => (
                  <View selectable>
                    <Text class={codeTextClass} style={{ color: token('foreground'), fontFamily: 'monospace' }}>
                      {line()}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={hasAlwaysRules()}>
          <View testID="permission-always-rules" class={`${sectionPad} gap-1`}>
            <If when={hasRequestLine() || hasReplaceAll() || hasCodeBlock() || hasPatterns()}><BlockingCardSeparator inset={12} /></If>
            <Text class="text-xs" style={{ color: token('muted-foreground') }}>{stripTrailingColon(t('chat.permissionCard.alwaysAgree'))}</Text>
            <View class="gap-1">
              <Each of={view().alwaysRules} key={(line, index) => `${index}:${line}`}>
                {line => (
                  <View selectable>
                    <Text class={codeTextClass} style={{ color: token('muted-foreground'), fontFamily: 'monospace' }}>
                      {line()}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={hasMetaRows()}>
          <View testID="permission-meta" class={`${sectionPad} gap-2`}>
            <If when={hasRequestLine() || hasReplaceAll() || hasCodeBlock() || hasPatterns() || hasAlwaysRules()}>
              <BlockingCardSeparator inset={12} />
            </If>
            <Each of={view().metaRows} key={entry => entry.key}>
              {entry => (
                <View class="gap-0.5">
                  <Text class="text-xs" style={{ color: token('muted-foreground') }}>{metaRowLabel(entry())}</Text>
                  <View selectable>
                    <Text
                      class={entry().mono ? codeTextClass : valueTextClass}
                      style={{ color: token('foreground'), fontFamily: entry().mono ? 'monospace' : undefined }}
                    >
                      {entry().value}
                    </Text>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>

        <BlockingCardInlineInputRow
          expanded={draft().noteOpen}
          separated={hasAnyContent()}
          separatorInset={12}
          toggleTestID="permission-note-toggle"
          inputTestID="permission-note-input"
          toggleLabel={t('chat.permissionCard.addNote')}
          placeholder={t('chat.permissionCard.addNote')}
          value={draft().note}
          disabled={disabled()}
          onOpen={() => {
            chatPressFeedback();
            patchDraft(scope(), cur => ({ ...cur, noteOpen: true }));
          }}
          onFocus={() => reportAnswerFocus(true)}
          onBlur={() => {
            reportAnswerFocus(false);
            if (!draft().note.trim()) patchDraft(scope(), cur => ({ ...cur, noteOpen: false }));
          }}
          onChange={value => patchDraft(scope(), cur => ({ ...cur, note: value }))}
        />
      </BlockingCardSurface>

      <BlockingCardFailure
        testID="permission-failure"
        destructive
        message={ui.failure() ? `${ui.failure()} · ${t('chat.questionCard.tryAgain')}` : ''}
      />

      <BlockingCardFooter>
        <GlassButton
          testID="permission-reject"
          label={t('chat.permissionToast.actions.deny')}
          busy={ui.submitting() === 'reject'}
          disabled={disabled()}
          onPress={() => { void reply('reject'); }}
        />
        <GlassButton
          testID="permission-always"
          label={t('chat.permissionCard.alwaysAgree')}
          busy={ui.submitting() === 'always'}
          disabled={disabled()}
          onPress={() => { void reply('always'); }}
        />
        <GlassButton
          testID="permission-once"
          prominent
          label={t('chat.permissionCard.allowOnce')}
          icon="check"
          symbol="checkmark"
          busy={ui.submitting() === 'once'}
          disabled={disabled()}
          onPress={() => { void reply('once'); }}
        />
      </BlockingCardFooter>
    </BlockingCardFrame>
  );
}

export function PermissionCard(props: { item: () => Row; scope: PermissionScope }) {
  const request = computed(() => permissionFromRow(props.item()));
  let last: PermissionRequestItem | null = null;
  return (
    <If when={!!request()}>
      <PermissionBody
        request={() => {
          last = request() ?? last;
          return last!;
        }}
        scope={props.scope}
      />
    </If>
  );
}
