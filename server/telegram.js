// Server-side verification of Telegram Mini App initData.
// Algorithm: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
import crypto from 'node:crypto';

export class TelegramAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TelegramAuthError';
    this.code = code;
  }
}

/**
 * Verify a Telegram WebApp initData string and return the authenticated user.
 * Throws TelegramAuthError when the data is missing, tampered with, or expired.
 *
 * @param {string} initData Raw initData string from Telegram.WebApp.initData
 * @param {string} botToken BotFather bot token (secret, server-side only)
 * @param {{ maxAgeSeconds?: number, now?: number }} [options]
 */
export function verifyInitData(initData, botToken, options = {}) {
  const maxAgeSeconds = options.maxAgeSeconds ?? 24 * 60 * 60;
  const nowMs = options.now ?? Date.now();

  if (typeof botToken !== 'string' || botToken.length === 0) {
    throw new TelegramAuthError('auth_not_configured', 'Telegram bot token is not configured.');
  }
  if (typeof initData !== 'string' || initData.length === 0) {
    throw new TelegramAuthError('init_data_missing', 'Telegram login data is missing. Open this app from Telegram.');
  }
  if (initData.length > 8192) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login data is invalid.');
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login data has no valid signature.');
  }

  const entries = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([key, value]) => `${key}=${value}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  const expected = Buffer.from(hash.toLowerCase(), 'hex');

  if (expected.length !== computed.length || !crypto.timingSafeEqual(expected, computed)) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login could not be verified.');
  }

  const authDateRaw = params.get('auth_date');
  if (!authDateRaw || !/^\d+$/.test(authDateRaw)) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login timestamp is missing.');
  }
  const authDateMs = Number(authDateRaw) * 1000;
  if (!Number.isFinite(authDateMs)) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login timestamp is invalid.');
  }
  if (nowMs - authDateMs > maxAgeSeconds * 1000) {
    throw new TelegramAuthError('init_data_expired', 'Telegram login expired. Close and reopen the app from Telegram.');
  }
  if (authDateMs - nowMs > 5 * 60 * 1000) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login timestamp is invalid.');
  }

  let user;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    user = null;
  }
  if (!user || typeof user !== 'object' || user.id == null || !/^-?\d+$/.test(String(user.id))) {
    throw new TelegramAuthError('init_data_invalid', 'Telegram login data does not include a user.');
  }

  return {
    authDate: new Date(authDateMs).toISOString(),
    queryId: params.get('query_id') || null,
    user: {
      id: String(user.id),
      username: typeof user.username === 'string' ? user.username : null,
      first_name: typeof user.first_name === 'string' ? user.first_name : null,
      last_name: typeof user.last_name === 'string' ? user.last_name : null,
      photo_url: typeof user.photo_url === 'string' ? user.photo_url : null,
      language_code: typeof user.language_code === 'string' ? user.language_code : null,
    },
  };
}
