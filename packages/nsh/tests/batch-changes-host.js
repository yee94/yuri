import { createHost as createTurnChangesHost } from './turn-changes-host.js';

export function createHost() {
  return createTurnChangesHost({ failFirstDiff: false, batch: true });
}
