import type { AssistantDTO } from '@/queries/assistantDTO';

type ContactRecency = { latestMessagePreview?: Pick<NonNullable<AssistantDTO['latestMessagePreview']>, 'createdAt'> | null };
const contactTime = (contact: ContactRecency) => contact.latestMessagePreview?.createdAt ?? Number.NEGATIVE_INFINITY;

/** The navigation icon uses the first enabled contact in recency order, including ties. */
export function firstAssistantNavigationContact<T extends ContactRecency & { enabled: boolean }>(contacts: readonly T[]): T | undefined {
  let first: T | undefined;
  for (const contact of contacts) {
    if (contact.enabled && (!first || contactTime(contact) > contactTime(first))) first = contact;
  }
  return first;
}

/** Newest visible message first; read state and configuration never rank contacts. */
export function sortAssistantContacts<T extends Pick<AssistantDTO, 'latestMessagePreview'> & { unreadCount?: number }>(contacts: readonly T[]): T[] {
  return [...contacts].sort((a, b) => {
    const left = contactTime(a);
    const right = contactTime(b);
    return left === right ? 0 : right - left;
  });
}

/** The single pinned contact is independent of recency; legacy multiple pins keep the latest. */
export function partitionAssistantContacts<T extends Pick<AssistantDTO, 'latestMessagePreview' | 'pinnedAt'>>(contacts: readonly T[]) {
  let pinned: T | undefined;
  for (const contact of contacts) {
    if (contact.pinnedAt != null && (!pinned || contact.pinnedAt > pinned.pinnedAt!)) pinned = contact;
  }
  return { pinned: pinned ? [pinned] : [], unpinned: sortAssistantContacts(contacts.filter(contact => contact !== pinned)) };
}
