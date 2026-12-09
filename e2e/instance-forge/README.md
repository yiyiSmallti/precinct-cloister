# Real Gitea instance acceptance

From the repository root, install the workspace dependencies and both MCP services’ and the receiver’s dependencies. Use Node.js 24, Gitea with SQLite support, tea, Git, OpenSSL, Chrome or Chromium and local PostgreSQL tools.

```sh
npm ci
for service in gitea-mcp cloister-mcp agent-inbox; do
  npm ci --prefix "services/$service/npm"
  if [ ! -e "services/$service/node_modules" ]; then
    ln -s npm/node_modules "services/$service/node_modules"
  fi
done
GITEA_BIN=/absolute/path/to/gitea TEA_BIN=/absolute/path/to/tea node e2e/instance-forge/run.mjs
```

Set `CHROME_BIN` if Chrome is installed elsewhere. On macOS the default is the Chrome application bundle. On other hosts it is `google-chrome` on `PATH`.

If `e2e/instance-board-login.mjs` is present, the driver runs it with the same instance JSON before exercising MCP. Use `--board-only` for the sibling check alone, `--no-board --no-tea` for Gitea MCP alone or `--tea-only` for the Cloister prepare and tea flow alone. Use `--board-script /absolute/path/to/script.mjs` to supply a sibling check. The subprocess receives `CLOISTER_INSTANCE_FILE` and a private `INSTANCE_BOARD_FIXTURE` file. Bind the Project service to the fixture's `projectPort` on `127.0.0.1`. The gateway routes board requests over the fixture's HTTPS origin.

A sibling check can reuse the private repository and the temporary human and reader tokens from the fixture. Use a separate branch name from `oauth-work` and `oauth-spare`.

The driver starts real Gitea on loopback and uses a separate HTTPS hostname for Gitea and the board/MCP. It registers an OAuth app, seeds two private repositories and pins one in the instance repository catalog. The production MCP creates two working branches, commits to one and opens a PR under the configured alternate actor through a real Gitea OAuth grant. A direct Gitea API GET verifies the open PR, author UID, repository IDs, branch refs and head SHA. The other actor has Gitea write access to the pinned repository and is refused during MCP write authorization. The unpinned repository has Gitea write access and a stale SQLite grant, and its MCP PR call is refused.

The second PR uses the production Cloister MCP HTTP handler and its prepare tools. The driver registers a public OAuth client, signs in through the real Gitea-backed board, confirms consent in that same Chrome session and exchanges the authorization code with PKCE. The token endpoint rejects a wrong verifier before accepting the correct one. A temporary Project repository binding allows Cloister to prepare the branch, commit and PR using its read-only Gitea reader. Before executing each returned command, the driver checks tea's temporary profile URL and authenticated UID. It checks that a non-owner and an out-of-catalog repository fail preparation, and that a different Gitea writer fails the tea identity check. The Gitea GET verifies `main` ← `tea-work` and the same author UID on the second PR.

The terminal output includes the exact PR evidence and cleanup result. The temporary Gitea database, Git objects, OAuth state, browser profiles and generated credentials are removed on exit. The printed PR URL identifies the disposable run and stops serving after cleanup.
