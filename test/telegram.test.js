import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyInitData, TelegramAuthError } from '../server/telegram.js';

const BOT_TOKEN = '123456:AAExampleTokenForUnitTestsOnly';
const NOW = 1_700_000_000_000;

function signInitData({ token = BOT_TOKEN, authDate = Math.floor(NOW / 1000), user, extra = {} } = {}) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify(
      user ?? {
        id: 987654321,
        first_name: 'Ada',
        last_name: 'Lovelace',
        username: 'ada_miner',
        language_code: 'en',
        photo_url: 'https://t.me/i/userpic/320/ada.jpg',
      }
    ),
    ...extra,
  });
  const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('verifyInitData accepts a validly signed payload', () => {
  const initData = signInitData();
  const result = verifyInitData(initData, BOT_TOKEN, { now: NOW });
  assert.equal(result.user.id, '987654321');
  assert.equal(result.user.username, 'ada_miner');
  assert.equal(result.user.first_name, 'Ada');
  assert.equal(result.queryId, 'AAHdF6IQAAAAAN0XohDhrOrc');
  assert.equal(result.authDate, new Date(NOW).toISOString());
});

test('verifyInitData rejects tampered user data', () => {
  const initData = signInitData();
  const params = new URLSearchParams(initData);
  const user = JSON.parse(params.get('user'));
  user.username = 'mallory';
  params.set('user', JSON.stringify(user));
  assert.throws(
    () => verifyInitData(params.toString(), BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_invalid'
  );
});

test('verifyInitData rejects a signature made with a different bot token', () => {
  const initData = signInitData({ token: '999:SomeOtherBotToken' });
  assert.throws(
    () => verifyInitData(initData, BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_invalid'
  );
});

test('verifyInitData rejects expired init data', () => {
  const initData = signInitData({ authDate: Math.floor(NOW / 1000) - 90_000 });
  assert.throws(
    () => verifyInitData(initData, BOT_TOKEN, { now: NOW, maxAgeSeconds: 3600 }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_expired'
  );
});

test('verifyInitData rejects far-future auth timestamps', () => {
  const initData = signInitData({ authDate: Math.floor(NOW / 1000) + 3600 });
  assert.throws(
    () => verifyInitData(initData, BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_invalid'
  );
});

test('verifyInitData rejects missing or malformed data', () => {
  assert.throws(
    () => verifyInitData('', BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_missing'
  );
  assert.throws(
    () => verifyInitData('user=%7B%7D&auth_date=1700000000', BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_invalid'
  );
  assert.throws(
    () => verifyInitData('hash=nothex&auth_date=1700000000', BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_invalid'
  );
});

test('verifyInitData rejects signed data without a valid user payload', () => {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(NOW / 1000)),
    user: '{"first_name":"NoId"}',
  });
  const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex'));
  assert.throws(
    () => verifyInitData(params.toString(), BOT_TOKEN, { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'init_data_invalid'
  );
});

test('verifyInitData throws when bot token is not configured', () => {
  const initData = signInitData();
  assert.throws(
    () => verifyInitData(initData, '', { now: NOW }),
    (err) => err instanceof TelegramAuthError && err.code === 'auth_not_configured'
  );
});
