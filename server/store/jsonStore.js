// File-backed store for local development and preview mode (no database configured).
// Writes are serialized in-process and atomic (temp file + rename).
import fs from 'node:fs/promises';
import path from 'node:path';

const PATCH_KEYS = new Set(['balance', 'level', 'total_mined', 'session_started_at', 'session_rate']);

function compareLeaderboard(a, b) {
  if (b.balance !== a.balance) return b.balance - a.balance;
  if (b.total_mined !== a.total_mined) return b.total_mined - a.total_mined;
  return a.telegram_id < b.telegram_id ? -1 : a.telegram_id > b.telegram_id ? 1 : 0;
}

export class JsonStore {
  static async create(filePath, options = {}) {
    const store = new JsonStore(filePath, options);
    await store.init();
    return store;
  }

  constructor(filePath, { now = () => Date.now() } = {}) {
    this.kind = 'local';
    this.filePath = filePath;
    this.now = now;
    this.data = { users: {} };
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        users: parsed && typeof parsed.users === 'object' && parsed.users !== null ? parsed.users : {},
      };
    } catch (err) {
      if (err.code === 'ENOENT') {
        this.data = { users: {} };
        return;
      }
      // Never let a corrupt preview file crash the server; keep a backup and start clean.
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      console.warn(`[store] could not read ${this.filePath} (${err.message}); backing up to ${backup}`);
      try {
        await fs.rename(this.filePath, backup);
      } catch {
        /* ignore backup failure */
      }
      this.data = { users: {} };
    }
  }

  async persist() {
    const run = async () => {
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ users: this.data.users }, null, 2), 'utf8');
      await fs.rename(tmp, this.filePath);
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => {});
    await next;
  }

  async getOrCreateUser(profile) {
    const id = String(profile.id);
    const nowIso = new Date(this.now()).toISOString();
    let row = this.data.users[id];

    if (!row) {
      row = {
        telegram_id: id,
        username: profile.username ?? null,
        first_name: profile.first_name ?? null,
        last_name: profile.last_name ?? null,
        photo_url: profile.photo_url ?? null,
        language_code: profile.language_code ?? null,
        balance: 0,
        level: 1,
        total_mined: 0,
        session_started_at: null,
        session_rate: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      this.data.users[id] = row;
      await this.persist();
      return structuredClone(row);
    }

    const profileFields = {
      username: profile.username ?? null,
      first_name: profile.first_name ?? null,
      last_name: profile.last_name ?? null,
      photo_url: profile.photo_url ?? null,
      language_code: profile.language_code ?? null,
    };
    let changed = false;
    for (const [key, value] of Object.entries(profileFields)) {
      if ((row[key] ?? null) !== value) {
        row[key] = value;
        changed = true;
      }
    }
    if (changed) {
      row.updated_at = nowIso;
      await this.persist();
    }
    return structuredClone(row);
  }

  async updateUser(telegramId, patch, guards = {}) {
    const row = this.data.users[String(telegramId)];
    if (!row) return null;

    if ('session_started_at' in guards && (row.session_started_at ?? null) !== (guards.session_started_at ?? null)) {
      return null;
    }
    if ('level' in guards && row.level !== guards.level) {
      return null;
    }

    for (const key of Object.keys(patch)) {
      if (!PATCH_KEYS.has(key)) throw new Error(`Unsupported patch field: ${key}`);
      row[key] = patch[key];
    }
    row.updated_at = new Date(this.now()).toISOString();
    await this.persist();
    return structuredClone(row);
  }

  async listLeaderboard(limit = 20) {
    return Object.values(this.data.users)
      .sort(compareLeaderboard)
      .slice(0, limit)
      .map((row) => structuredClone(row));
  }

  async getRank(telegramId) {
    const sorted = Object.values(this.data.users).sort(compareLeaderboard);
    const totalUsers = sorted.length;
    const index = sorted.findIndex((row) => row.telegram_id === String(telegramId));
    return { rank: index === -1 ? null : index + 1, totalUsers };
  }

  async close() {
    await this.writeQueue;
  }
}
