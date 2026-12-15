import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../server/store/jsonStore.js';
import { PgStore } from '../server/store/pgStore.js';
import { GameService } from '../server/gameService.js';
import { createApp } from '../server/app.js';
import {
  SESSION_DURATION_MS,
  accruedForSession,
  ratePerHour,
  upgradeCost,
  roundCoins,
} from '../shared/game.js';

const BOT_TOKEN = '123456:AAExampleTokenForUnitTestsOnly';
const START = Date.UTC(2026, 0, 15, 12, 0, 0);

async function createTestServer({ botToken = null, startTime = START } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coinminer-test-'));
  const clock = { t: startTime };
  const now = () => clock.t;
  const dataFile = path.join(dir, 'db.json');
  const config = {
    port: 0,
    botToken,
    botUsername: botToken ? 'coinminer_test_bot' : null,
    maxAuthAgeSeconds: 24 * 60 * 60,
    databaseUrl: null,
    dbCaCert: null,
    dataFile,
    now,
  };
  const store = await JsonStore.create(dataFile, { now });
  const service = new GameService({ store, now });
  const app = createApp({ config, store, service });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(pathname, { method = 'GET', headers = {}, body } = {}) {
    const response = await fetch(base + pathname, { method, headers, body });
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, json, headers: response.headers };
  }

  return {
    base,
    clock,
    dir,
    dataFile,
    store,
    request,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await store.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

function signInitData({ token = BOT_TOKEN, authDate, user }) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify(user),
  });
  const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex'));
  return params.toString();
}

const PREVIEW_A = { 'X-Preview-Id': 'alice001' };
const PREVIEW_B = { 'X-Preview-Id': 'bob00002' };
const JSON_POST = { 'Content-Type': 'application/json' };

test('shared game math matches documented rules', () => {
  assert.equal(ratePerHour(1), 600);
  assert.equal(ratePerHour(2), 960);
  assert.equal(ratePerHour(20), roundCoins(600 * Math.pow(1.6, 19)));
  assert.equal(upgradeCost(1), 500);
  assert.equal(upgradeCost(2), 900);
  assert.equal(upgradeCost(20), null);
  assert.equal(accruedForSession(600, 30 * 60 * 1000), 300);
  assert.equal(accruedForSession(600, 10 * 60 * 60 * 1000), 2400); // capped at 4 hours
  assert.equal(accruedForSession(600, -5), 0);
  assert.equal(accruedForSession(600, Number.NaN), 0);
});

