import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { InvalidGrantError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

export const opaque = () => randomBytes(32).toString('base64url');
export const hash = value => createHash('sha256').update(value).digest('base64url');
export const now = () => Math.floor(Date.now() / 1000);
const refreshLifetime = 30 * 86400;
const defaultInvalidGrant = () => new InvalidGrantError('Grant unavailable');

export function openOAuthStore(db, key, resource, { boardSessions=false, invalidGrant=defaultInvalidGrant }={}) {
  const accessPrefix = boardSessions ? 'cba_' : 'mca_';
  const refreshPrefix = boardSessions ? 'cbr_' : 'mcr_';
  const matches = (raw,prefix) => typeof raw==='string' && raw.startsWith(prefix) && /^[\w-]{43}$/.test(raw.slice(prefix.length));
  if (key.length !== 32) throw Error('OAuth encryption key must contain 32 raw bytes');
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_pending (id TEXT PRIMARY KEY, binding TEXT NOT NULL,
      expires INTEGER NOT NULL, sealed BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS oauth_pending_expiry ON oauth_pending(expires);
    CREATE TABLE IF NOT EXISTS oauth_grants (id TEXT PRIMARY KEY, client TEXT NOT NULL,
      resource TEXT NOT NULL, uid ${boardSessions ? 'TEXT' : 'INTEGER'} NOT NULL, expires INTEGER NOT NULL, sealed BLOB NOT NULL,
      access_hash TEXT UNIQUE, access_until INTEGER, refresh_hash TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS oauth_grants_expiry ON oauth_grants(expires);
    CREATE TABLE IF NOT EXISTS oauth_used_refresh (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL,
      client TEXT NOT NULL, resource TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS oauth_refresh_expiry ON oauth_used_refresh(expires);
  `);
  function seal(label, data) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(label));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data),'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),encrypted]);
  }
  function unseal(label, value) {
    const packed = Buffer.from(value);
    const cipher = createDecipheriv('aes-256-gcm',key,packed.subarray(0,12));
    cipher.setAAD(Buffer.from(label));
    cipher.setAuthTag(packed.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(packed.subarray(28)),cipher.final()]).toString('utf8'));
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  // Bind both the ciphertext and the lookup key to the purpose of each temporary secret.
  function pendingId(kind, raw) { return kind+'.'+hash(raw); }
  function put(kind, raw, binding, data, ttl) {
    const id = pendingId(kind, raw);
    db.prepare('INSERT INTO oauth_pending VALUES (?,?,?,?)').run(id,binding,now()+ttl,seal(id,data));
  }
  function pending(kind, raw, binding, consume = false) {
    const id = pendingId(kind, raw);
    const where = 'WHERE id=? AND binding=? AND expires>?';
    const sql = consume ? 'DELETE FROM oauth_pending '+where+' RETURNING sealed' : 'SELECT sealed FROM oauth_pending '+where;
    const row = db.prepare(sql).get(id,binding,now());
    return row ? unseal(id,row.sealed) : null;
  }
  function grantLabel(row) {
    return JSON.stringify([boardSessions ? 'cloister-board' : 'gitea',row.id,row.uid,row.client,row.resource]);
  }
  function issue(row, upstream) {
    const access = accessPrefix+opaque();
    const refresh = refreshPrefix+opaque();
    const date = now();
    const expires = boardSessions ? Math.min(upstream.until,row.expires) : row.expires;
    const until = Math.min(date+600,upstream.until,expires);
    if (until <= date) throw invalidGrant();
    const updated = db.prepare(`UPDATE oauth_grants SET access_hash=?,access_until=?,refresh_hash=?,sealed=?,expires=?
      WHERE id=? AND refresh_hash IS NULL AND expires>?`).run(hash(access),until,hash(refresh),
        seal(grantLabel(row),upstream),expires,row.id,date);
    if (updated.changes !== 1) throw invalidGrant();
    return { token_type:'Bearer', access_token:access, expires_in:until-date, refresh_token:refresh, scope:'mcp' };
  }
  function readAccess(raw) {
    if (!matches(raw,accessPrefix)) return null;
    const row = db.prepare(`SELECT * FROM oauth_grants WHERE access_hash=? AND resource=?
      AND access_until>? AND expires>?`).get(hash(raw),resource,now(),now());
    return row ? {grantId:row.id,principal:row.uid,credential:unseal(grantLabel(row),row.sealed)} : null;
  }
  function refreshDigest(raw) {
    if (!matches(raw,refreshPrefix)) throw invalidGrant();
    return hash(raw);
  }
  function revokeReplay(digest,client) {
    // Only reuse by the bound client and resource invalidates the current family.
    db.prepare(`DELETE FROM oauth_grants WHERE id IN
      (SELECT grant_id FROM oauth_used_refresh WHERE hash=? AND client=? AND resource=?)`).run(digest,client,resource);
  }
  function consumeRefresh(digest,client) {
    const grant=db.prepare(`UPDATE oauth_grants SET refresh_hash=NULL
      WHERE refresh_hash=? AND client=? AND resource=? AND expires>? RETURNING *`).get(digest,client,resource,now());
    if (grant) {
      db.prepare('INSERT INTO oauth_used_refresh VALUES (?,?,?,?,?)').run(digest,grant.id,client,resource,grant.expires);
    } else {
      revokeReplay(digest,client);
    }
    return grant;
  }
  function refreshEntry(row) {
    if (!row) throw invalidGrant();
    return {row,upstream:unseal(grantLabel(row),row.sealed)};
  }
  return {
    put, pending, transaction,
    addClient(client) {
      db.prepare('INSERT INTO oauth_clients VALUES (?,?)').run(client.client_id,JSON.stringify(client));
    },
    client(id) {
      const row = db.prepare('SELECT metadata FROM oauth_clients WHERE id=?').get(id);
      return row && JSON.parse(row.metadata);
    },
    createGrant(client, uid, upstream) {
      const row = {id:opaque(),client,resource,uid,expires:Math.min(now()+refreshLifetime, boardSessions ? upstream.until : Infinity)};
      db.prepare('INSERT INTO oauth_grants(id,client,resource,uid,expires,sealed) VALUES (?,?,?,?,?,?)')
        .run(row.id,client,resource,uid,row.expires,Buffer.alloc(0));
      return issue(row,upstream);
    },
    readRefresh(raw,client) {
      const digest=refreshDigest(raw);
      return refreshEntry(transaction(()=>{
        const row=db.prepare(`SELECT * FROM oauth_grants
          WHERE refresh_hash=? AND client=? AND resource=? AND expires>?`).get(digest,client,resource,now());
        if (!row) revokeReplay(digest,client);
        return row;
      }));
    },
    rotateRefresh(row,upstream) {
      // Recheck the exact generation after the network call. Consumption, replay history
      // and both replacement tokens commit together, or roll back together.
      const tokens=transaction(()=>{
        const current=consumeRefresh(row.refresh_hash,row.client);
        return current && issue(current,upstream);
      });
      // Let a replay revocation commit before reporting invalid_grant.
      if (!tokens) throw invalidGrant();
      return tokens;
    },
    keepUpstream(row,upstream) {
      // An upstream refresh may rotate the upstream refresh token before the downstream rotation
      // can finish. Store it on the same generation so a retry does not present a spent token.
      db.prepare('UPDATE oauth_grants SET sealed=? WHERE id=? AND refresh_hash=? AND expires>?')
        .run(seal(grantLabel(row),upstream),row.id,row.refresh_hash,now());
    },
    revoke(id) { db.prepare('DELETE FROM oauth_grants WHERE id=?').run(id); },
    revokeForUid(id, uid) {
      return db.prepare('DELETE FROM oauth_grants WHERE id=? AND uid=? AND resource=?').run(id, uid, resource).changes > 0;
    },
    listBoardGrantSessions(uid) {
      if (!boardSessions) throw Error('Board grant sessions require a board OAuth store');
      const rows = db.prepare(`SELECT id, client, resource, uid, sealed FROM oauth_grants
        WHERE uid=? AND resource=? AND expires>?`).all(uid, resource, now());
      return rows.map(row => {
        const { session } = unseal(grantLabel(row), row.sealed);
        return { id: row.id, sessionHash: createHash('sha256').update(session).digest('hex') };
      });
    },
    listGrants(uid) {
      const rows = db.prepare(`SELECT g.id, g.client, g.expires, g.access_until, c.metadata
        FROM oauth_grants g LEFT JOIN oauth_clients c ON c.id=g.client
        WHERE g.uid=? AND g.resource=? AND g.expires>?
        ORDER BY g.expires DESC`).all(uid, resource, now());
      return rows.map(row => {
        let clientName = 'Local MCP client';
        try { const meta = row.metadata && JSON.parse(row.metadata); if (meta?.client_name) clientName = meta.client_name; } catch {}
        return {
          id: row.id,
          client_id: row.client,
          client_name: clientName,
          expires_at: new Date(row.expires * 1000).toISOString()
        };
      });
    },
    readAccess,
    resolveBearer(raw) {
      const entry=readAccess(raw);
      return entry && {id:entry.principal,token:{accessToken:entry.credential.access}};
    },
    sweep() {
      for (const table of ['oauth_pending','oauth_used_refresh','oauth_grants']) {
        db.prepare('DELETE FROM '+table+' WHERE expires<=?').run(now());
      }
    }
  };
}
