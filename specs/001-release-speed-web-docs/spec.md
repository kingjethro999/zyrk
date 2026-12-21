# Feature Specification: Release Reliability, Fast Realizations, Ecosystem Compatibility, and Complete Web Documentation

**Feature Branch**: `001-release-speed-web-docs`

**Created**: 2026-12-21

**Status**: Draft

**Input**: User description: "understand project, also update web, on the docs and new things since it was last updated, commands etc; fix CI/release failures and upgrade resolution; make shared realization preparation significantly faster with repeatable profiling"

## User Scenarios & Testing _(mandatory)_

### User Story 1 - Reliable Release Publishing and Monotonic Upgrades (Priority: P1)

Maintainers publish new version tags (including several in quick succession) and every release completes with its downloadable archive and integrity checksum attached. Users running the installer or the built-in self-update command always resolve and upgrade to the highest published release version, never stalling on or silently downgrading to an older version that happened to finish publishing later.

**Why this priority**: Broken release publishing and out-of-order latest-release selection directly prevent users from upgrading and undermine trust in the distribution channel.

**Independent Test**: Publish two version tags concurrently (with the older version finishing last) and verify both release records contain their archive and checksum, the highest semantic version remains marked as latest, and upgrading from an older installation moves directly to that highest version.

**Acceptance Scenarios**:

1. **Given** a new version tag is pushed and its build artifacts are passed to the publishing step, **When** the publish step runs without a local repository checkout, **Then** the release is created successfully with both the package archive and its integrity digest attached.
2. **Given** an older release finishes publishing after a newer release is already published, **When** the latest-release designation is determined, **Then** the highest published semantic version remains marked as latest.
3. **Given** a user has an older version installed and invokes the self-update command or installer without pinning an older version, **When** the latest release is resolved, **Then** the user is upgraded to the highest published version and is never silently downgraded.
4. **Given** a user already has the highest published version installed, **When** they invoke self-update, **Then** the command reports they are up to date without reinstalling.

---

### User Story 2 - Fast Warm Installations and Shared Realization Reuse (Priority: P1)

Developers installing or reinstalling a project whose dependencies are already present in the per-user shared store experience fast shared-realization preparation — completing in seconds rather than minutes — while retaining full fail-closed verification that rejects corrupted, missing, or mislinked package files before anything runs.

**Why this priority**: Multi-minute warm installs make everyday development painful compared to competing package managers and discourage adoption, yet performance wins must never weaken integrity guarantees.

**Independent Test**: Run a warm installation on a ~350-package project with all realizations already cached before and after optimization using repeatable benchmark runs, verify the timing reduction exceeds 10× with clear separation from measurement noise, and run the corruption test suite confirming altered files, wrong permissions, extra entries, and retargeted links still fail closed.

**Acceptance Scenarios**:

1. **Given** a project of roughly 350 packages whose verified sources and realizations are already cached locally, **When** a warm installation runs, **Then** shared-realization preparation completes in a fraction of the prior 4m 10s baseline (targeting under 15 seconds on the reference machine).
2. **Given** a cached realization contains a modified file, missing entry, altered permission, unexpected file, or retargeted dependency link, **When** a warm installation attempts to reuse it, **Then** verification rejects the realization and refuses to back execution with it.
3. **Given** a candidate optimization is evaluated, **When** repeatable before-and-after measurements are collected, **Then** the change is accepted only if all correctness and security checks pass, observable outputs match, and the speedup is measurably clear of noise.
4. **Given** a warm installation has repeated dependencies across the graph, **When** realization reuse checks run, **Then** shared graph identity calculations are not redundantly recomputed across every node.

---

### User Story 3 - Compatible Handling of Packages Containing Internal Test Fixtures (Priority: P2)

Developers installing real-world projects whose dependencies contain legitimate nested test fixtures (folders named like dependency directories inside test subdirectories) complete installation and automated site validation cleanly, while genuinely bundled dependencies located at a package's top-level dependency boundary remain rejected fail-closed.

**Why this priority**: False-positive rejection of widely used third-party packages breaks real project installations and blocks automated site checks.

**Independent Test**: Install a package containing nested test-fixture files alongside a package containing top-level bundled dependencies (including case-variant names), confirming the former succeeds and the latter is rejected while leaving the previously active installation intact.

**Acceptance Scenarios**:

