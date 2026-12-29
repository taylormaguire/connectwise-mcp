# Contributing to `connectwise-mcp`

Thank you for your interest in contributing! This project is free, open-source (MIT-licensed), and community-driven.

## Core Project Invariants (Required for All PRs)

Before opening a pull request, every change **must** uphold these non-negotiable guarantees:

1. **Strictly Read-Only by Default:** Running `connectwise-mcp` without `--enable-writes` must never register write tools or allow non-`GET` requests against ConnectWise.
2. **Zero `DELETE` or `PUT` Codepaths:** Do not add `DELETE` or `PUT` ConnectWise API operations anywhere in the codebase. This invariant is enforced statically in CI by `npm run verify:readonly`.
3. **100% Offline Mocked Tests:** Never add tests that call a live ConnectWise tenant, require real credentials, or write to real external services. Use mocked `fetchImpl` and `:memory:` SQLite.
4. **Zero Real Tenant / Client Data:** Never commit real ConnectWise Company IDs, API keys, Client IDs, private hostnames, customer names, or ticket exports. Always use synthetic placeholders (e.g. `Acme Corp`, `amorgan`, `staging.myconnectwise.net`).
5. **Respect Trademarks:** Keep language neutral and respectful of ConnectWise® and third-party trademarks. Do not copy proprietary ConnectWise documentation verbatim or imply official endorsement.

## Local Development Setup

Requires **Node.js `>= 22.13.0`**.

```bash
git clone https://github.com/taylormaguire/connectwise-mcp.git
cd connectwise-mcp
npm install
npm run build
```

### Verification Commands (Run Before Pushing)

All of the following checks run automatically in GitHub Actions CI and must pass cleanly:

```bash
# 1. Verify read-only default & zero-DELETE/PUT invariants
npm run verify:readonly

# 2. Typecheck server & strict DOM dashboard UI
npm run typecheck
npx tsc --ignoreConfig --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --lib ES2022,DOM --strict --skipLibCheck ui/dashboard.ts

# 3. Rebuild single-file dashboard HTML & compiled dist/
npm run build

# 4. Run full offline Vitest suite
npm test
```

### Updating the OpenAPI Catalog

If ConnectWise releases a newer OpenAPI 3.0 specification JSON file:

```bash
npm run compile-spec -- /path/to/connectwise-openapi.json
npm run verify:readonly
npm test
```

## Pull Request Process

1. Fork the repository and create a descriptive feature or fix branch off `main`.
2. Keep pull requests focused and include unit tests in `tests/` covering new behavior or bug fixes.
3. Update `README.md` and `CHANGELOG.md` when adding tools, CLI flags, environment variables, or dashboard views.
4. Complete the checklist in the pull request template.

## License

By contributing to `connectwise-mcp`, you agree that your contributions will be licensed under the [MIT License](./LICENSE) and provided "AS IS" without warranty of any kind.
