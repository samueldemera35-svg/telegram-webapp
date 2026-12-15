import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyInitData, TelegramAuthError } from './telegram.js';
import { GameError } from './gameService.js';
import { MAX_LEVEL, SESSION_DURATION_MS } from '../shared/game.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const SHARED_DIR = path.resolve(__dirname, '..', 'shared');

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self' https://telegram.org https://*.telegram.org",
].join('; ');

const PROFILE_LIMITS = { username: 64, first_name: 128, last_name: 128, photo_url: 512, language_code: 16 };

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** Normalize a verified Telegram user into a storage profile. */
export function toProfile(user) {
  return {
    id: String(user.id),
    username: cleanText(user.username, PROFILE_LIMITS.username),
    first_name: cleanText(user.first_name, PROFILE_LIMITS.first_name),
    last_name: cleanText(user.last_name, PROFILE_LIMITS.last_name),
    photo_url: cleanText(user.photo_url, PROFILE_LIMITS.photo_url),
    language_code: cleanText(user.language_code, PROFILE_LIMITS.language_code),
  };
}

/** Preview identity used when TELEGRAM_BOT_TOKEN is not configured. */
export function buildPreviewProfile(rawId) {
  const id = typeof rawId === 'string' && /^[a-z0-9]{6,32}$/i.test(rawId) ? rawId.toLowerCase() : 'default';
  const suffix = id === 'default' ? 'demo' : id.slice(0, 6);
  return {
    id: `preview_${id}`,
    username: `miner_${suffix}`,
    first_name: `Miner ${suffix.toUpperCase()}`,
    last_name: null,
    photo_url: null,
    language_code: 'en',
  };
}

function mapStorageError(err) {
  const code = err?.code;
  const message = String(err?.message ?? '');
  if (
    code === '42P01' ||
    code === '42703' ||
    /relation "public\.users" does not exist/i.test(message) ||
    /column .* does not exist/i.test(message)
  ) {
    return {
      status: 503,
      code: 'DB_SCHEMA_MISSING',
      message: 'The database table is not ready. Run supabase/schema.sql and try again.',
    };
  }
  if (code === '28P01' || code === '28000' || /password authentication failed/i.test(message)) {
    return {
      status: 503,
      code: 'DB_AUTH_FAILED',
      message: 'The database rejected the connection. Check DATABASE_URL in Settings.',
    };
  }
  if (code === '3D000') {
    return { status: 503, code: 'DB_NOT_FOUND', message: 'The configured database does not exist.' };
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', '57P01', '57P02', '57P03', '08006', '08001', '08004'].includes(code)) {
    return {
      status: 503,
      code: 'DB_UNAVAILABLE',
      message: 'The database is temporarily unavailable. Please try again shortly.',
    };
  }
  return null;
}

/**
 * Create the Express app. `config.now` and `store` are injectable for tests.
 */
export function createApp({ config, store, service }) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', CSP);
    next();
  });

  app.use(express.json({ limit: '16kb' }));

  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Requiring a JSON content type on writes blocks simple cross-site form posts.
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.is('application/json')) {
      return res.status(415).json({
        error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Send requests as application/json.' },
      });
    }
    return next();
  });

  const requireUser = (req, res, next) => {
    try {
      if (config.botToken) {
        const initData = req.get('X-Telegram-Init-Data') || '';
        try {
          const verified = verifyInitData(initData, config.botToken, {
            maxAgeSeconds: config.maxAuthAgeSeconds,
            now: config.now(),
          });
          req.profile = toProfile(verified.user);
        } catch (err) {
          if (err instanceof TelegramAuthError) {
            return res.status(401).json({
              error: { code: err.code.toUpperCase(), message: err.message },
            });
          }
          throw err;
        }
      } else {
        // Preview mode: each browser gets its own local demo miner.
        req.profile = buildPreviewProfile(req.get('X-Preview-Id'));
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };

  app.get('/api/health', (req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/config', (req, res) => {
    res.json({
      authMode: config.botToken ? 'telegram' : 'preview',
      botUsername: config.botUsername || null,
      storage: store.kind,
      sessionDurationMs: SESSION_DURATION_MS,
      maxLevel: MAX_LEVEL,
    });
  });

  app.get(
    '/api/me',
    requireUser,
    asyncRoute(async (req, res) => {
      const state = await service.getState(req.profile);
      res.json({ state });
    })
  );

  app.post(
    '/api/mining/start',
    requireUser,
    asyncRoute(async (req, res) => {
      const state = await service.startMining(req.profile);
      res.json({ state });
    })
  );

  app.post(
    '/api/mining/claim',
    requireUser,
    asyncRoute(async (req, res) => {
      const { state, claimed } = await service.claimMining(req.profile);
      res.json({ state, claimed });
    })
  );

  app.post(
    '/api/upgrade',
    requireUser,
    asyncRoute(async (req, res) => {
      const { state, spent, level } = await service.upgrade(req.profile);
      res.json({ state, spent, level });
    })
  );

  app.get(
    '/api/leaderboard',
    requireUser,
    asyncRoute(async (req, res) => {
      const data = await service.getLeaderboard(req.profile);
      res.json(data);
    })
  );

  app.use('/api', (req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API endpoint not found.' } });
  });

  app.use('/shared', express.static(SHARED_DIR));
  app.use(express.static(PUBLIC_DIR));

  // Error handler
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);

    if (err instanceof GameError) {
      return res.status(err.status).json({
        error: { code: err.code, message: err.message, ...err.details },
      });
    }
    if (err instanceof TelegramAuthError) {
      return res.status(401).json({ error: { code: err.code.toUpperCase(), message: err.message } });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request is too large.' } });
    }

    const mapped = mapStorageError(err);
    if (mapped) {
      console.error(`[api] storage error (${err.code ?? 'unknown'}): ${err.message}`);
      return res.status(mapped.status).json({ error: { code: mapped.code, message: mapped.message } });
    }

    console.error('[api] unexpected error:', err);
    return res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
    });
  });

  return app;
}