1. **Given** a third-party package contains nested test fixture files under a non-root subdirectory whose path includes a segment named like a dependency folder, **When** the project is installed, **Then** payload validation allows the package and installation succeeds.
2. **Given** a package contains bundled dependencies directly under its package-root dependency folder (including case-variant spellings), **When** the project is installed, **Then** payload validation rejects the package and preserves the previously active installation unchanged.
3. **Given** the documentation website project is validated in automated checks, **When** dependencies are installed from its locked graph and checks/builds run, **Then** the entire validation workflow completes without error.

---

### User Story 4 - Complete, Up-to-Date Website Documentation and Command Reference (Priority: P2)

Visitors reading the documentation website find accurate, complete coverage of every shipped command, subcommand group, delegated registry operation, recent workflow (preview/plan, workspaces, overrides, build approval and revocation, patching, repair, store inspection and garbage collection, production export, container generation, framework adapters, shell completion, and self-update), current installation and upgrade instructions, and verified compatibility limits. Everything is searchable locally without external network requests.

**Why this priority**: Outdated or incomplete documentation hides newly shipped features, misleads users about installation and upgrade paths, and increases support friction.

**Independent Test**: Compare the full list of implemented CLI commands and options against the website documentation and search index, verify every command and major workflow is documented and findable by local search, confirm external links are safe, and verify the site passes type checks, linting, building, and automated documentation tests.

**Acceptance Scenarios**:

1. **Given** a visitor opens the documentation site's command reference, **When** they browse the page, **Then** every shipped native command, subcommand group, and delegated registry command category is listed with an accurate description and example.
2. **Given** a visitor searches locally for any newly added command, workflow term, timeout setting, or error code (for example, installation preview, build revocation, shell completion, self-update, framework adapter, or workspace commands), **When** they enter the query, **Then** the matching documentation section is returned with zero external network requests.
3. **Given** a visitor follows the getting-started or upgrade guide, **When** they read how to install or update the tool, **Then** the release installers and self-update command are presented as the primary path and the legacy registry channel is clearly labeled.
4. **Given** a visitor disables client-side scripting or enters special characters/markup in the search box, **When** they view or search the documentation, **Then** all sections and examples remain readable and search treats input strictly as plain text.

---

### Edge Cases

- Multiple release tags pushed within seconds finish publishing out of order; an older version must never overwrite the latest-release designation held by a higher semantic version.
- Backfill or manual re-run of an older release must preserve the newer release as latest.
- A self-update or installer run encounters an unexpected redirect origin, missing checksum, malformed digest, or unreachable release service; it must fail closed without modifying the installed executable.
- A cached realization is tampered with concurrently, replaced with a symlink, contains an extra untracked file, or has a wrong file mode during fast reuse; verification must still detect and reject it.
- A package has a top-level bundled dependency folder using mixed casing on case-insensitive filesystems vs. a deeply nested test fixture folder; policy must block the former and allow the latter.
- A package has a real nested dependency folder at an unexpected runtime location inside its own package tree (for example, shadowing a declared dependency slot); link validation must continue to prevent silent shadowing.
- Automated site checks run in an environment where an external lint configuration omits a declared dependency; checks must still resolve cleanly without weakening linting rules across project source.
- Benchmark runs show high variance or inconclusive gains; inconclusive results must be reported plainly and never promoted as verified speedups.
- Documentation search receives empty input, leading/trailing whitespace, markup characters, or very long strings; results stay bounded, safe, and accurate.

## Requirements _(mandatory)_

### Functional Requirements

