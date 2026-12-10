import { t } from './i18n';

export type NewSessionMessage = 'operationFailed' | 'handedOff';

export function newSessionText(key: NewSessionMessage) {
  return t(`chat.newSessionDraft.${key}`);
}
