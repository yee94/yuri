/** Key manifest only. Notification text lives in the shared locale dictionaries. */
export const notificationMessageKeys = [
  'status', 'notDetermined', 'denied', 'authorized', 'provisional', 'ephemeral', 'unknown',
  'request', 'openSettings', 'scheduled', 'backgroundGap', 'alertDisabled', 'policy', 'readFailed', 'saveUnconfirmed', 'syncPending',
].map(key => `settings.notifications.native.${key}`);
