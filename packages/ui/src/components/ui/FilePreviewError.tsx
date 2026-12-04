import { createElement } from 'react';
import { Button } from '@/components/ui/button';
import { FilePreviewState } from '@/components/ui/FilePreviewState';
import { filePreviewUnavailableArtwork } from '@/lib/filePreviewUnavailableArtwork';
import { useI18n } from '@/lib/i18n';

export function FilePreviewError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { t } = useI18n();

  return (
    <FilePreviewState illustration={
        <svg viewBox="0 0 240 160" fill="none" aria-hidden="true" className="h-20 w-30 max-w-full shrink-0 text-muted-foreground">
          {filePreviewUnavailableArtwork.map(([tag, props], index) => createElement(tag, { ...props, key: index }))}
        </svg>
    }>
        <div role="alert" className="w-full min-w-0 space-y-2">
          <p className="typography-ui-label text-foreground">{t('filesView.error.previewUnavailable')}</p>
          <p className="typography-meta whitespace-pre-wrap break-words text-muted-foreground [overflow-wrap:anywhere]">{message}</p>
        </div>
        {onRetry ? <Button size="sm" onClick={onRetry}>{t('contextPanel.preview.actions.retry')}</Button> : null}
    </FilePreviewState>
  );
}
