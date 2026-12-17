import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

function withFriendId(t: test.TestContext, value: string | undefined) {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  process.env = {
    ...saved,
    RENPHO_EMAIL: 'test@example.invalid',
    RENPHO_PASSWORD: 'fixture-password',
  };
  if (value === undefined) delete process.env.RENPHO_FRIEND_ID;
  else process.env.RENPHO_FRIEND_ID = value;
}

for (const value of [undefined, '', '   ']) {
  test(`RENPHO_FRIEND_ID=${JSON.stringify(value)} keeps account mode`, (t) => {
    withFriendId(t, value);
    assert.equal('friendId' in loadConfig(), false);
  });
}

for (const [value, expected] of [
  ['auto', 'auto'],
  [' AUTO ', 'auto'],
  ['Auto', 'auto'],
  ['9223372036854775805', '9223372036854775805'],
] as const) {
  test(`RENPHO_FRIEND_ID=${JSON.stringify(value)} selects ${expected}`, (t) => {
    withFriendId(t, value);
    assert.equal(loadConfig().friendId, expected);
  });
}

for (const value of ['0', '-1', '12a', 'automatic', '1.5']) {
  test(`RENPHO_FRIEND_ID=${JSON.stringify(value)} is rejected`, (t) => {
    withFriendId(t, value);
    assert.throws(() => loadConfig(), /RENPHO_FRIEND_ID/);
  });
}
