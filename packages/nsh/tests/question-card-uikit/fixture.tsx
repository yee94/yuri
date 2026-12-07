import { host, List, mount, signal, Text, View } from 'nsh';
import { QuestionCard } from '../../question-card';
import type { Row } from '../../model';

const tool = { messageID: 'msg_fixture', id: 'call_fixture' };
const several: Row = {
  id: 'frm_several', sessionID: 'ses_fixture', title: '', metadata: { kind: 'question', tool },
  fields: [
    { key: 'q0', type: 'string', title: '存储方案', description: '离线草稿要存在哪里？这会影响冷启动时间和后续的迁移成本。', options: [
      { label: 'SQLite (Recommended)', value: 'sqlite', description: '沿用现有索引库，写入有事务保证' },
      { label: '应用私有文件', value: 'file', description: '原子替换，改动最小' },
      { label: 'Keychain', value: 'keychain' },
    ] },
    { key: 'q1', type: 'multiselect', title: '覆盖范围', description: '这次需要覆盖哪些平台？', options: [
      { label: 'iOS', value: 'ios' }, { label: 'Android', value: 'android' }, { label: 'Desktop', value: 'desktop', description: 'Electron 壳同步更新' },
    ] },
    { key: 'q2', type: 'string', title: '发布节奏', description: '什么时候发布？', options: [{ label: '跟随下个 beta', value: 'beta' }, { label: '单独 OTA', value: 'ota' }] },
  ],
};
const single: Row = {
  id: 'frm_single', sessionID: 'ses_fixture', title: '', metadata: { kind: 'question', tool },
  fields: [{ key: 'q0', type: 'string', title: 'Deploy', description: 'Ship the fix to production now?', options: [{ label: 'Yes, deploy', value: 'yes' }, { label: 'Not yet', value: 'no' }] }],
};

function Fixture() {
  const pending = signal(false), log = signal(''), fail = signal(false);
  host.on('fixture.question', value => { fail.set((value as { fail?: boolean }).fail === true); });
  const scope = {
    chat: {
      replyQuestion: async (id: string, answers: string[][]) => {
        await new Promise(resolve => setTimeout(resolve, 1200));
        if (fail()) throw new Error('fixture');
        log.set(`${id} ${JSON.stringify(answers)}`);
      },
      dismissQuestion: async (id: string) => { log.set(`${id} dismissed`); },
    },
    disabled: () => pending(),
    // No Host is connected here: the countdown starts at mount and a pause request fails, which shows the retry strip.
    delegation: true,
    perform: async (work: () => Promise<void>, failure: (message: string) => void) => {
      pending.set(true);
      try { await work(); } catch (error) { failure(error instanceof Error ? error.message : ''); } finally { pending.set(false); }
    },
  };
  const rows = [several, single];
  return (
    <View class="flex-1 bg-background">
      <List class="flex-1" each={rows} keyExtractor={item => String(item.id)} contentStyle={{ paddingTop: 70, paddingBottom: 60 }}
        header={() => <Text class="px-4 pb-3 text-base text-foreground">我看了现有的草稿实现，动手之前需要你确认几件事。</Text>}
        footer={() => <Text testID="question-log" class="px-4 text-xs text-muted-foreground">{log()}</Text>}>
        {item => <View class="px-3 pb-2"><QuestionCard item={item} scope={scope} /></View>}
      </List>
    </View>
  );
}
mount(Fixture);
