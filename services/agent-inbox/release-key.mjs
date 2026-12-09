// Older xjr updaters probe this export before they switch to a new archive.
import {packagedInstance} from './instance.mjs';
import {legacyInstance} from './legacy-instance.mjs';

const profile = packagedInstance(import.meta.dirname);
export const releasePublicKey = profile && legacyInstance(profile) ? profile.receiver.publicKey : null;
