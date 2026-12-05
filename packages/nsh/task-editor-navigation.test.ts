import { describe, expect, it } from 'vitest';
import { bot, featureFixture, settle } from './tests/features-fixture';

// BotEditor no longer exposes an onNavigation seam; native Back reaches it through NavPage popOnBack/onBackPress.
type Page = { props: { popOnBack?: boolean; popOnSwipe?: boolean; onBackPress: () => void } };

describe('Bot owner navigation callback seam (no engine)', () => {
  it('uses the same dirty confirmation, cancel retains draft, concurrent discard invokes callback only once', async () => {
    const f = featureFixture({ bot });
    const root = f.element('bot'); await settle();
    const page = root as unknown as Page;
    (f.find(root, node => node.props.testID === 'features-bot-name').props.onChange as (event: { value: string }) => void)({ value: 'Unsaved bot' });
    page.props.onBackPress(); await settle();
    expect(f.dialogs).toHaveLength(1); expect(f.done()).toBe(0);
    f.setAnswer('discard');
    page.props.onBackPress();
    page.props.onBackPress();
    await settle();
    expect(f.dialogs).toHaveLength(2); expect(f.done()).toBe(1);
    f.unmount();
  });
  it('pristine leaves immediately; default callback remains onDone; stale confirmation does not navigate', async () => {
    const f = featureFixture({ bot });
    const root = f.element('bot'); await settle();
    const page = root as unknown as Page;
    expect(page.props.popOnBack).toBe(true); expect(page.props.popOnSwipe).toBe(true);
    page.props.onBackPress(); await settle();
    expect(f.dialogs).toHaveLength(0); expect(f.done()).toBe(0);
    (f.find(root, node => node.props.testID === 'features-bot-name').props.onChange as (event: { value: string }) => void)({ value: 'Dirty' });
    f.setAnswer('discard'); page.props.onBackPress(); f.changeHost(); await settle();
    expect(f.dialogs).toHaveLength(1); expect(f.done()).toBe(0); f.unmount();
  });
});