- **FR-001**: The release publishing workflow MUST succeed without requiring a local repository checkout in the publish step and MUST attach both the release archive and its integrity checksum file.
- **FR-002**: Release publishing MUST enforce monotonic latest-release selection based on semantic version so that concurrent, delayed, or backfilled publications of older versions never demote a newer release from being marked latest.
- **FR-003**: Release installers and the self-update command MUST resolve the highest published release version reliably and refuse to silently downgrade an already newer installation unless explicitly forced.
- **FR-004**: Shared-realization reuse MUST eliminate redundant whole-graph canonical identity recomputation across nodes during a single installation pass.
- **FR-005**: Shared-realization verification MUST avoid unnecessary per-file memory allocation churn and sequential bottlenecks while remaining bounded in concurrency and resource usage.
- **FR-006**: Every optimization to shared-realization preparation MUST preserve fail-closed verification of source identity, file size, file integrity digest, file permissions, symlink targets, dependency-link targets, and absence of unexpected entries before backing execution.
- **FR-007**: Performance changes MUST be validated with repeatable baseline-versus-candidate profiling and timing comparisons; inconclusive or regressing changes MUST NOT be accepted, and reported speedups MUST reflect reproducible measurements on recorded hardware and project size.
- **FR-008**: The package payload boundary check MUST reject packages containing top-level bundled dependency folders (including case-insensitive variants) while permitting nested non-root test-fixture directories inside third-party packages.
- **FR-009**: The package payload boundary check and realization linker MUST continue to prevent bundled content from silently shadowing any declared dependency link slot.
- **FR-010**: Automated validation for the documentation website MUST install dependencies using the project's own package manager and pass type checking, linting, production building, and documentation tests.
- **FR-011**: The documentation website MUST cover all shipped native CLI commands, subcommand groups, and delegated registry command categories accurately, matching the CLI's own help surface.
- **FR-012**: The documentation website MUST document major workflows introduced since its previous update, including installation planning/preview, workspaces, dependency overrides, exact-source build approval and revocation, patching, diagnostics and repair, store inspection and garbage collection, production export, container setup, framework adapter opt-in, shell completion, timeout configuration, and self-update.
- **FR-013**: The documentation website MUST present the release installers and self-update workflow as the primary installation and upgrade path, clearly label the legacy registry channel, and state platform and framework compatibility boundaries honestly without unverified universal claims.
- **FR-014**: The website's local documentation search index MUST cover every published documentation section, shipped command name, key workflow term, and documented error code without making external network requests or interpreting query text as markup or patterns.
- **FR-015**: All documentation, help text, and benchmark summaries MUST adhere to project honesty constraints: never claim unverified compatibility, never describe file permissions as a security sandbox, never claim folder-size sums as disk savings, and never expose local paths or credentials.

### Key Entities

- **Release Artifact & Latest Designation**: Represents a published version tag, its package archive, its integrity checksum, and whether it currently holds the latest-release designation determined by semantic version ordering.
- **Shared Realization & Verification Record**: Represents an immutable, dependency-context-specific materialized package tree in the per-user store along with the verification checks proving its contents and dependency links match the recorded manifest and graph before reuse.
- **Package Payload Boundary**: Represents the distinction between top-level bundled dependency payloads (unsupported without an explicit graph adapter) and nested non-root test fixtures inside third-party packages.
- **Performance Benchmark Run**: Represents a repeatable measurement comparing a baseline and candidate implementation on a defined workload, recording elapsed time, memory impact, output equivalence, pass/fail status of checks, and statistical certainty.
- **Documentation Section & Search Index Entry**: Represents a user-facing documentation topic on the website with its stable anchor identifier, searchable keywords, commands, and compatibility notes.

## Success Criteria _(mandatory)_

### Measurable Outcomes

- **SC-001**: 100% of newly pushed release tags publish cleanly with both archive and integrity digest attached, and the highest semantic version holds the latest-release designation even when older releases finish publishing afterward.
- **SC-002**: Users running self-update or the installer from an older version upgrade directly to the highest published release version on the first attempt, with zero unintended downgrades.
- **SC-003**: Warm installation of a ~350-package project with all realizations cached reduces shared-realization preparation time by at least 10× relative to the recorded 4m 10s baseline (targeting under 15 seconds on the reference machine), confirmed across repeatable measurements with zero failures in integrity or corruption tests.
- **SC-004**: 100% of real-world packages containing nested test fixtures in the documentation website's locked graph install cleanly in automated checks, while 100% of top-level bundled-dependency test cases continue to be rejected fail-closed.
- **SC-005**: 100% of shipped native CLI commands and major workflows appear accurately in the website documentation and are discoverable via local search, with all automated website checks passing.
- **SC-006**: Users report clear, actionable guidance for installing, updating, troubleshooting, and checking compatibility boundaries without consulting source files or hitting outdated instructions.

## Assumptions

- Pre-release status and honesty guidelines remain in effect: shared storage is not presented as a novel concept, script approval is explicitly not a sandbox, and Windows native shared-store installation remains unavailable pending account-isolating access controls.
- Security guarantees (fail-closed verification before reuse, immutable shared realizations, credential isolation, no local path leakage) take precedence over performance optimizations whenever a trade-off arises.
- Repeatable local profiling against the reference machine and project workload (for example, the ~350-package documentation website) is available to validate optimization gains before merging changes.
- Because the repository's constitution template is not yet populated, existing contributor rules in the repository guide govern engineering standards, commit discipline, and verification gates.
- Existing pre-release tags that failed to publish before the release workflow fix will be evaluated during planning for whether to re-run/repair or supersede with the next fixed release.
