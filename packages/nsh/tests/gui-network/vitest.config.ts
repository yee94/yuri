import nsh from '../../vitest.config.ts';

export default {
  ...nsh,
  test: { ...nsh.test, include: ['packages/nsh/tests/gui-network/gateway.test.ts'] },
};
