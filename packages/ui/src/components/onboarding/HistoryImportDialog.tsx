import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { useI18n } from '@/lib/i18n';

const HistoryImportStep = lazyWithChunkRecovery(() => import('./HistoryImportStep').then((module) => ({ default: module.HistoryImportStep })));

export function HistoryImportDialog({ directory, isCurrent, onClose, returnFocus }: {
    directory: string | null;
    isCurrent: () => boolean;
    onClose: () => void;
    returnFocus: React.RefObject<HTMLButtonElement | null>;
}) {
    const { t } = useI18n();
    const formId = React.useId();
    const [busy, setBusy] = React.useState(false);
    const [action, setAction] = React.useState<{ disabled: boolean; background?: boolean }>({ disabled: true });

    return (
        <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
            <DialogContent
                showCloseButton={false}
                className="max-h-[calc(100dvh-2rem)] max-w-2xl gap-0 overflow-hidden p-0"
                finalFocus={returnFocus}
            >
                <DialogTitle className="shrink-0 px-5 pt-5 pb-3">{t('tour.import')}</DialogTitle>
                <div className="min-h-0 overflow-y-auto px-5 pb-4">
                    <React.Suspense fallback={<p role="status" className="typography-meta text-muted-foreground">{t('common.loading')}</p>}>
                        <HistoryImportStep
                            formId={formId}
                            directory={directory}
                            isCurrent={isCurrent}
                            onBusy={setBusy}
                            onPrimaryChange={setAction}
                            onComplete={onClose}
                        />
                    </React.Suspense>
                </div>
                <DialogFooter className="shrink-0 flex-row flex-wrap justify-end border-t border-border px-5 py-3">
                    <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
                        {t('dialog.common.actions.close')}
                    </Button>
                    <Button type="submit" form={formId} size="sm" disabled={busy || action.disabled} aria-busy={busy}>
                        {busy && <Icon name="loader-4" className="size-3 animate-spin" aria-hidden="true" />}
                        {t(action.background ? 'historyImport.background' : 'historyImport.next')}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