test('config endpoint reports preview mode and local storage without credentials', async () => {
  const app = await createTestServer();
  try {
    const { status, json } = await app.request('/api/config');
    assert.equal(status, 200);
    assert.deepEqual(json, {
      authMode: 'preview',
      botUsername: null,
      storage: 'local',
      sessionDurationMs: SESSION_DURATION_MS,
      maxLevel: 20,
    });

    const health = await app.request('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  } finally {
    await app.close();
  }
});

test('preview mode gives each browser its own fresh miner', async () => {
  const app = await createTestServer();
  try {
    const meA = await app.request('/api/me', { headers: PREVIEW_A });
    assert.equal(meA.status, 200);
    const { user, session } = meA.json.state;
    assert.equal(user.telegramId, 'preview_alice001');
    assert.equal(user.balance, 0);
    assert.equal(user.level, 1);
    assert.equal(user.ratePerHour, 600);
    assert.equal(user.nextRatePerHour, 960);
    assert.equal(user.upgradeCost, 500);
    assert.equal(user.maxLevel, 20);
    assert.equal(session, null);

    const meB = await app.request('/api/me', { headers: PREVIEW_B });
    assert.equal(meB.json.state.user.telegramId, 'preview_bob00002');
    assert.equal(meB.json.state.user.balance, 0);

    // Unknown/missing preview ids fall back to the shared demo account.
    const anon = await app.request('/api/me');
    assert.equal(anon.json.state.user.telegramId, 'preview_default');
    const invalid = await app.request('/api/me', { headers: { 'X-Preview-Id': 'bad id !!' } });
    assert.equal(invalid.json.state.user.telegramId, 'preview_default');
  } finally {
    await app.close();
  }
});

test('full mining flow is server-authoritative: start, accrue, claim, upgrade, cap', async () => {
  const app = await createTestServer();
  try {
    // Start a session.
    const started = await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(started.status, 200);
    assert.equal(started.json.state.session.active, true);
    assert.equal(started.json.state.session.ratePerHour, 600);

    // Starting a second session while one is running is rejected.
    const dup = await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'MINING_IN_PROGRESS');

    // After 30 minutes the server reports 300 accrued coins.
    app.clock.t += 30 * 60 * 1000;
    const mid = await app.request('/api/me', { headers: PREVIEW_A });
    assert.equal(mid.json.state.session.accrued, 300);
    assert.equal(mid.json.state.session.remainingMs, SESSION_DURATION_MS - 30 * 60 * 1000);
    assert.equal(mid.json.state.session.complete, false);

    // Claim credits the balance and ends the session.
    const claim = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(claim.status, 200);
    assert.equal(claim.json.claimed, 300);
    assert.equal(claim.json.state.user.balance, 300);
    assert.equal(claim.json.state.user.totalMined, 300);
    assert.equal(claim.json.state.session, null);

    // Nothing left to claim.
    const claimAgain = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(claimAgain.status, 400);
    assert.equal(claimAgain.json.error.code, 'NO_ACTIVE_SESSION');

    // Second session: 15 minutes -> 150 coins -> balance 450 (still short of the 500 upgrade).
    await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    app.clock.t += 15 * 60 * 1000;
    const claim2 = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(claim2.json.claimed, 150);
    assert.equal(claim2.json.state.user.balance, 450);

    const poor = await app.request('/api/upgrade', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(poor.status, 400);
    assert.equal(poor.json.error.code, 'INSUFFICIENT_COINS');
    assert.equal(poor.json.error.cost, 500);
    assert.equal(poor.json.error.missing, 50);
    assert.equal(poor.json.error.balance, 450);

    // Third session runs for 2 hours while the rig is still level 1 -> 1200 coins.
    await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    app.clock.t += 2 * 60 * 60 * 1000;
    const claim3 = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(claim3.json.claimed, 1200);
    assert.equal(claim3.json.state.user.balance, 1650);

    // Upgrade succeeds: level 2, 960/hr, balance 1150.
    const upgrade = await app.request('/api/upgrade', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(upgrade.status, 200);
    assert.equal(upgrade.json.level, 2);
    assert.equal(upgrade.json.spent, 500);
    assert.equal(upgrade.json.state.user.level, 2);
    assert.equal(upgrade.json.state.user.balance, 1150);
    assert.equal(upgrade.json.state.user.ratePerHour, 960);
    assert.equal(upgrade.json.state.user.nextRatePerHour, 1536);
    assert.equal(upgrade.json.state.user.upgradeCost, 900);

    // New session uses the new rate (960/hr): 5 hours elapsed is capped at 4 hours -> 3840 coins.
    const started2 = await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(started2.json.state.session.ratePerHour, 960);

    app.clock.t += 5 * 60 * 60 * 1000;
    const capped = await app.request('/api/me', { headers: PREVIEW_A });
    assert.equal(capped.json.state.session.accrued, 3840);
    assert.equal(capped.json.state.session.complete, true);
    assert.equal(capped.json.state.session.remainingMs, 0);
    assert.equal(capped.json.state.session.elapsedMs, SESSION_DURATION_MS);

    const claimAfterCap = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(claimAfterCap.json.claimed, 3840);
    assert.equal(claimAfterCap.json.state.user.balance, 4990);
    assert.equal(claimAfterCap.json.state.user.totalMined, 5490);

    // Completed session blocks a new one until claimed.
    await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    app.clock.t += SESSION_DURATION_MS + 60_000;
    const blockedStart = await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(blockedStart.status, 409);
    assert.equal(blockedStart.json.error.code, 'CLAIM_REQUIRED');
  } finally {
    await app.close();
  }
});

test('claiming immediately after starting cannot mint free coins', async () => {
  const app = await createTestServer();
  try {
    await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    app.clock.t += 0;
    const early = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(early.status, 400);
    assert.equal(early.json.error.code, 'NOTHING_TO_CLAIM');

    // One second later some coins have accrued and can be claimed.
    app.clock.t += 1000;
    const claim = await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    assert.equal(claim.status, 200);
    assert.equal(claim.json.claimed, roundCoins(600 / 3600));
  } finally {
    await app.close();
  }
});

test('concurrent claim requests credit coins exactly once', async () => {
  const app = await createTestServer();
  try {
    await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    app.clock.t += 30 * 60 * 1000;
    const results = await Promise.all([
      app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' }),
      app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' }),
      app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' }),
    ]);
    const successes = results.filter((r) => r.status === 200);
    assert.equal(successes.length, 1);
    assert.equal(successes[0].json.claimed, 300);
    assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 400 || r.status === 409));

    const me = await app.request('/api/me', { headers: PREVIEW_A });
    assert.equal(me.json.state.user.balance, 300);
    assert.equal(me.json.state.user.totalMined, 300);
  } finally {
    await app.close();
  }
});

