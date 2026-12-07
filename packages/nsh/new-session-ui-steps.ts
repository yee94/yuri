/** Main may feed these steps to nsh test only after its UIKit window is free. */
export const newSessionUIEntry = 'new-session-fixture.tsx';
export const newSessionUIHost = 'tests/new-session-host.js';

const press = (sel: string) => `await app.press(${JSON.stringify(sel)});`;
const longPress = (sel: string) => `await app.longPress(${JSON.stringify(sel)});`;
const waitFor = (sel: string, opts?: string) => `await app.waitFor(${JSON.stringify(sel)}${opts ? `, ${opts}` : ''});`;
const gone = (sel: string) => waitFor(sel, '{ state: "gone" }');
const type = (sel: string, text: string) => `await app.type(${JSON.stringify(sel)}, ${JSON.stringify(text)});`;
const enabled = (sel: string) => `await app.waitUntil(() => app.enabled(${JSON.stringify(sel)}));`;
const shows = (sel: string, value: boolean) => `expect(app.shows(${JSON.stringify(sel)})).toBe(${value});`;
const value = (sel: string, expected: string, trim = false) => `expect(app.value(${JSON.stringify(sel)})${trim ? '.trim()' : ''}).toBe(${JSON.stringify(expected)});`;
const back = 'await app.back();';
const open = (btn = 'id:new-session-fixture-open') => [press(btn), waitFor('id:new-session-composer')];
const send = (text: string) => [type('id:new-session-composer', text), press('id:send'), waitFor('text:admitted')];
const search = 'id:new-session-selection-search';

export const newSessionUIScenarios = {
  attachments: [
    ...open(), type('id:new-session-composer', 'Keep this local attachment draft'), enabled('id:new-session-attach'),
    press('id:new-session-attach'), press('id:new-session-attach-photos'),
    waitFor('id:new-session-remove-attachment-fixture-photo.png'), enabled('id:new-session-attach'),
    value('id:new-session-composer', 'Keep this local attachment draft [\u2003fixture-photo.png]', true),
    back, press('id:new-session-fixture-open'), waitFor('id:new-session-remove-attachment-fixture-photo.png'),
    value('id:new-session-composer', 'Keep this local attachment draft [\u2003fixture-photo.png]', true),
    press('id:new-session-remove-attachment-fixture-photo.png'), gone('id:new-session-remove-attachment-fixture-photo.png'),
    value('id:new-session-composer', 'Keep this local attachment draft', true),
  ],
  localDraft: [
    ...open(), shows('id:new-session-presets-retry', false),
    type('id:new-session-composer', 'Preserve this local draft'), back, ...open(),
    value('id:new-session-composer', 'Preserve this local draft'),
  ],
  modelAgentVariant: [
    ...open(), press('id:new-session-model'),
    waitFor('id:model-favorites >> id:model-variant-fixture-gpt-model'),
    press('id:model-favorites >> id:model-variant-fixture-gpt-model'),
    press('id:model-favorites >> id:model-effort-fixture-gpt-model-high'), gone(search),
    enabled('id:new-session-agent'), longPress('id:new-session-agent'),
    waitFor(search), waitFor('id:model-agent-plan'), press('id:model-agent-plan'), gone(search),
    ...send('Send captured configuration'),
  ],
  agentCycle: [
    ...open(),
    press('id:new-session-agent'), waitFor('label:Plan'), shows(search, false),
    press('id:new-session-agent'), waitFor('label:Build'), shows(search, false),
    press('id:new-session-agent'), waitFor('label:Plan'), shows(search, false),
    ...send('Cycle primary catalog'),
  ],
  agentLongPressRelease: [
    ...open(), waitFor('label:Build'),
    longPress('id:new-session-agent'), waitFor(search), waitFor('id:model-agent-build'),
    press('id:model-agent-build'), gone(search), waitFor('label:Build'),
    longPress('id:new-session-agent'), waitFor(search), waitFor('id:model-agent-plan'),
    back, gone(search), waitFor('label:Build'), shows('label:Plan', false),
    ...send('Long press preserves Build'),
  ],
  favoritePreservesSelection: [
    ...open(), press('id:new-session-model'),
    waitFor('id:model-favorites >> id:model-variant-fixture-gpt-model'),
    press('id:model-favorites >> id:model-variant-fixture-gpt-model'),
    press('id:model-favorites >> id:model-effort-fixture-gpt-model-low'), gone(search),
    press('id:new-session-model'),
    waitFor('id:model-recents >> id:model-favorite-fixture-claude-model'),
    press('id:model-recents >> id:model-favorite-fixture-claude-model'),
    waitFor('id:model-favorites >> id:model-favorite-fixture-claude-model'), shows(search, true),
    press('id:model-favorites >> id:model-favorite-fixture-gpt-model'),
    gone('id:model-favorites >> id:model-favorite-fixture-gpt-model'),
    waitFor('id:model-provider-group-fixture >> id:model-favorite-fixture-gpt-model'),
    press('id:model-provider-group-fixture >> id:model-favorite-fixture-gpt-model'),
    waitFor('id:model-favorites >> id:model-favorite-fixture-gpt-model'),
    shows(search, true), shows('id:model-picker-retry', false), back, gone(search),
    ...send('Favorites preserve captured selection'),
  ],
  savedStarters: [
    press('id:new-session-fixture-open'), waitFor('id:new-session-preset-explore'),
    shows('id:new-session-preset-catch-up', true), shows('id:new-session-presets-add', false),
    shows('id:new-session-presets-retry', false), shows('id:new-session-presets-search', false),
  ],
  unknownCreateRecovery: [
    ...open('id:new-session-fixture-unknown'),
    type('id:new-session-composer', 'Recover without another create'), press('id:send'),
    waitFor('id:new-session-send-preview', '{ timeout: 600 }'), value('id:new-session-composer', ''),
    shows('id:send-loading', false), waitFor('text:Establishing conversation', '{ timeout: 600 }'),
    waitFor('id:new-session-create-unknown'), value('id:new-session-composer', 'Recover without another create'),
    press('id:new-session-recovery-refresh'), waitFor('id:new-session-recovery-candidate-ses_draft_1'),
    press('id:new-session-recovery-candidate-ses_draft_1'), press('id:new-session-recovery-use'),
    waitFor('id:new-session-existing-target'), press('id:send'), waitFor('text:admitted'),
  ],
  attachmentCreateRollback: [
    ...open('id:new-session-fixture-unknown'), enabled('id:new-session-attach'),
    press('id:new-session-attach'), press('id:new-session-attach-files'), waitFor('text:fixture-note.txt'),
    enabled('id:send'), press('id:send'),
    waitFor('id:new-session-send-preview', '{ timeout: 600 }'),
    waitFor('text:Establishing conversation', '{ timeout: 600 }'),
    waitFor('id:user-attachments-bubble', '{ timeout: 600 }'),
    waitFor('id:new-session-create-unknown'), shows('id:new-session-send-preview', false),
    shows('id:new-session-remove-attachment-fixture-note.txt', true),
    value('id:new-session-composer', '[\u2003fixture-note.txt]', true),
  ],
};
