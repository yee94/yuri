import { NativeErrorNotice } from './error-notice';
import { app, rootErrorActions, rootErrorFeedback } from './state';
import { t } from './i18n';

export const rootErrorVisible = () => { const f = rootErrorFeedback(); return !!app.error() && (!f || (f.visible && f.current())); };
export function NativeRootErrorFeedback(props: { suppressed?: boolean } = {}) {
  const f = () => rootErrorFeedback();
  return <If when={!props.suppressed && rootErrorVisible()}>
    <NativeErrorNotice testID="root-error-feedback" message={f()?.details?.title ?? f()?.message ?? t('native.feedback.operation')} description={f()?.details?.description} busy={f()?.busy}
      onClose={() => { const v = f(); if (v) rootErrorActions.dismiss(v.id); else app.error.set(''); }}
      onRetry={f()?.retry ? () => { const v = f(); if (v) void rootErrorActions.retry(v.id); } : undefined} />
  </If>;
}