test('leaderboard ranks by balance and reports the caller position', async () => {
  const app = await createTestServer();
  try {
    await app.request('/api/me', { headers: PREVIEW_A });
    await app.request('/api/me', { headers: PREVIEW_B });
    await app.store.updateUser('preview_alice001', { balance: 100.5, total_mined: 100.5, level: 1 });
    await app.store.updateUser('preview_bob00002', { balance: 1200.25, total_mined: 1300, level: 3 });

    const board = await app.request('/api/leaderboard', { headers: PREVIEW_A });
    assert.equal(board.status, 200);
    assert.equal(board.json.leaders.length, 2);
    assert.equal(board.json.leaders[0].telegramId, 'preview_bob00002');
    assert.equal(board.json.leaders[0].rank, 1);
    assert.equal(board.json.leaders[0].balance, 1200.25);
    assert.equal(board.json.leaders[0].isMe, false);
    assert.equal(board.json.leaders[1].telegramId, 'preview_alice001');
    assert.equal(board.json.leaders[1].rank, 2);
    assert.equal(board.json.leaders[1].isMe, true);
    assert.equal(board.json.leaders[1].name, 'Miner ALICE0');
    assert.equal(board.json.me.rank, 2);
    assert.equal(board.json.me.totalUsers, 2);
    assert.equal(board.json.me.balance, 100.5);
  } finally {
    await app.close();
  }
});

test('JSON persistence survives a store restart', async () => {
  const app = await createTestServer();
  try {
    await app.request('/api/mining/start', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });
    app.clock.t += 30 * 60 * 1000;
    await app.request('/api/mining/claim', { method: 'POST', headers: { ...PREVIEW_A, ...JSON_POST }, body: '{}' });

    const reloaded = await JsonStore.create(app.dataFile, { now: () => app.clock.t });
    const state = await new GameService({ store: reloaded, now: () => app.clock.t }).getState({
      id: 'preview_alice001',
    });
    assert.equal(state.user.balance, 300);
    assert.equal(state.user.totalMined, 300);
    await reloaded.close();
  } finally {
    await app.close();
  }
});

