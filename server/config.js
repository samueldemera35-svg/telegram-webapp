import path from 'node:path';

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizePem(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  // Environment stores often keep PEM newlines escaped as literal "\n".
  return text.replace(/\\n/g, '\n');
}

/**
 * Build runtime configuration from environment variables.
 * Every value has a safe default so the app runs locally in preview mode.
 */
export function createConfig(env = process.env) {
  const parsedPort = Number.parseInt(env.PORT ?? '3000', 10);
  const botToken = String(env.TELEGRAM_BOT_TOKEN ?? '').trim() || null;
  const botUsername =
    String(env.TELEGRAM_BOT_USERNAME ?? '')
      .trim()
      .replace(/^@/, '') || null;
  const databaseUrl = String(env.DATABASE_URL ?? '').trim() || null;

  return {
    port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000,
    botToken,
    botUsername,
    maxAuthAgeSeconds: parsePositiveInt(env.TELEGRAM_AUTH_MAX_AGE_SECONDS, 24 * 60 * 60),
    databaseUrl,
    dbCaCert: normalizePem(env.SUPABASE_DB_CA_CERT ?? env.DATABASE_CA_CERT),
    dataFile: path.resolve(env.DATA_FILE || 'data/local-db.json'),
    now: () => Date.now(),
  };
}
