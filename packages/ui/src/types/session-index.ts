import type { Session } from '@/lib/opencode/v2-types';

/**
 * Session-index summary row. `time.pinned` is ISO/null (null or absent = unpinned).
 * `time.settled` is a Host-projected timestamp, present only while the session is settled.
 */
export type SessionIndexSession = Session & {
  hasChildren?: boolean;
  time: Session['time'] & {
    pinned?: string | number | null;
    settled?: number | null;
  };
};
