import { keyboardFrame, safeArea, Scroll, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { normalizeBranchName, slugifyWorktreeName } from '../ui/src/lib/worktrees/worktreeNames';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { Icon } from './Icon';
import { t } from './i18n';
import { ModelPickerFooter } from './model-picker-footer';
import type { ModelPickerSheet } from './model-picker-presentation';
import { worktreeFormLayout } from './projects-presentation';
import type { createWorktreeForm } from './projects-worktree-form';
import { WorktreeBranchPicker } from './projects-worktree-picker';

export function NativeWorktreeFields(props: {
  sheet?: ModelPickerSheet; form: ReturnType<typeof createWorktreeForm>; pending: () => boolean; error: () => string;
  title?: boolean; fieldClass: string; quietClass: string; actionClass: string; onClose: () => void; onSubmit: () => void;
}) {
  const { form, pending: worktreePending, quietClass: quiet, actionClass: action } = props, { branch, folder, source, mode, selectedBranch, selectedFolder } = form;
  const worktreeEditingDisabled = () => worktreePending() || !!form.confirmedPath(), formLayout = () => worktreeFormLayout(nativeDensity().scale);
  const textStyle = (role: 'uiLabel' | 'micro', fallback: number) => () => { const s = nativeChatTextStyle(role); return { ...s, lineHeight: (s.fontSize ?? fallback) * 1.5 }; };
  const labelStyle = textStyle('uiLabel', 13), hintStyle = textStyle('micro', 12);
  const inputStyle = () => { const s = nativeChatTextStyle('markdown'); return { ...formLayout().input, ...s, lineHeight: (s.fontSize ?? 15) * 1.5 }; };
  const branchPicker = (kind: 'source' | 'existing') => <WorktreeBranchPicker kind={kind} form={form} disabled={worktreeEditingDisabled()} fieldClass={props.fieldClass} quietClass={quiet} />;
  const modeBtn = (m: 'new' | 'existing', icon: 'git-branch' | 'git-repository', key: 'newBranch' | 'existingBranch') =>
    <Button testID={`projects-worktree-mode-${m}`} selected={mode() === m} disabled={worktreeEditingDisabled()} class={`flex-1 flex-row items-center justify-center rounded-md ${quiet} selected:bg-accent`} style={formLayout().mode} onPress={() => mode.set(m)}><Icon name={icon} size={14} /><Text class="font-medium text-foreground" style={{ ...labelStyle(), fontSize: 14, lineHeight: 20 }}>{t(`session.newWorktree.mode.${key}`)}</Text></Button>;
  return <View class="flex-1" style={{ minHeight: 0 }}>
    <Scroll testID="projects-worktree-form-scroll" class="flex-1" style={{ minHeight: 0 }} contentStyle={{ ...formLayout().body, paddingBottom: formLayout().body.paddingBottom + (props.sheet?.clippedBottom() ?? 0) }} keyboardShouldPersistTaps="handled">
      <If when={props.title}><Text class="font-semibold text-foreground" style={labelStyle()}>{t('session.newWorktree.title')}</Text></If>
      <View class="flex-row rounded-lg bg-secondary" style={formLayout().modes}>{modeBtn('new', 'git-branch', 'newBranch')}{modeBtn('existing', 'git-repository', 'existingBranch')}</View>
      <View style={formLayout().fields}>
        <If when={form.contextError()}><View style={formLayout().group}><Text testID="projects-worktree-context-error" class="text-destructive" style={labelStyle()}>{form.contextError()}</Text><Button testID="projects-worktree-context-retry" class={quiet} style={formLayout().control} disabled={worktreeEditingDisabled() || form.contextLoading()} onPress={() => { void form.prepare(); }}><Text class="text-foreground" style={labelStyle()}>{t('layout.browserProvider.retry')}</Text></Button></View></If>
        <If when={mode() === 'new'} else={branchPicker('existing')}><View accessible={false} style={formLayout().group}><Text class="font-semibold text-foreground" style={labelStyle()}>{t('session.newWorktree.branchName')}</Text><Input testID="projects-worktree-branch" accessibilityLabel={t('session.newWorktree.branchName')} class="bg-card text-foreground android:placeholder:text-foreground/70" style={inputStyle()} hitSlop={formLayout().inputHitSlop} value={branch()} disabled={worktreeEditingDisabled()} onBlur={() => form.touched.set(true)} onChange={e => form.editBranch(e.value)} placeholder={t('session.newWorktree.branchNamePlaceholder')} autoCapitalize="none" autoCorrect={false} /><If when={form.errors().branch}><Text testID="projects-worktree-branch-error" class="text-destructive" style={labelStyle()}>{form.errors().branch}</Text></If></View></If>
        <If when={mode() === 'existing' && !!form.errors().branch}><Text testID="projects-worktree-branch-error" class="text-destructive" style={labelStyle()}>{form.errors().branch}</Text></If>
        <View accessible={false} style={formLayout().group}>
          <View class="flex-row items-center" style={formLayout().inline}><Text class="flex-1 font-semibold text-foreground" style={labelStyle()}>{t('session.newWorktree.worktreeDirectory')}</Text><If when={mode() === 'new'}><Button testID="projects-worktree-reset-folder" class={`flex-row ${quiet}`} style={formLayout().reset} disabled={worktreeEditingDisabled() || !branch() || folder() === slugifyWorktreeName(branch())} accessibilityLabel={t('session.newWorktree.resetToMatchBranchName')} onPress={() => folder.set(slugifyWorktreeName(branch()))}><Icon name="refresh" size={12} /><Text class="text-muted-foreground" style={hintStyle()}>{t('session.newWorktree.actions.reset')}</Text></Button></If></View>
          <Input testID="projects-worktree-folder" accessibilityLabel={t('session.newWorktree.worktreeDirectory')} class="bg-card text-foreground android:placeholder:text-foreground/70" style={inputStyle()} hitSlop={formLayout().inputHitSlop} value={selectedFolder()} disabled={worktreeEditingDisabled()} onBlur={() => form.touched.set(true)} onChange={e => form.editFolder(e.value)} placeholder={t('session.newWorktree.worktreeDirectoryPlaceholder')} autoCapitalize="none" autoCorrect={false} />
          <If when={form.errors().folder}><Text testID="projects-worktree-folder-error" class="text-destructive" style={labelStyle()}>{form.errors().folder}</Text></If>
        </View>
        <If when={mode() === 'new'}><View style={formLayout().group}>{branchPicker('source')}<If when={!!source()}><Text testID="projects-worktree-source-hint" class="text-muted-foreground" style={hintStyle()}>{t('session.newWorktree.newBranchFromSource', { source: source() })}</Text></If></View></If>
        <If when={form.errors().request}><Text testID="projects-worktree-validation-error" class="text-destructive" style={labelStyle()}>{form.errors().request}</Text></If>
        <If when={form.errors().branch || form.errors().folder || form.errors().request}><Button testID="projects-worktree-validation-retry" class={quiet} style={formLayout().control} disabled={worktreePending()} onPress={form.retryValidation}><Text class="text-foreground" style={labelStyle()}>{t('layout.browserProvider.retry')}</Text></Button></If>
        <If when={props.error()}><Text class="text-destructive" style={labelStyle()}>{props.error()}</Text></If>
      </View>
    </Scroll>
    <ModelPickerFooter sheet={props.sheet}>{() => <View testID="projects-worktree-footer" class="border-t border-border/50" style={{ ...formLayout().footer, paddingBottom: formLayout().footer.paddingBottom + (keyboardFrame().height > 0 ? 0 : safeArea().bottom) }}>
      <View class="flex-row" style={formLayout().inline}>
        <Button testID="projects-worktree-cancel" class={`flex-1 ${action}`} style={formLayout().control} disabled={worktreePending()} onPress={props.onClose}><Text class="font-medium text-foreground" style={labelStyle()}>{t('gitView.common.cancel')}</Text></Button>
        <Button testID="projects-worktree-create" class={`flex-1 ${action}`} style={formLayout().control} disabled={!normalizeBranchName(selectedBranch()) || !slugifyWorktreeName(selectedFolder()) || worktreePending() || !form.ready() || form.validating() || !!form.errors().branch || !!form.errors().folder} onPress={props.onSubmit}><Text class="font-medium text-foreground" style={labelStyle()}>{t(worktreePending() ? 'session.newWorktree.actions.creating' : form.confirmedPath() ? 'layout.browserProvider.retry' : 'session.newWorktree.actions.createWorktree')}</Text></Button>
      </View>
    </View>}</ModelPickerFooter>
  </View>;
}
