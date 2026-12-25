import { colorScheme, Image, lifecycle, reduceMotion, token, View } from 'nsh';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeAgentPaletteTokens } from './appearance';
import { androidMotionInFlight } from './glass-surface';
import type { MobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';

export const projectsStatusColor = (name: 'info' | 'warning') => nativeAgentPaletteTokens()[`--status-${name}`] ?? (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status[name];

const labels: Partial<Record<MobileSessionIndicator, Parameters<typeof t>[0]>> = {
  question: 'sessions.sidebar.session.status.questionRequired', permission: 'sessions.sidebar.session.status.permissionRequired',
  running: 'sessions.sidebar.session.status.active', 'completed-unread': 'sessions.sidebar.session.status.unread',
};

/** Same geometry and semantic colors as Web SessionBusyIndicator (14pt, 28% arc). */
function busyRing() {
  const r = 6.25, c = 2 * Math.PI * r;
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="${r}" fill="none" stroke="${String(token('border'))}" stroke-width="1.5"/><circle cx="7" cy="7" r="${r}" fill="none" stroke="${String(token('muted-foreground'))}" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="${c * .28} ${c * .72}"/></svg>`);
}

export function ProjectsSessionIndicator(props: { indicator: MobileSessionIndicator; sessionID: string; active?: boolean; pinned?: boolean }) {
  const spinning = () => props.active !== false && lifecycle() === 'active' && !reduceMotion() && !androidMotionInFlight();
  const showPin = () => props.pinned === true && props.indicator !== 'question' && props.indicator !== 'permission' && props.indicator !== 'running';
  const label = () => labels[props.indicator] ? t(labels[props.indicator]!) : showPin() ? t('sessions.sidebar.session.status.pinned') : undefined;
  return <View testID={`projects-indicator-${props.sessionID}-${props.indicator}`} class="items-center justify-center" style={{ width: 12, height: 12 }} accessibilityLabel={label()}>
    <If when={props.indicator === 'question'}><Icon name="question" size={14} color={projectsStatusColor('warning')} /></If>
    <If when={props.indicator === 'permission'}><Icon name="shield" size={14} color={String(token('destructive'))} /></If>
    <If when={props.indicator === 'running'}><View class={spinning() ? 'animate-spin' : undefined}><Image src={busyRing()} style={{ width: 14, height: 14 }} /></View></If>
    <If when={showPin()}><Icon name="pushpin" size={12} color={props.indicator === 'completed-unread' ? projectsStatusColor('info') : String(token('muted-foreground'))} /></If>
    <If when={props.indicator === 'completed-unread'}>
      <View testID={`projects-unread-dot-${props.sessionID}`} class="rounded-full" style={{ backgroundColor: projectsStatusColor('info'), ...(props.pinned ? { position: 'absolute', left: -8, top: 3, width: 6, height: 6 } : { width: 5, height: 5 }), opacity: 1 }} />
    </If>
    <If when={props.indicator === 'idle' && !props.pinned}><View class="rounded-full" style={{ width: 5, height: 5, backgroundColor: String(token('muted-foreground')), opacity: .35 }} /></If>
  </View>;
}
