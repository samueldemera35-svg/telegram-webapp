// Authoritative mining game logic. All coin math happens here on the server.
import {
  SESSION_DURATION_MS,
  MAX_LEVEL,
  accruedForSession,
  ratePerHour,
  roundCoins,
  upgradeCost,
  formatCoins,
} from '../shared/game.js';

export class GameError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'GameError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** In-process per-user mutex so read-modify-write operations never interleave. */
export function createKeyedLock() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const prev = tails.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    tails.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

export function displayName(user) {
  const first = String(user.first_name ?? '').trim();
  if (first) return first;
  if (user.username) return `@${user.username}`;
  return `Miner ${String(user.telegram_id).slice(-4)}`;
}

/** Serialize the authoritative user + active session into the API state shape. */
export function buildState(user, nowMs) {
  const level = Number(user.level) || 1;
  const balance = roundCoins(user.balance);
  const totalMined = roundCoins(user.total_mined);

  let session = null;
  if (user.session_started_at) {
    const startedMs = Date.parse(user.session_started_at);
    if (Number.isFinite(startedMs)) {
      const rate = Number(user.session_rate) > 0 ? Number(user.session_rate) : ratePerHour(level);
      const elapsedMs = Math.max(0, nowMs - startedMs);
      session = {
        active: true,
        startedAt: startedMs,
        ratePerHour: rate,
        durationMs: SESSION_DURATION_MS,
        elapsedMs: Math.min(elapsedMs, SESSION_DURATION_MS),
        remainingMs: Math.max(0, SESSION_DURATION_MS - elapsedMs),
        accrued: accruedForSession(rate, elapsedMs, SESSION_DURATION_MS),
        complete: elapsedMs >= SESSION_DURATION_MS,
      };
    }
  }

  return {
    serverTime: nowMs,
    user: {
      telegramId: String(user.telegram_id),
      username: user.username ?? null,
      firstName: user.first_name ?? null,
      photoUrl: user.photo_url ?? null,
      balance,
      level,
      ratePerHour: ratePerHour(level),
      nextRatePerHour: level < MAX_LEVEL ? ratePerHour(level + 1) : null,
      upgradeCost: upgradeCost(level),
      maxLevel: MAX_LEVEL,
      totalMined,
    },
    session,
  };
}

export class GameService {
  constructor({ store, now = () => Date.now(), withLock = createKeyedLock() }) {
    this.store = store;
    this.now = now;
    this.withLock = withLock;
  }

  async getState(profile) {
    const user = await this.store.getOrCreateUser(profile);
    return buildState(user, this.now());
  }

  async startMining(profile) {
    return this.withLock(profile.id, async () => {
      const user = await this.store.getOrCreateUser(profile);
      const nowMs = this.now();

      if (user.session_started_at) {
        const elapsedMs = nowMs - Date.parse(user.session_started_at);
        if (Number.isFinite(elapsedMs) && elapsedMs >= SESSION_DURATION_MS) {
          throw new GameError(409, 'CLAIM_REQUIRED', 'Your previous session is complete. Claim your rewards first.');
        }
        throw new GameError(409, 'MINING_IN_PROGRESS', 'A mining session is already running.');
      }

      const startedAt = new Date(nowMs).toISOString();
      const updated = await this.store.updateUser(
        user.telegram_id,
        {
          session_started_at: startedAt,
          session_rate: ratePerHour(user.level),
        },
        { session_started_at: null }
      );
      if (!updated) throw new GameError(409, 'CONFLICT', 'Mining state changed. Please try again.');
      return buildState(updated, this.now());
    });
  }

  async claimMining(profile) {
    return this.withLock(profile.id, async () => {
      const user = await this.store.getOrCreateUser(profile);
      if (!user.session_started_at) {
        throw new GameError(400, 'NO_ACTIVE_SESSION', 'There is no active mining session to claim.');
      }

      const nowMs = this.now();
      const elapsedMs = nowMs - Date.parse(user.session_started_at);
      const rate = Number(user.session_rate) > 0 ? Number(user.session_rate) : ratePerHour(user.level);
      const claimed = accruedForSession(rate, elapsedMs, SESSION_DURATION_MS);
      if (!(claimed > 0)) {
        throw new GameError(400, 'NOTHING_TO_CLAIM', 'Let your miner run for a moment before claiming.');
      }

      const updated = await this.store.updateUser(
        user.telegram_id,
        {
          session_started_at: null,
          session_rate: null,
          balance: roundCoins(Number(user.balance) + claimed),
          total_mined: roundCoins(Number(user.total_mined) + claimed),
        },
        { session_started_at: user.session_started_at }
      );
      if (!updated) throw new GameError(409, 'CONFLICT', 'Mining state changed. Please try again.');
      return { state: buildState(updated, this.now()), claimed };
    });
  }

  async upgrade(profile) {
    return this.withLock(profile.id, async () => {
      const user = await this.store.getOrCreateUser(profile);
      const cost = upgradeCost(user.level);
      if (cost == null) {
        throw new GameError(400, 'MAX_LEVEL', 'Your mining rig is already at the maximum level.');
      }

      const balance = Number(user.balance);
      if (balance < cost - 1e-9) {
        const missing = roundCoins(cost - balance);
        throw new GameError(400, 'INSUFFICIENT_COINS', `You need ${formatCoins(missing)} more coins to upgrade.`, {
          cost,
          balance: roundCoins(balance),
          missing,
        });
      }

      const updated = await this.store.updateUser(
        user.telegram_id,
        {
          level: user.level + 1,
          balance: roundCoins(balance - cost),
        },
        { level: user.level }
      );
      if (!updated) throw new GameError(409, 'CONFLICT', 'Mining state changed. Please try again.');
      return { state: buildState(updated, this.now()), spent: cost, level: updated.level };
    });
  }

  async getLeaderboard(profile, limit = 20) {
    const me = await this.store.getOrCreateUser(profile);
    const [rows, rankInfo] = await Promise.all([
      this.store.listLeaderboard(limit),
      typeof this.store.getRank === 'function'
        ? this.store.getRank(me.telegram_id)
        : Promise.resolve({ rank: null, totalUsers: null }),
    ]);

    const leaders = rows.map((row, index) => ({
      rank: index + 1,
      telegramId: row.telegram_id,
      name: displayName(row),
      username: row.username,
      level: row.level,
      balance: roundCoins(row.balance),
      totalMined: roundCoins(row.total_mined),
      isMe: row.telegram_id === me.telegram_id,
    }));

    return {
      leaders,
      me: {
        rank: rankInfo?.rank ?? null,
        totalUsers: rankInfo?.totalUsers ?? rows.length,
        balance: roundCoins(me.balance),
        level: me.level,
      },
    };
  }
}
