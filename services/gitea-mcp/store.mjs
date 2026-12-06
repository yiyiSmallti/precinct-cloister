import { DatabaseSync } from 'node:sqlite';

process.umask(0o077);
export const db = new DatabaseSync(process.env.MCP_DB || '/state/policy.db');
db.exec(`
  PRAGMA busy_timeout=5000;
  PRAGMA secure_delete=ON;
  CREATE TABLE IF NOT EXISTS reservation (name TEXT PRIMARY KEY, actor INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS delegate (org INTEGER, actor INTEGER, PRIMARY KEY(org,actor));
  CREATE TABLE IF NOT EXISTS personal (repo INTEGER PRIMARY KEY, owner INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS team (id INTEGER PRIMARY KEY, org INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS managed_repo (id INTEGER PRIMARY KEY, org INTEGER NOT NULL);

`);
export const one = (sql, ...args) => db.prepare(sql).get(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);
