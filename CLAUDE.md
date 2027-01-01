# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

domino is an implementation of **True Affected** - semantic change detection for monorepos - written
in [Blood](https://github.com/anomalyco/blood). It's a drop-in replacement for the TypeScript version
of traf. The tool analyzes actual code changes at the AST level (not just file changes) and follows
symbol references across the entire workspace to determine which projects are truly affected.

It ships as:

- A standalone CLI binary (`domino`)
- An npm package with a Node-API addon (a C shim in `napi/` over the Blood code)

Blood is early pre-alpha. Its docs and source are the reference for the language; do not assume
Rust semantics. The toolchain version is `toolchain` in `package.blood` and is pinned with SHA-256
checksums in `.github/actions/setup-blood/action.yml`.

Two skills help with Blood code: `blood` (the official one, copied for the pinned toolchain; update it
with the toolchain, see `.claude/skills/blood/SOURCE.md`) and `domino-blood` (lessons from this
repository).

## Build and Development Commands

```bash
blood pkg fetch                # fetch the dependencies in package.blood
blood check                    # type-check
blood lint
blood test                     # Blood unit tests (src/**/*_tests.blood)

npm run build                  # CLI (./domino) and addon (domino.<platform>.node), release
npm run build:debug            # same, debug
npm run build:cli              # CLI only
npm run build:napi             # addon only

npm test                       # __test__/*.test.mjs (Node test runner); build first
python3 bench/parity_test.py --blood ./domino   # end-to-end CLI scenarios
node --test tests/*.test.js    # release and packaging scripts
```

Build through `scripts/build-napi.js` for anything you ship or compare: it sets the portability
defaults (`BLOOD_CPU=generic`, `BLOOD_NO_RELR=1`, `MACOSX_DEPLOYMENT_TARGET=15.0`).

Which builds the tests use:

- `DOMINO_BIN` - the CLI under test (default `./domino`)
- `NAPI_RS_NATIVE_LIBRARY_PATH` - absolute path of the addon `index.js` loads instead of the default

`npm test` passes its arguments to `node --test`, e.g. `npm test -- --test-name-pattern=rename`.

When changing code, always check for related tests and adjust them accordingly.

### Reproducing CI Failures Locally

**Default to a local Linux container, not CI.** Pushing diagnostic commits to read CI output costs
minutes per iteration and pollutes PR history. Use the images `CI.yml` uses: `almalinux:8` for the
glibc builds, and the `node:*` images of `test-linux-binding` for the addon and CLI tests.

- A git worktree's `.git` is a file pointing at a host path that does not exist in the container.
  Copy the tree and give it a real repository first.
- Set `git config --global user.email`/`user.name` in the container.
- For a flaky failure, loop the single test. Put diagnostics only in the failing branch, and confirm
  a fix with the loop, never a single green run.
- To read one job's log while the run is still in progress:
  `gh api repos/<owner>/<repo>/actions/jobs/<job-id>/logs`

Reach for CI only when the failure needs the real runner: cross-compiled targets (macOS x64,
Windows), artifact packaging or the npm publish flow.

## CLI Usage

```bash
# Show all projects
domino affected --all

# Find affected projects (vs origin/main)
domino affected

# Use different base branch
domino affected --base origin/develop

# Compare a specific head commit (defaults to the working tree)
domino affected --head <sha>

# JSON output
domino affected --json

# Debug logging
domino affected --debug

# CI mode: suppress all logs, output results only
domino affected --ci

# Performance profiling (equivalent to DOMINO_PROFILE=1)
domino affected --profile

# Generate an HTML dependency graph report
domino affected --report ./affected-report.html

# Lockfile change detection strategy: none | direct | full (default: direct)
domino affected --lockfile-strategy full

# How a tsconfig.base.json change affects projects: aliases | all | none
# (default: aliases; Node: findAffected({ rootTsconfigStrategy: 'all' }))
domino affected --root-tsconfig-strategy all

# Set working directory
domino affected --cwd /path/to/monorepo
```

`--base` left at its `origin/main` default is replaced by `detect_default_branch` (`git.blood`),
which picks `origin/main` or `origin/master`. The Node API uses `base` as given.
Arguments are parsed by hand in `cli.blood`, help text included: update both for a new flag.

## Architecture

### Core Algorithm Flow

The true-affected detection follows this pipeline (see `src/core.blood`):

1. **Git Diff Analysis** → Parse git diffs to identify changed files and specific changed lines
2. **Global Invalidation** → Apply Nx `namedInputs` patterns (e.g. `sharedGlobals`) or Turborepo `globalDependencies`: a matching workspace-root file invalidates every project regardless of the semantic result
3. **Semantic Parsing** → Parse all TypeScript/JavaScript files with the parser in `src/oxc/` to index symbols, scopes and references
4. **Symbol Resolution** → Identify which symbols (functions, classes, constants, etc.) were actually modified based on changed line ranges, and by comparing each changed file with its base revision (removed or renamed exports, changed import and re-export targets)
5. **Reference Finding** → Recursively find all cross-file references to those symbols using the import/export graph
6. **Asset References** → Changed _non-source_ files (HTML templates, stylesheets, JSON, images) are matched back to the source files that reference them, which then re-enter reference finding
7. **Lockfile Changes** → Diff the lockfile to find changed direct dependencies, expand them transitively, and mark the source files importing them. A change counts for the workspace members whose installed copy moved or changed (`AffectedDependencies`), not for every importer of that name
7b. **Root tsconfig path aliases** → With the default `aliases` strategy, a `tsconfig.base.json` change limited to `compilerOptions.paths` is not global (decided in step 2): files mentioning a changed alias are marked. A binding import of it is traced as a changed symbol (private helpers included), a named re-export by name, an `export *` by every name importers take from the barrel except names the barrel exports explicitly, and a file reaching it without a binding (`require()`, `import()`, side-effect import, `export {} from`) has every export traced. The project-root scan skips `.git`, `node_modules`, files whose first 8 KiB are not UTF-8 and workspace-root project roots (walking such a project's `sourceRoot` instead, when it has one); the report gets one cause per project and alias (Step 5d in `core.blood`)
8. **Implicit Dependencies** → Pull in projects declared as implicit or target-config dependents of an affected project
9. **Project Mapping & Union** → Map affected files back to their owning projects, and union the semantic result with the global-invalidation result from step 2

The inline `// Step N` comments in `core.blood` are **not** a reliable ordering guide — they
reflect the order features were added, not execution order (`Step 6` appears twice,
`Step 5c` runs after `Step 6b`, and there is no `Step 7`).

### Key Components

- **`src/main.blood`** / **`src/cli.blood`**: CLI entry point, argument parsing and output
- **`src/ffi.blood`**: the C ABI the Node-API shim calls; options and results cross as JSON
- **`src/core.blood`**: main algorithm orchestration (the pipeline above)
- **`src/types.blood`**: shared config, result and report types, and `VERSION`
- **`src/base_revision.blood`**: reads the base version of changed files from git in batches
- **`src/git.blood`**: runs git, parses diffs into changed files and line ranges, validates refs
- **`src/semantic/analyzer.blood`**: reads and parses all project files (in parallel), builds the
  import and re-export indexes, symbol lookups
- **`src/semantic/reference_finder.blood`**: follows imports, namespaces and barrel re-exports
- **`src/semantic/assets.blood`**: finds source references to changed non-source assets
- **`src/oxc/lexer.blood`**, **`parser.blood`**, **`ast.blood`**: hand-written TS/TSX/JS/JSX lexer,
  parser and the flat symbol/scope/reference tables
- **`src/oxc/resolver.blood`**: module resolution and the specifier filter
- **`src/lockfile.blood`**: npm/yarn/pnpm/bun lockfile diffing and transitive impact; refuses files
  over 256 MB
- **`src/path_aliases.blood`**: diffs root `tsconfig.base.json` `paths` (`.None` means "not
  narrowable, affect everything")
- **`src/named_inputs.blood`**: Nx `namedInputs` and Turborepo `globalDependencies` patterns
- **`src/tsconfig.blood`**: per-project tsconfig `exclude` patterns, following `extends`
- **`src/jsonc.blood`**: JSON with comments
- **`src/utils.blood`**: paths, globs, line index, the sourceRoot→project index
- **`src/workspace/workspace.blood`**: project discovery, in this order: Nx, Turborepo, generic
  npm/yarn/pnpm/bun workspaces, Rush
- **`src/report.blood`**: HTML report
- **`src/profiler.blood`**: `--profile` counters
- **`src/domino_tests.blood`**, **`src/oxc/oxc_tests.blood`**, **`src/semantic/semantic_tests.blood`**: unit tests

### Critical Data Structures

- **Import index** (`WorkspaceAnalyzer.import_index`): `(source_file, symbol_name)` (a string key
  from `make_index_key`) → the files importing it, for O(1) reverse lookup
- **Re-export index** (`WorkspaceAnalyzer.reexport_index`): resolved source file → the barrels
  re-exporting from it
- **Resolution cache** (`ReferenceFinder.resolution_cache`): caches module resolution during
  reference finding

### Module Resolution

`src/oxc/resolver.blood` (our own resolver, following `oxc_resolver` behavior):

- Reads `tsconfig.base.json` in the workspace root (or `tsconfig.json` when there is none) for `paths`
  and `baseUrl`. A project's own tsconfig comes first, for files in that project
- Follows `exports` and `imports` in `package.json`, patterns included; `exports`, `main`, `module` and
  `types` win over `src/index` when they name indexed source. Targets in a build directory (`dist`,
  `build`, `lib`, `out`, ...) are mapped to the source of the same name (`source_of_build`); for the
  package name itself an existing `src/index` wins over that mapping
- Tries `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.d.ts`, `.d.mts`, `.d.cts`
- Prefers TypeScript files over their JS counterparts, and maps `.js`/`.jsx`/`.mjs`/`.cjs`
  specifiers to TypeScript sources ("import with output extension")
- Handles relative imports, tsconfig path aliases and workspace package names
- Resolves against the in-memory file index first and falls back to disk

### Workspace Specifier Matching (Known Pitfall)

**IMPORTANT**: In many Nx monorepos the project name (from `project.json`) does NOT match
the npm package name or the tsconfig path alias used in import statements. For example:

| Nx project name | tsconfig path alias / import specifier |
|---|---|
| `ui-widgets` | `@acme/shared-ui-widgets` |
| `my-lib` | `@acme/my-lib` |

`WorkspaceResolver.is_internal_specifier` (`src/oxc/resolver.blood`) is a performance guard
that skips resolution for external packages. It looks the specifier up in `known_prefixes`,
which MUST hold project names, package names **and** tsconfig path alias keys. A missing entry
means imports are silently treated as external and dropped from the import index, which
completely breaks cross-project affected detection.

This includes scope-level wildcards: `@acme/*` and `@/*` are stored as `@acme` and `@`, and
`has_known_prefix` must match them at a `/` boundary (`@acme/ui`, `@/ui`, but not `@acme-other/ui`).

Any performance optimization that filters import specifiers must account for this. Always add a
test where the project name differs from the import specifier, and one with a scope-level
wildcard, when touching resolution or specifier filtering.

### Testing Strategy

- **Blood tests** (`blood test`): unit tests for individual functions
- **JavaScript tests** (`__test__/*.test.mjs`): end-to-end tests of the CLI and the Node API. Each
  builds its own temporary git repository (`__test__/helpers.mjs`)
- **Parity scenarios** (`bench/parity_test.py`): expected results for real git repositories;
  `--rust <binary>` also compares against the last Rust release
- **Script tests** (`tests/*.test.js`): release and packaging scripts

## Important Technical Details

### The Parser Is Hand-Written

There is no upstream parser to lean on. A construct the parser mishandles can desync it and drop
symbols or imports, which silently under-reports affected projects.

- `import('x')` and `require('x')` are recorded with the literal as their local name, once per file.
- Every new syntax construct needs a test (`src/oxc/oxc_tests.blood`), including what follows it
  in the same file.
- Speculative parses (arrow functions, generic arrows, type arguments, function types, `infer`
  constraints) must record failures in `spec_failures` (`is_known_failure` / `record_failure`).
  Without that, nested input is exponential.
- Recursion is capped by `MAX_PARSE_DEPTH` (256). Past it `skip_deep` skips that part by tokens and
  records every identifier in it as a reference, so results err towards too many projects. New
  recursive paths must pass `depth`, check `too_deep` and then call `skip_deep`, never just return.

### Node-API Shim

`napi/domino_napi.c` turns JavaScript values into JSON, calls the exports in `ffi.blood`, and
parses the JSON result. Blood writes into a C buffer through `domino_ffi_write` (`napi/ffi_buf.c`).

- Linux and macOS arm64 link the Blood code statically into the addon. macOS x64 and Windows build
  it as a separate library (`libdomino_core.dylib` / `domino_core.dll`) that the addon loads.
- The addon must never be unloaded (`pin_module`, plus `-z nodelete` on Linux). Node unloads an
  addon when the last `worker_threads` worker using it is torn down, before its thread exits, and
  the Blood per-thread exit hook would then run in unmapped memory.
  `scripts/check-binary-floor.js` checks the Linux flag.
- A new option or project field must be added to `OPTION_FIELDS` / `PROJECT_FIELDS` in the shim,
  to `ffi.blood` and to `index.d.ts`.
- `index.js` and `index.d.ts` were generated by napi-rs and are now maintained in the repository.

## Workspace Types Supported

1. **Nx**: detected by `nx.json`, reads `project.json` files, and `package.json` files matched by the
   workspace globs
2. **Turborepo**: detected by `turbo.json` / `turbo.jsonc`; projects come from generic workspace
   discovery, and only `globalDependencies` is read from the Turbo config
3. **Generic workspaces**: npm/yarn/pnpm/bun workspaces
4. **Rush**: detected by `rush.json`, reads its `projects` array

## Repo Mechanics

- `package.blood` is the Blood package manifest and **`package.lock` is Blood's lockfile** - not
  npm's. It is tracked.
- There is no git pre-commit hook: run the checklist below yourself.
- `scripts/sync-version.js` copies the `package.json` version into `package.blood`,
  `src/types.blood` (compiled into `--version` and reports) and the version checks in `index.js`
  (covered by `tests/sync-version.test.js`).
- Every push to `main` that runs CI publishes a release unless the commit message contains
  `[skip release]` (pushes touching only docs and Markdown do not run CI). Put the marker in the
  squash message to batch merges: the next unmarked push releases them all. The bump is major for a
  `!:` subject or a `BREAKING CHANGE:` footer, minor for `feat:`, otherwise patch, counted from the
  last non-prerelease tag.
- The `release-version` job decides the version before `build`, because the binaries compile it in.
  `publish` confirms it in a serialized queue, checks that the linux-x64 gnu and musl binaries
  report it (`scripts/check-binary-version.js`), then claims the tag before publishing. A run that
  loses the claim publishes nothing and fails: use "Re-run all jobs" to plan a new version ("Re-run
  failed jobs" keeps the old plan and artifacts).
- Re-runs (`scripts/release-rerun.js`): a release tag already on the commit is reused. If the newest
  release is not the commit or one of its ancestors, the run skips publishing instead of moving
  `latest` backwards. Prerelease tags are ignored.
- Alpha releases (`alpha-release.yml`): a `v*-alpha.*` tag or a manual run. Never published as
  `latest`, and the tag is claimed before `npm publish`.
- Every built binary must pass `scripts/check-binary-floor.js` (glibc ≤ 2.28, musl without glibc,
  macOS ≤ 15.0, addon without the Visual C++ runtime).
- Preview releases are published by `scripts/publish-preview.js`.

## Pre-Commit Checklist

Before committing changes, opening PRs, or pushing code, **ALWAYS** complete the following steps:

### 1. Clean Up External References

- **Remove any references to external repositories** used during debugging
- Obfuscate repository names, project names, and file paths from examples
- Use generic names like "app-client", "Component.tsx", "getHelperValue()" instead of real names
- Check commit messages, PR descriptions, code comments, and test data

### 2. Check and Lint

```bash
blood check
blood lint
```

Fix any errors or warnings before committing.

### 3. Run Tests

```bash
blood test
npm run build
npm test
python3 bench/parity_test.py --blood ./domino
# NOTE: publish-preview.test.js rewrites tracked files under tests/fixtures/test-repo/.
# Run `git checkout -- tests/fixtures/test-repo/` afterwards.
node --test tests/*.test.js
```

All tests must pass before committing.

### 4. Blood Code Review

Use the `@agent-blood-specialist` to review ownership and clone costs, effects and error handling,
parser and resolver behavior, and performance.

## PR Requirements

When creating pull requests:

1. **Title**: Clear, descriptive, follows conventional commits format (`fix:`, `feat:`, etc.)

2. **Description must include**:
   - Problem statement
   - Solution approach
   - Key changes made
   - Testing performed
   - Related issues (use `#issue_number` format)
   - Breaking changes (if any)

3. **Code must**:
   - Pass all automated checks (lint, format, tests)
   - Be reviewed by the blood-specialist agent
   - Include tests for new functionality
   - Update documentation if APIs changed

4. **Obfuscation**:
   - No external repository names in code or docs
   - No customer/client project names
   - No real file paths or internal structure from external projects
   - Use generic, illustrative examples
