# Implementation Plan: Release Reliability, Fast Realizations, Ecosystem Compatibility, and Complete Web Documentation

**Branch**: `001-release-speed-web-docs` | **Date**: 2026-12-21 | **Spec**: [spec.md](./spec.md)

## Summary

Fix four interconnected issues observed after pushing `v0.12.1`–`v0.13.8`:

1. **Release publishing & monotonic latest (`US1`)**: The split `publish` job in `.github/workflows/release.yml` calls `gh release create` without a `.git` checkout or `--repo "$GITHUB_REPOSITORY"`, causing `v0.13.4`–`v0.13.8` to fail. Among concurrent `v0.12.1`–`v0.13.3` publishes, `v0.12.7` finished last and became GitHub's `Latest` release. Fix by passing `--repo "$GITHUB_REPOSITORY"` and computing `--latest=true|false` monotonically by semantic version across existing non-draft, non-prerelease releases.
2. **Bundled-payload policy false positive (`US3`)**: `assertSupportedSourcePayload()` in `src/install/source-policy.ts` rejects any path segment named `node_modules`, tripping on two test fixture files inside `resolve@2.0.0-next.7` (`test/resolver/symlinked/_/node_modules/foo.js`, `test/shadowed_core/node_modules/util/index.js`) and breaking the `web` CI job. Restrict the check to the top-level segment (case-insensitive) while preserving link-slot shadowing checks in `src/store/realize.ts` and `src/store/verify.ts`.
3. **Slow warm realization verification (`US2`)**: On `web/` (356 reused realizations), `realizeGraph()` took ~4m 10s because it runs sequentially, each `verifyRealization()` re-runs `contextIdFor()` for every node (`O(N²)` subgraph DFS + SHA-512), `checkManifestEntries()` allocates a fresh 1 MiB buffer per file and performs a redundant `lstat` before `open(O_NOFOLLOW)`, and `walkPackageDir()` calls `lstat` on every file and symlink. Eliminate redundant graph recomputation via `computeContextIds()`, reuse 64 KiB read buffers, skip redundant `lstat` calls using `O_NOFOLLOW` and `readdir(..., { withFileTypes: true })`, deduplicate by unique `contextId`, and verify/build with bounded concurrency (`min(16, max(4, availableParallelism()))`). Measure before/after reproducibly on `web/`.
4. **Complete `web/` documentation (`US4`)**: Expand `web/app/docs/page.tsx`, `web/lib/docs-index.ts`, `web/app/page.tsx`, and `test/docs-index.test.ts` to document all 23 native CLI commands, delegated npm commands, workspaces, overrides, patching, store recovery/GC, `deploy`, `docker`, `next --turbopack`, `completion`, `self-update`, build revocation, timeouts, and current compatibility evidence.

## Technical Context

- **Language / Runtime**: TypeScript (Node.js 24+ native type stripping, strict `tsc`, erasable syntax only, `.ts` import extensions)
- **Web site**: Next.js 16.5.3, React 19.3.1, Turbopack, ESLint 9 (`NODE_PATH=./node_modules` required for `eslint-config-next@16.5.3` under zyrk's isolated store)
- **CI / Release**: GitHub Actions (`.github/workflows/release.yml`, `.github/workflows/ci.yml`), `gh` CLI
- **Testing**: Vitest 5.1.2 (hermetic fixtures under `test/`)
- **Constraints**:
  - Fail-closed verification before realization reuse is non-negotiable.
  - No in-place mutation of committed shared realizations.
  - No credential or host-path leakage in errors, logs, or docs.
  - Every commit runs `.githooks/pre-commit` (Prettier + typecheck + build + full Vitest suite), bumps `VERSION`/`package.json`/`package-lock.json`, and creates an annotated `vX.Y.Z` tag. Never use `--no-verify` or amend commits.
  - Push release tags in batches of at most 3 tags per `git push`.

## File Changes

| Area | Files                                                                                                             | Purpose                                                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| US1  | `.github/workflows/release.yml`, `test/self-update.test.ts`                                                       | Add `--repo "$GITHUB_REPOSITORY"` and monotonic semver `--latest`; ensure downgrade refusal test exists                                                                 |
| US3  | `src/install/source-policy.ts`, `test/install-source-policy.test.ts`                                              | Reject only top-level `node_modules` (case-insensitive); allow nested test fixtures                                                                                     |
| US2  | `src/store/graph.ts`, `src/store/paths.ts`, `src/store/objects.ts`, `src/store/verify.ts`, `src/store/realize.ts` | `computeContextIds()`, sorted-edge fast path, pre-validated directory mapping, 64 KiB buffer reuse, `O_NOFOLLOW` direct open, `withFileTypes` walk, bounded worker pool |
| US4  | `web/app/docs/page.tsx`, `web/lib/docs-index.ts`, `web/app/page.tsx`, `test/docs-index.test.ts`                   | Full 23-command reference, new workflow sections, updated compatibility/troubleshooting/sources, search index & tests                                                   |

## Verification Strategy

- **US1**: Validate YAML/syntax of `release.yml` and run `npx vitest run test/self-update.test.ts`; verify live release publishing after pushing tags.
- **US3**: Run `npx tsc -p tsconfig.json && npx vitest run test/install-source-policy.test.ts` and confirm `node ../bin/zyrk.js install --frozen-lockfile --offline` succeeds in `web/`.
- **US2**: Run `npx vitest run test/store-verify.test.ts test/store-publish-race.test.ts test/store-commands.test.ts test/runtime-fixture.test.ts test/workspace-install.test.ts test/graph.test.ts`. Collect repeatable before/after warm `web/` install timings (at least 2 post-optimization runs) and confirm >10× speedup over baseline.
- **US4**: Run `(cd web && npx tsc --noEmit && NODE_PATH=./node_modules npm run lint && npm run build)` and `npx vitest run test/docs-index.test.ts test/web-platform-guidance.test.ts test/web-copy.test.ts test/web-vercel-deploy.test.ts`.
- **Gate**: Every atomic commit passes the full `.githooks/pre-commit` check gate (81+ Vitest files).
