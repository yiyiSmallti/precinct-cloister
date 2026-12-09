import { instance } from './instance.mjs';
import { legacyFingerprint, siteFingerprint } from './site-fingerprint.mjs';

export function profileLogin(requested = process.env.GITEA_MCP_LOGIN) {
  const login = requested ?? instance().gitea.keychainLogin;
  if (!login || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(login)) {
    throw Error('Specify the Gitea Keychain login for this instance');
  }
  return login;
}

export function keychainService(service) {
  const site = instance();
  return siteFingerprint(site) === legacyFingerprint ? service : service + ' [' + site.publicOrigin + ' ' + site.gitea.webUrl + ']';
}
