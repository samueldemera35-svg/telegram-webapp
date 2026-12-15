import fs from 'node:fs';
import { createConfig } from './config.js';
import { createStore } from './store/index.js';
import { GameService } from './gameService.js';
import { createApp } from './app.js';

// Load local .env if present (never overrides existing environment variables).
if (fs.existsSync('.env')) {
  try {
    process.loadEnvFile('.env');
  } catch (err) {
    console.warn('[config] could not load .env:', err.message);
  }
}

async function resolveBotUsername(config) {
  if (!config.botToken || config.botUsername) return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`https://api.telegram.org/bot${config.botToken}/getMe`, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) return;
    const data = await response.json();
    if (data?.ok && typeof data.result?.username === 'string') {
      config.botUsername = data.result.username;
    }
  } catch (err) {
    console.warn('[server] could not resolve bot username from Telegram:', err.name || err.message);
  }
}

async function main() {
  const config = createConfig(process.env);
  await resolveBotUsername(config);

  const store = await createStore(config);
  const service = new GameService({ store, now: config.now });
  const app = createApp({ config, store, service });

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(
      JSON.stringify({
        event: 'server_started',
        port: config.port,
        authMode: config.botToken ? 'telegram' : 'preview',
        storage: store.kind,
        botUsername: config.botUsername || null,
      })
    );
  });
  server.on('error', (err) => {
    console.error('[server] listen error:', err.message);
    process.exit(1);
  });

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    console.log(`[server] ${signal} received, shutting down`);
    server.close(async () => {
      try {
        await store.close?.();
      } catch (err) {
        console.warn('[server] store close warning:', err.message);
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[server] failed to start:', err.message);
  process.exit(1);
});
