import { createHost as createScheduleHost } from './schedules-host.js';

export function createHost() {
  return createScheduleHost({ unpinned: true });
}
