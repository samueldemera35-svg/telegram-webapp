// PostgreSQL / Supabase store. Uses the server-managed DATABASE_URL and optional
// SUPABASE_DB_CA_CERT for strict TLS.
import pg from 'pg';

const PATCH_KEYS = new Set(['balance', 'level', 'total_mined', 'session_started_at', 'session_rate']);

function normalizeRow(row) {
  if (!row) return null;
  const iso = (value) => {
    if (value == null) return null;
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  };
  return {
    telegram_id: String(row.telegram_id),
    username: row.username ?? null,
    first_name: row.first_name ?? null,
    last_name: row.last_name ?? null,
    photo_url: row.photo_url ?? null,
    language_code: row.language_code ?? null,
    balance: Number(row.balance) || 0,
    level: Number(row.level) || 1,
    total_mined: Number(row.total_mined) || 0,
    session_started_at: iso(row.session_started_at),
    session_rate: row.session_rate == null ? null : Number(row.session_rate),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

export class PgStore {
  static async create(options) {
    const store = new PgStore(options);
    await store.probe();
    return store;
  }

  constructor({ connectionString, sslCa = null, now = () => Date.now() }) {
    let url;
    try {
      url = new URL(connectionString);
    } catch {
      throw new Error('DATABASE_URL is not a valid PostgreSQL connection URL.');
    }
    if (!/^postgres(ql)?:$/.test(url.protocol)) {
      throw new Error('DATABASE_URL must start with postgres:// or postgresql://.');
    }
    // When supplying our own CA, let the ssl options decide verification mode.
    if (sslCa) url.searchParams.delete('sslmode');

    this.kind = 'postgres';
    this.now = now;
    this.pool = new pg.Pool({
      connectionString: url.toString(),
      ...(sslCa ? { ssl: { ca: sslCa, rejectUnauthorized: true } } : {}),
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    this.pool.on('error', (err) => console.error('[pg] idle client error:', err.message));
  }

  async probe() {
    try {
      const { rows } = await this.pool.query("SELECT to_regclass('public.users') AS table_name");
      if (!rows[0]?.table_name) {
        console.warn('[store] PostgreSQL is reachable but table public.users is missing. Run supabase/schema.sql.');
      }
    } catch (err) {
      console.warn('[store] PostgreSQL is not reachable at startup (requests will retry):', err.message);
    }
  }

  async getOrCreateUser(profile) {
    const nowIso = new Date(this.now()).toISOString();
    const { rows } = await this.pool.query(
      `INSERT INTO public.users
         (telegram_id, username, first_name, last_name, photo_url, language_code, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (telegram_id) DO UPDATE SET
         username = EXCLUDED.username,
         first_name = EXCLUDED.first_name,
         last_name = EXCLUDED.last_name,
         photo_url = EXCLUDED.photo_url,
         language_code = EXCLUDED.language_code
       RETURNING *`,
      [
        profile.id,
        profile.username ?? null,
        profile.first_name ?? null,
        profile.last_name ?? null,
        profile.photo_url ?? null,
        profile.language_code ?? null,
        nowIso,
      ]
    );
    return normalizeRow(rows[0]);
  }

  async updateUser(telegramId, patch, guards = {}) {
    const setClauses = [];
    const params = [];
    let index = 1;

    for (const [key, value] of Object.entries(patch)) {
      if (!PATCH_KEYS.has(key)) throw new Error(`Unsupported patch field: ${key}`);
      setClauses.push(`${key} = $${index++}`);
      params.push(value);
    }
    setClauses.push(`updated_at = $${index++}`);
    params.push(new Date(this.now()).toISOString());

    const where = [`telegram_id = $${index++}`];
    params.push(String(telegramId));

    if ('session_started_at' in guards) {
      if (guards.session_started_at === null) {
        where.push('session_started_at IS NULL');
      } else {
        where.push(`session_started_at = $${index++}`);
        params.push(guards.session_started_at);
      }
    }
    if ('level' in guards) {
      where.push(`level = $${index++}`);
      params.push(guards.level);
    }

    const { rows } = await this.pool.query(
      `UPDATE public.users SET ${setClauses.join(', ')} WHERE ${where.join(' AND ')} RETURNING *`,
      params
    );
    return normalizeRow(rows[0] ?? null);
  }

  async listLeaderboard(limit = 20) {
    const { rows } = await this.pool.query(
      `SELECT * FROM public.users
       ORDER BY balance DESC, total_mined DESC, telegram_id ASC
       LIMIT $1`,
      [limit]
    );
    return rows.map(normalizeRow);
  }

  async getRank(telegramId) {
    const { rows } = await this.pool.query(
      `WITH me AS (
         SELECT balance, total_mined, telegram_id FROM public.users WHERE telegram_id = $1
       )
       SELECT
         (SELECT COUNT(*)::int FROM public.users) AS total_users,
         (SELECT COUNT(*)::int + 1
          FROM public.users u CROSS JOIN me
          WHERE u.balance > me.balance
             OR (u.balance = me.balance AND u.total_mined > me.total_mined)
             OR (u.balance = me.balance AND u.total_mined = me.total_mined AND u.telegram_id < me.telegram_id)
         ) AS rank`,
      [String(telegramId)]
    );
    const row = rows[0];
    if (!row) return { rank: null, totalUsers: 0 };
    return { rank: Number(row.rank) || null, totalUsers: Number(row.total_users) || 0 };
  }

  async close() {
    await this.pool.end();
  }
}
