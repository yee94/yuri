import { expect, open, test } from 'nsh/test';

test('enabled send and stop taps make one pulse each, typing and disabled buttons stay silent', async () => {
  let pulses = 0;
  const app = await open('../composer-send-test-app.tsx', {
    platform: 'ios', modules: { 'nsh/mobile': { 'Haptics.selection': () => { pulses++; } } },
  });
  try {
    await expect(app.press('id:send')).rejects.toMatchObject({ code: 'ERR_NSH_TEST_DISABLED' });
    await app.type('id:send-fixture-draft', 'Draft');
    expect(pulses).toBe(0);
    await app.press('id:send');
    await app.waitUntil(() => pulses === 1);
    await expect(app.press('id:send')).rejects.toMatchObject({ code: 'ERR_NSH_TEST_DISABLED' });
    await app.press('id:send-fixture-complete');
    await app.press('id:send-fixture-busy');
    expect(pulses).toBe(1);
    await app.press('id:stop');
    await app.waitUntil(() => pulses === 2);
  } finally {
    app.dispose();
  }
});
