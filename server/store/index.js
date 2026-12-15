import { JsonStore } from './jsonStore.js';
import { PgStore } from './pgStore.js';

/** Pick PostgreSQL when DATABASE_URL is configured, otherwise local JSON storage. */
export async function createStore(config) {
  if (config.databaseUrl) {
    return PgStore.create({
      connectionString: config.databaseUrl,
      sslCa: config.dbCaCert,
      now: config.now,
    });
  }
  return JsonStore.create(config.dataFile, { now: config.now });
}
