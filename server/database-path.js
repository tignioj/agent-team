import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export const databasePath = process.env.DB_PATH || 'data/team.sqlite';

export function ensurePrivateFile(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

if (databasePath !== ':memory:') ensurePrivateFile(databasePath);
