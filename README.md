<p align="center">
  <img src="https://github.com/user-attachments/assets/012a005f-04e4-480e-8d50-5314bdd04a6d" alt="domino logo" width="120" />
</p>

<h1 align="center">domino</h1>

<p align="center">
  A high-performance implementation of <b>True Affected</b> — semantic change detection for monorepos, written in Blood.
</p>
<br />

## Overview

domino is a drop-in replacement for the TypeScript version of [traf](https://github.com/lemonade-hq/traf). It analyzes code changes at the AST level and follows symbol references across Nx, Turborepo, Rush and generic npm/yarn/pnpm/bun monorepos.

domino is written in [Blood](https://github.com/anomalyco/blood). Versions up to 2.x were written in Rust. Blood is **early pre-alpha** and, per [its README](https://github.com/anomalyco/blood#readme), "will change a lot, with no backward compatibility before 1.0"; it also lists known gaps in its ownership checker. Weigh that before relying on a Blood-built release.

## Features

- **Semantic Change Detection**: Analyzes actual code changes at the AST level, not just file changes
- **Cross-File Reference Tracking**: Follows symbol references across your entire workspace
- **Lockfile Change Detection**: Detects dependency version changes in npm, yarn, pnpm, and bun lockfiles and traces affected projects
- **Built-in parser and resolver**: a TS/TSX/JS/JSX parser, scope analyzer and module resolver written in Blood (`src/oxc/`)
- **Workspace Support**: Works with Nx, Turborepo, Rush, and generic npm/yarn/pnpm/bun workspaces
- **Global Invalidation**: Honors Nx `namedInputs` workspace-root patterns (e.g. `sharedGlobals`) and Turborepo `globalDependencies` from `turbo.json` / `turbo.jsonc`, so a change to a shared root file marks every project affected
- **Root tsconfig changes**: A change to the workspace-root `tsconfig.base.json` is handled in every workspace type by `--root-tsconfig-strategy` (Node: `rootTsconfigStrategy`). The default, `aliases`, narrows a change to `compilerOptions.paths` alone: files using an added, removed or re-targeted alias are affected, whether they import it, `require` it, `import()` it, side-effect-import it or re-export it (config and other non-source files in a project root count too; `.git`, `node_modules` and files whose first 8 KiB are not UTF-8 are skipped, and a project rooted at the workspace root is checked through its `sourceRoot` only), and what uses them is traced. An import that binds a name is traced like a changed symbol, through the code using it; a named re-export by its name; an `export *` by every name importers take from the barrel, except names the barrel exports itself; and a file that reaches the alias without a binding has every export traced (as does one that only mentions it in a comment, `jest.mock()` or `declare module`, an accepted over-selection). Any other change (another compiler option, `baseUrl`, `extends`, a child `paths` appearing or vanishing under `extends`, an unparseable file, or an alias key with a `*` other than a trailing `/*`) affects every project. `all` always affects every project; `none` treats the file like any other root file. A `namedInputs` entry that lists the file still invalidates globally whatever the strategy
- **Module Resolution**: Resolves relative imports, tsconfig path aliases (`tsconfig.base.json`, a root `tsconfig.json` or a project's own), `package.json` `exports` and `imports`, and workspace package names

## Platform support

The npm package ships a CLI binary and a Node.js addon for:

| Platform              | Requirement                                                                                     | Change from 2.x                        |
| --------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------- |
| Linux x64/arm64 glibc | glibc 2.28 or later                                                                             | Raised: 2.2.2 (x64) needed glibc 2.18  |
| Linux x64/arm64 musl  | No glibc needed                                                                                 | None                                   |
| macOS x64/arm64       | macOS 15.0 or later (Blood's own minimum)                                                       | 2.x ran on 10.13 (x64) and 11 (arm64)  |
| Windows x64           | Visual C++ 2015-2022 redistributable, for the CLI and `domino_core.dll` (which the addon loads) | New: 2.x linked the runtime statically |

x64 binaries are built for the generic x86-64 CPU, so they do not need AVX2. `package.json` declares Node.js 16 or later; CI tests Node.js 20 and 22.

## Quick Start

```bash
# Run directly with npx (no installation required)
npx @front-ops/domino@latest affected

# Show all projects in the workspace
npx @front-ops/domino@latest affected --all
```

## Installation

### Using npx (Recommended)

No installation required! Just run:

```bash
npx @front-ops/domino@latest affected
```

Prereleases are published under the `alpha` dist-tag (`@front-ops/domino@alpha`).

### Building from source

You need [Blood](https://github.com/anomalyco/blood) 0.0.23 (with the C toolchain it requires, such as Clang 16+ on Linux) and Node.js.

```bash
git clone https://github.com/frontops-dev/domino.git
cd domino
blood pkg fetch

# CLI only: writes ./domino
npm run build:cli

# CLI and Node.js addon
npm run build
```

## Usage

### Using npx

```bash
# Show all projects in the workspace
npx @front-ops/domino affected --all

# Find affected projects (compared to origin/main)
npx @front-ops/domino affected

# Use a different base branch
npx @front-ops/domino affected --base origin/develop

# Compare specific commits (useful in CI patch pipelines)
npx @front-ops/domino affected --base abc123 --head def456

# Output as JSON
npx @front-ops/domino affected --json

# Enable debug logging
npx @front-ops/domino affected --debug

# Generate a detailed report
npx @front-ops/domino affected --report report.html
```

### Using the Binary

If you've built the binary from source:

```bash
# Show all projects in the workspace
domino affected --all

# Find affected projects (compared to origin/main)
domino affected

# Use a different base branch
domino affected --base origin/develop

# Compare specific commits (useful in CI patch pipelines)
domino affected --base abc123 --head def456

# Output as JSON
domino affected --json

# Enable debug logging
domino affected --debug

# Generate a detailed report
domino affected --report report.html
```

### Options

- `-b, --base <BRANCH>`: Base branch to compare against (default: `origin/main`, or `origin/master` when only that exists)
- `--head <COMMIT>`: Head commit to compare (defaults to working tree)
- `--all`: Show all projects regardless of changes
- `--json`: Output results as JSON
- `--report <PATH>`: Generate a detailed analysis report
- `-d, --debug`: Enable debug logging (to stderr)
- `--ci`: Log only errors, even with `--debug`
- `--profile`: Print performance counters (also `DOMINO_PROFILE=1`)
- `--cwd <PATH>`: Set the current working directory
- `--lockfile-strategy <STRATEGY>`: Lockfile change detection strategy (default: `direct`)
- `--root-tsconfig-strategy <STRATEGY>`: How a `tsconfig.base.json` change affects projects: `aliases`, `all` or `none` (default: `aliases`)

Results go to stdout and logs to stderr. With `--json`, the output is an array of project names. The exit code is 0 on success, 1 on failure and 2 for a command-line usage error.

### Lockfile Change Detection

domino automatically detects when your lockfile changes and identifies which projects are affected by dependency version updates. This works with the lockfiles below. If a workspace has several, the first in this order is used. Lockfiles over 256 MB are not analyzed.

| Package Manager | Lockfile            |
| --------------- | ------------------- |
| npm             | `package-lock.json` |
| yarn            | `yarn.lock`         |
| pnpm            | `pnpm-lock.yaml`    |
| bun             | `bun.lock`          |

Three strategies are available via `--lockfile-strategy`:

- **`none`** — Ignore lockfile changes entirely
- **`direct`** (default) — Mark projects that directly import an affected dependency
- **`full`** — Like `direct`, but also traces the full reference chain (e.g. if `lib-a` changed and `ProjectA` imports it, `full` follows all re-exports of `lib-a` symbols to find additional affected projects)

The detection is transitive: if a deeply nested dependency changes, domino walks the reverse dependency graph to find which direct dependency was affected, then finds all projects importing that dependency.

```bash
# Default: detect lockfile changes with "direct" strategy
domino affected

# Disable lockfile detection
domino affected --lockfile-strategy none

# Full reference chain tracing
domino affected --lockfile-strategy full
```

## Node.js API

```js
const { discoverProjects, findAffected } = require('@front-ops/domino') // ESM `import` works too

const cwd = process.cwd()
const { affectedProjects } = findAffected({
  cwd,
  base: 'origin/main',
  projects: discoverProjects(cwd),
})
```

Both functions are synchronous and throw on failure. `findAffected` options:

- `cwd`, `base`, `projects` (required). `base` is used as given.
- `head`: commit to compare (defaults to the working tree)
- `lockfileStrategy`: `'none'`, `'direct'` (default) or `'full'`
- `rootTsconfigStrategy`: `'aliases'` (default), `'all'` or `'none'`
- `enableProfiling`: boolean

The full types are in [`index.d.ts`](index.d.ts). The Node.js API does not print the warnings the CLI logs.

## How It Works

1. **Git Diff Analysis**: Detects which files and specific lines have changed
2. **Semantic Parsing**: Parses all TypeScript/JavaScript files with the built-in parser
3. **Symbol Resolution**: Identifies which symbols (functions, classes, constants) were modified
4. **Reference Finding**: Recursively finds all cross-file references to those symbols
5. **Lockfile Analysis**: Detects dependency version changes and traces affected imports
6. **Project Mapping**: Maps affected files to their owning projects
7. **Implicit Dependencies**: Expands Nx `implicitDependencies` against known project **names**, including glob patterns (`app-*`, `integration-*-module`) and `!` exclusions — same idea as Nx/minimatch, not path globs
8. **Target Config Links**: Follows projects named in a `project.json` target's `inputs` (`{ "input": "production", "projects": ["shared-config"] }`) and `dependsOn` (`{ "projects": ["api"], "target": "build" }`, or the `"api:build"` string form), which create no project-graph edge of their own. `nx.json` `targetDefaults` supply those fields for targets a project declares without setting them, with Nx's key precedence (executor, then target name, then target-name glob, matched minimatch-style); a project's own field wins. The `self` and `dependencies` keywords add no link, tag selectors (`tag:x`) and extglob keys (`@(a|b)`) are not supported, and `filter`s on array-form `targetDefaults` entries are not evaluated (their links always apply, and a fully filtered key does not hide the next one). Target config declared in `package.json#nx`, and targets inferred by Nx plugins, are not read.

## Benchmarks

`bench/benchmark.py` generates synthetic Nx monorepos, checks that the Rust 2.x and Blood binaries report the same projects, and times both:

```bash
# Build the 2.x binary from a 2.x release tag with `cargo build --release`
python3 bench/parity_test.py --blood ./domino --rust /path/to/domino-rust
python3 bench/benchmark.py --blood ./domino --rust /path/to/domino-rust --runs 7
```

Median wall time on a 4-vCPU Linux x86_64 machine (Intel Xeon 2.00 GHz), 7 interleaved runs. These were measured on an earlier revision of the Blood code; re-run the script for current numbers.

| Scenario                                                 | Rust 2.x |    Blood |
| -------------------------------------------------------- | -------: | -------: |
| Small (12 projects, 60 files): core cascade              |  39.7 ms |  23.2 ms |
| Medium (60 projects, 600 files): multi-file change       | 204.8 ms |  82.2 ms |
| Large (200 projects, 2,400 files): leaf change           | 447.7 ms | 210.5 ms |
| Large (200 projects, 2,400 files): core cascade          | 480.7 ms | 221.8 ms |
| Large (200 projects, 2,400 files): multi-file change     | 617.8 ms | 237.8 ms |
| Large (200 projects, 2,400 files): lockfile, `full`      | 517.2 ms | 232.5 ms |
| Large (200 projects, 2,400 files): root tsconfig alias   | 649.2 ms | 294.7 ms |

The script also reports peak RSS. At the small scale that figure is near the measuring harness's own floor, so read it as an upper bound. No memory numbers are listed here because the measurement method has changed since they were last taken.

## Architecture

- **Core algorithm** (`src/core.blood`): orchestrates affected detection
- **Git integration** (`src/git.blood`): parses diffs into changed files and lines
- **Workspace discovery** (`src/workspace/`): Nx, Turborepo, Rush and npm/yarn/pnpm/bun workspaces
- **Parser and resolver** (`src/oxc/`): lexer, parser, scope analysis and module resolution, modelled on the parts of [Oxc](https://github.com/oxc-project/oxc) domino used before
- **Semantic analysis** (`src/semantic/`): workspace import index, cross-file reference tracking, asset references
- **Lockfile analysis** (`src/lockfile.blood`): finds changed dependencies and the files importing them
- **Node.js addon** (`napi/`): a C Node-API shim over the Blood code

## Development

```bash
blood check                  # type-check
blood lint
blood test                   # Blood unit tests
npm run build                # CLI and addon
npm test                     # tests in __test__/
python3 bench/parity_test.py --blood ./domino
node --test tests/*.test.js  # release and packaging scripts
```

## License

MIT - see [LICENSE](LICENSE).

## Credits

This is a port of the original [traf](https://github.com/lemonade-hq/traf) TypeScript implementation. The parser and resolver follow the behavior of [Oxc](https://github.com/oxc-project/oxc) and [oxc_resolver](https://github.com/oxc-project/oxc-resolver).
