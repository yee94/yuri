import { getCurrentIntlLocale } from '@/lib/i18n';
import { formatMessage, useI18nStore } from '@/lib/i18n/store';
import type { TimeFormatPreference } from '@/stores/useUIStore';
import { formatAbsoluteMessageTimestamp, formatMessageTimestampForLocale } from '../../../lib/time-format-core';

export { formatTurnDuration } from './turnDurationFormat';
export { formatAbsoluteMessageTimestamp };

export const formatTimestampForDisplay = (timestamp: number, timeFormatPreference: TimeFormatPreference): string => {
    const locale = getCurrentIntlLocale();
    const dictionary = useI18nStore.getState().dictionary;
    return formatMessageTimestampForLocale(timestamp, timeFormatPreference, locale, time => formatMessage(dictionary, 'common.date.yesterdayWithTime', { time }));
};
