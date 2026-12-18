import { join } from 'node:path';
import { home, ensureHome, secret, type Config } from './config.js';
import type { Storage } from './storage/index.js';
import { sqlite } from './storage/sqlite.js';
import { postgres } from './storage/postgres.js';

export const storages: Record<string, (url: string) => Promise<Storage>> = { postgres, postgresql: postgres };
export const local = () => { ensureHome(); return sqlite(join(home(), '0prompt.db')); };
export async function remote(config: Config, name: string) {
  const p = config.databases[name];
  if (!p) throw new Error(`No database profile "${name}". Add one: 0prompt db add ${name} --url-env DATABASE_URL`);
  const url = secret(p.urlEnv);
  if (!url) throw new Error(`No value for ${p.urlEnv}. Export it or run: 0prompt secret set ${p.urlEnv}`);
  const make = storages[url.split(':')[0]!];
  if (!make) throw new Error(`No storage adapter for this URL scheme`);
  return make(url);
}
export const open = (config: Config) => config.storage === 'local' ? local() : remote(config, config.storage);
