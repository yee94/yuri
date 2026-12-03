import React from 'react';
import { HistoryImportDialog } from '@/components/onboarding/HistoryImportDialog';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { openNewChatHistoryImport, useNewChatHistoryImport } from './newChatHistoryImport';

export const NewChatHistoryImportEntry = React.memo(function NewChatHistoryImportEntry() {
    const { t } = useI18n();
    const request = useNewChatHistoryImport((state) => state.request);
    const trigger = React.useRef<HTMLButtonElement>(null);
    React.useEffect(() => {
        if (!request) return;
        const element = trigger.current;
        return () => {
            // A real welcome exit removes the trigger. Strict Mode also replays
            // Effects with the trigger still mounted.
            queueMicrotask(() => { if (!element?.isConnected) request.close(); });
        };
    }, [request]);

    return (
        <>
            <Button ref={trigger} type="button" variant="ghost" size="sm" aria-haspopup="dialog" onClick={openNewChatHistoryImport}>
                <Icon name="history" className="size-4" aria-hidden="true" />
                {t('tour.readyImportAction')}
            </Button>
            {request && request.isCurrent() && (
                <HistoryImportDialog directory={request.directory} isCurrent={request.isCurrent} onClose={request.close} returnFocus={trigger} />
            )}
        </>
    );
});
