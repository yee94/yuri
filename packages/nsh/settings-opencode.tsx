import { effect, lifecycle, platform, Scroll, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button, Editor } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { nativeEditorTextStyle } from './native-editor-style';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  createStore,
  SettingsActionButton,
  SettingsConfirmButton,
  SettingsFeedback,
  SettingsGroup,
  SettingsHeaderIconButton,
  SettingsPageActions,
  SettingsRow,
  SettingsSheetLoading,
  SettingsTextInput,
  SettingsValue,
  settingsPageContent,
  settingsPageLifetime,
  settingsPalette,
  settingsPullToRefresh,
  type SettingsOperation,
} from './settings-controls';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsTarget } from './settings-target';
import {
  readOpencodeGlobalConfig,
  readOpencodeMcpRows,
  saveOpencodeGlobalConfig,
  validateOpencodeGlobalJsonc,
  type OpencodeMcpRow,
} from './settings-opencode-core';

const isDesktop = () => platform?.desktop === true;

/**
 * OpenCode engine-specific configuration surface:
 * global ~/.config/opencode/opencode.json(c) editor + MCP server status/actions.
 */
export function SettingsOpenCode(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean }) {
  const pageCurrent = () => props.active !== false && lifecycle() === 'active';
  const state = settingsPageLifetime(pageCurrent);
  const [s, setS] = createStore({
    fileName: 'opencode.json',
    content: '',
    savedContent: '',
    mcpRows: [] as OpencodeMcpRow[],
    mcpBusy: '' as string,
  });
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(
    () => scroll,
    state.current,
    () => state.operation()?.current ?? (() => false),
    androidNavigationHeaderTopInset,
  );

  const dirty = () => s.content() !== s.savedContent();
  const validJson = () => !s.content().trim() || validateOpencodeGlobalJsonc(s.content());

  async function load(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    await state.perform(async lane => {
      const [doc, mcpRows] = await Promise.all([
        readOpencodeGlobalConfig(lane.request),
        readOpencodeMcpRows(lane.request, props.directory).catch(() => [] as OpencodeMcpRow[]),
      ]);
      if (!lane.current()) return;
      setS({
        fileName: doc.fileName,
        content: doc.content,
        savedContent: doc.content,
        mcpRows,
      });
      state.ready.set(true);
    }, op);
  }

  async function save() {
    if (!validJson()) {
      state.error.set(t('settings.nsh.opencode.invalidJson'));
      return;
    }
    await state.perform(async lane => {
      const saved = await saveOpencodeGlobalConfig(
        (path, method = 'PUT', body) => lane.transaction(path, method, body),
        s.content(),
      );
      if (!lane.current()) return;
      setS({
        fileName: saved.fileName,
        content: saved.content,
        savedContent: saved.content,
      });
      state.notice.set(t('settings.globalConfig.toast.saved'));
    });
  }

  async function toggleMcp(row: OpencodeMcpRow) {
    const op = state.operation();
    if (!op?.current() || s.mcpBusy()) return;
    const isConnected = row.status === 'connected';
    const action = isConnected ? 'disconnect' : 'connect';
    const location = props.directory ? `?location%5Bdirectory%5D=${encodeURIComponent(props.directory)}` : '';
    setS('mcpBusy', row.name);
    try {
      await op.transaction(`/api/experimental/mcp/${encodeURIComponent(row.name)}/${action}${location}`, 'POST');
      if (!op.current()) return;
      const next = await readOpencodeMcpRows(op.request, props.directory);
      if (op.current()) setS('mcpRows', next);
    } catch {
      if (op.current()) state.error.set(t('settings.globalConfig.toast.saveFailed'));
    } finally {
      if (s.mcpBusy() === row.name) setS('mcpBusy', '');
    }
  }

  effect(() => {
    const op = state.operation();
    const active = pageCurrent();
    untracked(() => {
      if (active && op?.current() && !state.ready() && !state.busy()) {
        void load(op);
      }
    });
  });
  state.observeOperation(op => {
    state.ready.set(false);
    if (op && pageCurrent()) void load(op);
  });

  const locked = () => state.busy() || !state.ready();

  return (
    <View class="flex-1">
      <Scroll
        ref={scroll}
        onScroll={navigation.onScroll}
        class="flex-1"
        contentStyle={settingsPageContent()}
        onScrollDragEnd={settingsPullToRefresh(() => { void load(); })}
      >
        <SettingsPageActions register={props.registerHeader}>
          <View class="flex-row items-center gap-2">
            <SettingsHeaderIconButton
              testID="settings-opencode-global-reload"
              placement={props.registerHeader ? 'navigation' : 'sheet'}
              accessibilityLabel={t('settings.globalConfig.actions.reload')}
              disabled={state.busy()}
              onPress={() => { void load(); }}
            >
              <Icon name="refresh" size={isDesktop() ? 14 : 18} />
            </SettingsHeaderIconButton>
            <SettingsConfirmButton
              inNavigationBar={!!props.registerHeader}
              testID="settings-opencode-global-save"
              label={t('settings.common.actions.saveChanges')}
              disabled={locked() || !dirty() || !validJson()}
              onPress={() => { void save(); }}
            />
          </View>
        </SettingsPageActions>

        <SettingsFeedback state={state} />

        <SettingsTarget id="opencode.global-config" target={props.target} onReveal={navigation.reveal}>
          <SettingsGroup
            label={t('settings.globalConfig.title')}
            description={!validJson() ? t('settings.nsh.opencode.invalidJson') : undefined}
          >
            <SettingsRow label={s.fileName()}>
              <SettingsValue>{validJson() ? 'JSONC' : '!'}</SettingsValue>
            </SettingsRow>
            <SettingsRow separated layout="flush">
              <View style={{ minHeight: isDesktop() ? 340 : 240, padding: isDesktop() ? 8 : 12 }}>
                <If
                  when={isDesktop()}
                  else={() => (
                    <SettingsTextInput
                      testID="settings-opencode-global-editor"
                      accessibilityLabel={s.fileName()}
                      value={s.content()}
                      multiline
                      disabled={locked()}
                      inputStyle={nativeEditorTextStyle()}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={next => setS('content', next)}
                    />
                  )}
                >
                  <Editor
                    testID="settings-opencode-global-editor"
                    accessibilityLabel={s.fileName()}
                    value={s.content()}
                    language="json"
                    readOnly={locked()}
                    softWrap
                    style={{ minHeight: 340, width: '100%' }}
                    fontFamily={nativeEditorTextStyle().fontFamily}
                    fontSize={nativeEditorTextStyle().fontSize}
                    lineHeight={nativeEditorTextStyle().lineHeight}
                    onChange={e => { if (!locked()) setS('content', e.value); }}
                  />
                </If>
              </View>
            </SettingsRow>
          </SettingsGroup>
        </SettingsTarget>

        <SettingsTarget id="opencode.mcp" target={props.target} onReveal={navigation.reveal}>
          <SettingsGroup
            label={t('settings.page.mcp.title')}
            actions={
              <SettingsHeaderIconButton
                testID="settings-opencode-mcp-add"
                placement="group"
                accessibilityLabel={t('settings.mcp.sidebar.actions.addServerTitle')}
                disabled={state.busy()}
                onPress={() => props.onOpen({ page: 'mcp', directory: props.directory, create: true })}
              >
                <Icon name="add" size={isDesktop() ? 15 : 18} />
              </SettingsHeaderIconButton>
            }
          >
            <Each of={s.mcpRows()} key={row => row.name}>
              {(row, index) => (
                <SettingsRow
                  separated={index() > 0}
                  label={row().name}
                  description={row().status || undefined}
                  onLabelPress={() => props.onOpen({ page: 'mcp', directory: props.directory, entity: row().name })}
                >
                  <View class="flex-row items-center gap-2">
                    <View
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 3.5,
                        backgroundColor: row().status === 'connected' ? settingsPalette().onlineDot : settingsPalette().offlineDot,
                      }}
                    />
                    <SettingsActionButton
                      compact
                      testID={`settings-opencode-mcp-toggle-${row().name}`}
                      disabled={state.busy() || s.mcpBusy() === row().name}
                      label={t(row().status === 'connected' ? 'settings.mcp.page.actions.disconnect' : 'settings.mcp.page.actions.connect')}
                      onPress={() => { void toggleMcp(row()); }}
                    />
                    <Button
                      testID={`settings-opencode-mcp-edit-${row().name}`}
                      accessibilityLabel={row().name}
                      class="h-7 w-7 items-center justify-center rounded-md active:opacity-70"
                      hoverStyle={isDesktop() ? { backgroundColor: settingsPalette().rowHover } : undefined}
                      onPress={() => props.onOpen({ page: 'mcp', directory: props.directory, entity: row().name })}
                    >
                      <Icon name="arrow-right-s" size={16} color={settingsPalette().chevron} />
                    </Button>
                  </View>
                </SettingsRow>
              )}
            </Each>
            <If when={state.ready() && !s.mcpRows().length}>
              <SettingsRow
                label={t('settings.mcp.page.empty.selectServer')}
                description={t('settings.mcp.page.empty.addNewOne')}
              />
            </If>
          </SettingsGroup>
        </SettingsTarget>
      </Scroll>
      <If when={state.busy() && !state.ready()}>
        <SettingsSheetLoading active={pageCurrent()} />
      </If>
    </View>
  );
}
