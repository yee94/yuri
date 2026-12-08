/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

/**
 * Channel admission creates these reserved input IDs; contact turnID persists
 * that exact ID on every reply. Never infer reply routing from the latest input.
 */
export function isMessageChannelTurn(turnID: Loose) {
  return typeof turnID === 'string' && (turnID.startsWith('weixin:') || turnID.startsWith('channel:'));
}
