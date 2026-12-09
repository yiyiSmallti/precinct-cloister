import { hkdfSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { instance } from './instance.mjs';
import { legacyFingerprint, siteFingerprint } from './site-fingerprint.mjs';

const site = instance();
const fingerprint = siteFingerprint(site);
const aclTables = ['reservation','delegate','personal','team','managed_repo'];

function isLegacyPolicyDatabase(database,tables) {
  if (fingerprint !== legacyFingerprint || !aclTables.every(name=>tables.has(name))) return false;
  const resource = site.publicOrigin + '/gitea-mcp';
  for (const name of ['oauth_grants','oauth_used_refresh']) {
    if (tables.has(name) && database.prepare('SELECT 1 FROM '+name+' WHERE resource IS NOT ? LIMIT 1').get(resource)) return false;
  }
  return true;
}

function bindDatabase(database) {
  database.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  try {
    const tables = new Set(database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all().map(r=>r.name));
    if (tables.has('gitea_mcp_instance')) {
      const rows = database.prepare('SELECT fingerprint FROM gitea_mcp_instance').all();
      if (rows.length !== 1 || rows[0].fingerprint !== fingerprint) {
        throw Error('Gitea MCP state belongs to another instance or has an invalid binding; use the matching instance state directory');
      }
    } else {
      if (tables.size && !isLegacyPolicyDatabase(database,tables)) {
        throw Error('Unbound Gitea MCP state cannot be adopted by this instance; use a fresh instance state directory');
      }
      database.exec('CREATE TABLE gitea_mcp_instance (id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL)');
      database.prepare('INSERT INTO gitea_mcp_instance VALUES (1,?)').run(fingerprint);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

// An explicitly supplied OAuth database must pass the same check as the default policy database.
export function oauthStorageKey(database,rawKey) {
  if (rawKey.length !== 32) throw Error('OAuth encryption key must contain 32 raw bytes');
  bindDatabase(database);
  if (fingerprint === legacyFingerprint) return rawKey;
  return Buffer.from(hkdfSync('sha256',rawKey,Buffer.from(fingerprint,'hex'),'precinct/gitea-mcp/oauth/v1',32));
}

process.umask(0o077);
export const db = new DatabaseSync(process.env.MCP_DB || '/state/policy.db');
bindDatabase(db);
db.exec(`
  PRAGMA secure_delete=ON;
  CREATE TABLE IF NOT EXISTS reservation (name TEXT PRIMARY KEY, actor INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS delegate (org INTEGER, actor INTEGER, PRIMARY KEY(org,actor));
  CREATE TABLE IF NOT EXISTS personal (repo INTEGER PRIMARY KEY, owner INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS team (id INTEGER PRIMARY KEY, org INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS managed_repo (id INTEGER PRIMARY KEY, org INTEGER NOT NULL);

`);
export const one = (sql, ...args) => db.prepare(sql).get(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);
