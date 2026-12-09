// Called by instance-forge while the disposable Gitea, test TLS gateway and registered OAuth app are live.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { exerciseBoardDispatch } from './instance-board-dispatch.mjs';
import { withProjectFixture } from './dispatch-approval-fixture.ts';
import { chrome, signInToGitea } from './instance-forge/browser.mjs';
import { isolatedEnv, until } from './instance-forge/runtime.mjs';

const fixtureFile = process.env.INSTANCE_BOARD_FIXTURE;
const siteFile = process.env.CLOISTER_INSTANCE_FILE;
assert(fixtureFile && siteFile, 'start this test with e2e/instance-forge/run.mjs');
const f = JSON.parse(await readFile(fixtureFile, 'utf8'));
const context = { dir: dirname(fixtureFile), env: isolatedEnv(dirname(fixtureFile)), cleanups: [] };
let stage = 'start isolated Project and Access';
try {
  await withProjectFixture(async fixture => {
    for (const [actor, allowed] of [[f.actor, true], [f.unmappedActor, false]]) {
      stage = 'board login via real Gitea: ' + (allowed ? 'mapped account' : 'unmapped control');
      const browser = await chrome(context, f.chrome.binary, f.chrome.spki, allowed ? 'board-member' : 'board-outsider');
      await browser.navigate(f.publicOrigin + '/v1/project/web/login?return=%2Fboard%2F');
      await signInToGitea(browser, f.forge.webUrl, actor);
      await browser.waitForLocation('return to this board', url => url.origin === f.publicOrigin && url.pathname === '/board/');
      const me = await until('board session result', () => browser.evaluate(`(async () => {
        const r=await fetch('/v1/project/web/me',{headers:{'x-cloister-web':'1'}});
        return { status:r.status, member:r.ok?(await r.json()).user_id:null };
      })()`));
      if (allowed) {
        assert.equal(me.status, 200);
        assert.equal(me.member, f.actor.member);
        stage = 'dispatch using the signed-in alternate account';
        await exerciseBoardDispatch(browser, f, fixture);
      } else {
        assert.equal(me.status, 401);
        assert.equal(me.member, null);
      }
    }
    console.log('PASS real Gitea OAuth issued a native board session for the mapped UID; the unmapped Gitea user was refused');
  }, {
    publicOrigin: f.publicOrigin, projectPort: f.projectPort, approvedDevices: [f.actor.member],
    projectEnv: {
      CLOISTER_INSTANCE_FILE: siteFile, CLOISTER_WEB_LOGIN_PROVIDER: 'gitea',
      CLOISTER_WEB_GITEA_CLIENT_ID: f.oauth.clientId, CLOISTER_WEB_GITEA_CLIENT_SECRET: f.oauth.clientSecret
    }
  });
} catch {
  // Do not print browser URLs, form data or native session cookies on failure.
  console.error('FAIL ' + stage); process.exitCode = 1;
} finally {
  for (const close of context.cleanups.reverse()) await close();
}