test('request hardening: JSON content type required, bad JSON rejected, API 404 JSON', async () => {
  const app = await createTestServer();
  try {
    const noType = await app.request('/api/mining/start', { method: 'POST', headers: PREVIEW_A, body: '{}' });
    assert.equal(noType.status, 415);
    assert.equal(noType.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    const formPost = await app.request('/api/mining/start', {
      method: 'POST',
      headers: { ...PREVIEW_A, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'x=1',
    });
    assert.equal(formPost.status, 415);

    const badJson = await app.request('/api/upgrade', {
      method: 'POST',
      headers: { ...PREVIEW_A, 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error.code, 'INVALID_JSON');

    const tooBig = await app.request('/api/upgrade', {
      method: 'POST',
      headers: { ...PREVIEW_A, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(20_000) }),
    });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.error.code, 'PAYLOAD_TOO_LARGE');

    const missing = await app.request('/api/nope', { headers: PREVIEW_A });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'NOT_FOUND');

    // No session was created by any of the rejected writes.
    const me = await app.request('/api/me', { headers: PREVIEW_A });
    assert.equal(me.json.state.session, null);
  } finally {
    await app.close();
  }
});

test('database errors are mapped to clear, non-leaking API responses', async () => {
  const fakeStore = {
    kind: 'postgres',
    async getOrCreateUser() {
      const err = new Error('relation "public.users" does not exist');
      err.code = '42P01';
      throw err;
    },
  };
  const config = {
    port: 0,
    botToken: null,
    botUsername: null,
    maxAuthAgeSeconds: 86_400,
    databaseUrl: null,
    dbCaCert: null,
    dataFile: ':memory:',
    now: () => START,
  };
  const app = createApp({ config, store: fakeStore, service: new GameService({ store: fakeStore, now: () => START }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${base}/api/me`, { headers: PREVIEW_A });
    assert.equal(response.status, 503);
    const json = await response.json();
    assert.equal(json.error.code, 'DB_SCHEMA_MISSING');
    assert.ok(
      !/relation|public\.users|42P01|postgres/i.test(json.error.message) &&
        !/stack|prisma|node_modules/i.test(json.error.message),
      'message must not leak internals'
    );
    assert.match(json.error.message, /schema\.sql/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PgStore validates DATABASE_URL without echoing the value', () => {
  assert.throws(
    () => new PgStore({ connectionString: 'not a url postgres://user:secret@host/db' }),
    (err) => /not a valid PostgreSQL connection URL/.test(err.message) && !/secret/.test(err.message)
  );
  assert.throws(
    () => new PgStore({ connectionString: 'mysql://user:pass@host/db' }),
    (err) => /must start with postgres/.test(err.message)
  );
});

test('Telegram auth mode: rejects missing, invalid and expired initData', async () => {
  const app = await createTestServer({ botToken: BOT_TOKEN });
  try {
    const cfg = await app.request('/api/config');
    assert.equal(cfg.json.authMode, 'telegram');
    assert.equal(cfg.json.botUsername, 'coinminer_test_bot');

    // Preview header must not grant access when Telegram auth is enabled.
    const noAuth = await app.request('/api/me', { headers: PREVIEW_A });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.error.code, 'INIT_DATA_MISSING');

    const garbage = await app.request('/api/me', { headers: { 'X-Telegram-Init-Data': 'user=abc&hash=deadbeef' } });
    assert.equal(garbage.status, 401);
    assert.equal(garbage.json.error.code, 'INIT_DATA_INVALID');

    const nowSec = Math.floor(app.clock.t / 1000);
    const user = { id: 424242, first_name: 'Grace', username: 'grace_miner' };
    const expired = signInitData({ authDate: nowSec - 25 * 60 * 60, user });
    const expiredRes = await app.request('/api/me', { headers: { 'X-Telegram-Init-Data': expired } });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.json.error.code, 'INIT_DATA_EXPIRED');

    const wrongToken = signInitData({ token: '000:wrong', authDate: nowSec, user });
    const wrongRes = await app.request('/api/me', { headers: { 'X-Telegram-Init-Data': wrongToken } });
    assert.equal(wrongRes.status, 401);
    assert.equal(wrongRes.json.error.code, 'INIT_DATA_INVALID');

    // Nothing was created for unauthenticated callers.
    const leaderRows = await app.store.listLeaderboard(10);
    assert.equal(leaderRows.length, 0);
  } finally {
    await app.close();
  }
});

test('Telegram auth mode: signed initData signs in a miner and refuses tampering', async () => {
  const app = await createTestServer({ botToken: BOT_TOKEN });
  try {
    const nowSec = Math.floor(app.clock.t / 1000);
    const user = { id: 424242, first_name: 'Grace', last_name: 'Hopper', username: 'grace_miner', photo_url: 'https://t.me/i/userpic/320/grace.jpg' };
    const initData = signInitData({ authDate: nowSec, user });
    const headers = { 'X-Telegram-Init-Data': initData };

    const me = await app.request('/api/me', { headers });
    assert.equal(me.status, 200);
    assert.equal(me.json.state.user.telegramId, '424242');
    assert.equal(me.json.state.user.firstName, 'Grace');
    assert.equal(me.json.state.user.username, 'grace_miner');
    assert.equal(me.json.state.user.photoUrl, 'https://t.me/i/userpic/320/grace.jpg');
    assert.equal(me.json.state.user.balance, 0);

    const started = await app.request('/api/mining/start', { method: 'POST', headers: { ...headers, ...JSON_POST }, body: '{}' });
    assert.equal(started.status, 200);

    app.clock.t += 60 * 60 * 1000;
    const claim = await app.request('/api/mining/claim', { method: 'POST', headers: { ...headers, ...JSON_POST }, body: '{}' });
    assert.equal(claim.status, 200);
    assert.equal(claim.json.claimed, 600);
    assert.equal(claim.json.state.user.balance, 600);

    // A tampered initData payload cannot impersonate another user.
    const tamperedParams = new URLSearchParams(initData);
    tamperedParams.set('user', JSON.stringify({ ...user, id: 999999, username: 'mallory' }));
    const tampered = await app.request('/api/me', { headers: { 'X-Telegram-Init-Data': tamperedParams.toString() } });
    assert.equal(tampered.status, 401);
    assert.equal(tampered.json.error.code, 'INIT_DATA_INVALID');

    // A different genuine Telegram user gets their own separate account.
    const otherInit = signInitData({ authDate: nowSec, user: { id: 555, first_name: 'Linus' } });
    const otherMe = await app.request('/api/me', { headers: { 'X-Telegram-Init-Data': otherInit } });
    assert.equal(otherMe.status, 200);
    assert.equal(otherMe.json.state.user.telegramId, '555');
    assert.equal(otherMe.json.state.user.balance, 0);

    const board = await app.request('/api/leaderboard', { headers });
    assert.equal(board.json.leaders.length, 2);
    assert.equal(board.json.leaders[0].telegramId, '424242');
    assert.equal(board.json.leaders[0].isMe, true);
    assert.equal(board.json.me.rank, 1);
    assert.equal(board.json.me.totalUsers, 2);
  } finally {
    await app.close();
  }
});
