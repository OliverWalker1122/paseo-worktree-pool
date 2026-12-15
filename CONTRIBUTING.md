# Contributing

For a bug, include steps that reproduce it in a disposable repository. Discuss larger changes in an issue first. Follow the [Code of Conduct](./CODE_OF_CONDUCT.md) and report vulnerabilities [privately](./SECURITY.md).

## Local checks

Use Linux, Git, `du`, readable procfs and Node.js 22.18.0 or later. Start a focused branch from `main`. Keep credentials out of development fixtures.

```bash
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null npm ci
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null npx prettier --write .
SKIP_DOTENV=true DOTENV_CONFIG_PATH=/dev/null npm run check
git diff --check
```

The check runs the repository audit, TypeScript, Prettier and offline tests. The tests use temporary Git repositories and simulated Paseo state. They require no provider account or running daemon. CI uses Node.js 22.18 and 24.

## Optional host testing

On a dedicated, plugin-enabled test host, install your checkout with `paseo plugin add "$(pwd)"`. After changes, run the checks, then `paseo plugin reload paseo-worktree-pool` and `paseo plugin ls paseo-worktree-pool`. Verify UI changes on wide and compact layouts, in both themes and languages.

Run `npm run e2e` only with permission to change real host state and use a provider. This separate test targets the Paseo 0.21.2 CLI, depends on its internal connector and can create projects, workspaces and agents and incur charges. Review [the test](./tests/e2e/live-paseo.test.mjs) first.

## Pull requests

- Add regression tests for changes to assignment, concurrent ownership, release or cleanup. Preserve pending work and test failure paths.
- Keep UI in React Native and Paseo components. Share one host subscription. Keep filesystem, Git and process access on the server and validated contracts in `shared/`.
- Keep English and Simplified Chinese text in sync across the UI, READMEs and overviews. Update the [changelog](./CHANGELOG.md) for user-visible changes.
- Follow the [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing). Keep installation commands in the READMEs. Include both overviews and localized media in the package. Use sample data and inspect every screenshot and its metadata for private information. Local checks cannot verify image content or registry approval.
- Summarize the checks you ran and any remaining gaps. Contributions are licensed under the [MIT License](./LICENSE).
