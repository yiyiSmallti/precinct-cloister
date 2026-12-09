import {createHash} from 'node:crypto';

// Original deployment's SHA-256 of the two canonical public URLs, in this order.
export const legacyFingerprint = '34335c9a2d335624fe084556776969453923ec9bb78e6a36155d76ec53d4b5c6';

export function siteFingerprint({publicOrigin,gitea}) {
  return createHash('sha256').update(JSON.stringify([publicOrigin,gitea.webUrl])).digest('hex');
}
