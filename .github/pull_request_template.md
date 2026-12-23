## Summary

<!-- Briefly describe what this PR changes and why. -->

## Related Issue

<!-- Closes #123 -->

## Type of Change

- [ ] Bug fix (non-breaking)
- [ ] New read-only tool / analytics / dashboard view
- [ ] New opt-in controlled write capability (`POST`/`PATCH` only — off by default)
- [ ] Security or performance improvement
- [ ] Documentation / packaging / CI

## Mandatory Checklist

- [ ] `npm run verify:readonly` passes (strictly `GET`-only default; **zero** `DELETE`/`PUT` codepaths anywhere)
- [ ] `npm run typecheck` and strict DOM UI check (`ui/dashboard.ts`) pass
- [ ] `npm run build` succeeds cleanly
- [ ] `npm test` passes (100% offline mocked — zero live ConnectWise HTTP calls)
- [ ] Zero API keys, Client IDs, Company IDs, personal local paths, or real customer data included
- [ ] `README.md` and `CHANGELOG.md` updated where applicable
- [ ] Contributions comply with [CONTRIBUTING.md](./CONTRIBUTING.md) and the [MIT License](./LICENSE)
