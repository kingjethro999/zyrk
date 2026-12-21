# Tasks: Release Reliability, Fast Realizations, Ecosystem Compatibility, and Complete Web Documentation

**Input**: [spec.md](./spec.md), [plan.md](./plan.md)

## Phase 1: Setup

- [x] T001 Write `specs/001-release-speed-web-docs/plan.md` and `specs/001-release-speed-web-docs/tasks.md`
- [x] T002 Verify Speckit prerequisites via `check_prerequisites.py --json --require-tasks --include-tasks` and commit planning artifacts

## Phase 2: User Story 1 — Release Publishing & Monotonic Upgrades (P1)

- [x] T003 Update `.github/workflows/release.yml` to pass `--repo "$GITHUB_REPOSITORY"` and compute monotonic semver `--latest=true|false`
- [x] T004 Inspect `test/self-update.test.ts` and ensure downgrade refusal without `--force` (`ZYRK_USAGE`) is covered
- [x] T005 Verify `test/self-update.test.ts` passes and commit US1 changes atomically

## Phase 3: User Story 3 — Bundled-Payload Policy & Nested Fixtures (P2)

- [x] T006 Restrict `assertSupportedSourcePayload()` in `src/install/source-policy.ts` to the top-level path segment (case-insensitive)
- [x] T007 Update `test/install-source-policy.test.ts` to reject top-level/case-variant `node_modules` and allow nested test fixtures
- [x] T008 Verify `tsc` + `test/install-source-policy.test.ts` and record baseline warm `web/` install timing
- [x] T009 Commit US3 changes atomically

## Phase 4: User Story 2 — Fast Shared Realization Reuse & Verification (P1)

- [x] T010 [P] Add `computeContextIds()`, optional `byKey`, and sorted-edge fast path in `src/store/graph.ts`
- [x] T011 [P] Accept optional `precomputedContexts` in `selectRealizationDirs()` in `src/store/paths.ts`
- [x] T012 [P] Reuse/cap read buffers (64 KiB) and add `O_NONBLOCK` in `verifyObjectPayload()` in `src/store/objects.ts`
- [x] T013 Optimize `verifyRealization()` and `RealizationChecker` in `src/store/verify.ts` (pre-validated dirs, 64 KiB buffer reuse, skip redundant `lstat`, `withFileTypes` walk)
- [x] T014 Deduplicate unique contexts and add bounded worker-pool concurrency in `src/store/realize.ts`
- [x] T015 Verify `tsc` and store/graph/workspace test suites (`store-verify`, `store-publish-race`, `store-commands`, `runtime-fixture`, `workspace-install`, `graph`)
- [x] T016 Run repeatable post-optimization warm `web/` install timings (2+ runs) and confirm >10× speedup vs baseline
- [x] T017 Commit US2 changes atomically

## Phase 5: User Story 4 — Complete Web Documentation & Search Index (P2)

- [ ] T018 Update `web/app/docs/page.tsx` with all 23 native commands, delegated npm commands, `workspaces-overrides` and `patching-deploy` sections, updated getting-started/compatibility/script-trust/troubleshooting/sources
- [ ] T019 Update `web/lib/docs-index.ts` to match section order and index all new commands, options, and error codes
- [ ] T020 Update `web/app/page.tsx` command showcase and footer links for new sections
- [ ] T021 Expand `test/docs-index.test.ts` to cover new commands, workflows, and error codes
- [ ] T022 Verify `web/` typecheck, lint (`NODE_PATH=./node_modules`), build, and web Vitest suites, then commit US4 changes atomically

## Phase 6: Polish, Tags & Push

- [ ] T023 Verify annotated release tags match `VERSION` on every new commit
- [ ] T024 Push `main` and new release tags to `origin` in batches of at most 3 tags per push
- [ ] T025 Confirm clean working tree and report final summary, benchmark results, and Speckit completion report
