import assert from 'node:assert/strict';
import test from 'node:test';
import { INIT_TOKEN_ENV, parseInitArgs, resolveInitToken } from './init.js';

const neverRead = async (): Promise<string> => {
  throw new Error('stdin must not be read');
};

test('init parses --token-stdin alongside the existing options', () => {
  assert.deepEqual(parseInitArgs(['--token-stdin', '--api-url', 'https://example.test', '--no-autostart']), {
    tokenStdin: true,
    apiUrl: 'https://example.test',
    noAutostart: true,
  });
});

test('init takes the token from stdin when --token-stdin is given', async () => {
  const token = await resolveInitToken({ tokenStdin: true }, { env: {}, readStdin: async () => 'daemon_from_stdin\n' });

  assert.equal(token, 'daemon_from_stdin');
});

test('init takes the token from the environment when no flag names one', async () => {
  const token = await resolveInitToken(
    { tokenStdin: false },
    { env: { [INIT_TOKEN_ENV]: ' daemon_from_env ' }, readStdin: neverRead },
  );

  assert.equal(token, 'daemon_from_env');
});

// 파이프가 열린 채 시작된 스크립트에서 입력을 기다리며 멈추지 않도록, 요청이 없으면 읽지 않는다.
test('init never reads stdin unless --token-stdin asks for it', async () => {
  const token = await resolveInitToken({ tokenStdin: false }, { env: {}, readStdin: neverRead });

  assert.equal(token, null);
});

test('init prefers --token over stdin and the environment', async () => {
  const token = await resolveInitToken(
    { token: 'daemon_from_flag', tokenStdin: true },
    { env: { [INIT_TOKEN_ENV]: 'daemon_from_env' }, readStdin: neverRead },
  );

  assert.equal(token, 'daemon_from_flag');
});

test('init falls back to the environment when stdin is empty', async () => {
  const token = await resolveInitToken(
    { tokenStdin: true },
    { env: { [INIT_TOKEN_ENV]: 'daemon_from_env' }, readStdin: async () => '  \n' },
  );

  assert.equal(token, 'daemon_from_env');
});

test('init reports no token when every source is empty', async () => {
  assert.equal(await resolveInitToken({ tokenStdin: true }, { env: {}, readStdin: async () => '' }), null);
});
