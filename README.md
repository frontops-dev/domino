<p align="center">
  <img src="https://github.com/user-attachments/assets/012a005f-04e4-480e-8d50-5314bdd04a6d" alt="domino logo" width="120" />
</p>

<h1 align="center">domino</h1>

<p align="center">
  A high-performance <b>Blood</b> implementation of <b>True Affected</b> — semantic change detection for monorepos with a pure-Blood Oxc Core subset (lexer, TS/TSX/JS/JSX parser, scope/reference analyzer, and module resolver).
</p>
<br />

## Blood Rewrite (`blood-rewrite` branch)

This branch replaces the Rust + N-API codebase with pure [Blood](https://github.com/anomalyco/blood) (`toolchain: "0.0.23"`), including a zero-`unsafe`, arena-free pure-Blood implementation of the Oxc Core subset Domino needs (`src/oxc/`). N-API bindings are dropped for now (WebAssembly may be added later).

### Build & Test (Blood `0.0.23`)

```bash
# Type-check, lint, and run unit tests
blood check
blood lint
blood test

# Build optimized native release binary
blood build domino.main --release --opt=3 --lto=full -o ./domino

# Run CLI
./domino affected --base main --json
```

### Parity & Benchmarks (Blood vs Rust)

Measured on 4-vCPU Linux x86_64 (Intel Xeon 2.00 GHz), comparing `cargo build --release` (`opt-level=3`, `lto=true`, `codegen-units=1`, `strip=true`) vs `blood build --release --opt=3 --lto=full` across 7 interleaved trials per case with 100% output parity verified before timing:

| Metric / Scenario | Rust + Oxc | Pure Blood | Delta |
| --- | ---: | ---: | ---: |
| Cold release build | 235s (3m 55s) | 12.7s | **18.5× faster** |
| Stripped binary size | 5.40 MiB | 1.84 MiB | **2.94× smaller** |
| Small (12 proj / 60 files) — core cascade | 39.7 ms (13.8 MB) | 23.2 ms (13.8 MB) | **1.71× faster** |
| Medium (60 proj / 600 files) — multi-file PR | 204.8 ms (82.5 MB) | 82.2 ms (14.0 MB) | **2.49× faster, 5.9× less RAM** |
| Large (200 proj / 2,400 files, 365k LOC) — leaf | 447.7 ms (274.5 MB) | 210.5 ms (45.4 MB) | **2.13× faster, 6.0× less RAM** |
| Large (200 proj / 2,400 files) — core cascade | 480.7 ms (280.4 MB) | 221.8 ms (45.3 MB) | **2.17× faster, 6.2× less RAM** |
| Large (200 proj / 2,400 files) — multi-file PR | 617.8 ms (292.1 MB) | 237.8 ms (45.6 MB) | **2.60× faster, 6.4× less RAM** |
| Large (200 proj / 2,400 files) — lockfile full | 517.2 ms (280.4 MB) | 232.5 ms (46.7 MB) | **2.22× faster, 6.0× less RAM** |
| Large (200 proj / 2,400 files) — tsconfig alias | 649.2 ms (280.4 MB) | 294.7 ms (45.5 MB) | **2.20× faster, 6.2× less RAM** |

Reproduce parity & benchmarks anytime:

```bash
python3 bench/parity_test.py --blood ./domino --rust /path/to/domino-rust
python3 bench/benchmark.py   --blood ./domino --rust /path/to/domino-rust --runs 7
```

## Overview

domino is a drop-in replacement for the TypeScript version of [traf](https://github.com/lemonade-hq/traf), providing semantic change detection at the AST level across Nx, Turborepo, Rush, and generic npm/yarn/pnpm/bun monorepos.

## Features

- **Semantic Change Detection**: Analyzes actual code changes at the AST level, not just file changes
- **Cross-File Reference Tracking**: Follows symbol references across your entire workspace
- **Lockfile Change Detection**: Detects dependency version changes in npm, yarn, pnpm, and bun lockfiles and traces affected projects
- **Pure-Blood Oxc Core (`src/oxc/`)**: Flat byte-offset TS/TSX/JS/JSX lexer, parser, lexical scope/reference analyzer, and zero-syscall in-memory workspace/TS/Node resolver
- **Workspace Support**: Works with Nx, Turborepo, Rush, and generic npm/yarn/pnpm/bun workspaces
- **Global Invalidation**: Honors Nx `namedInputs` workspace-root patterns (e.g. `sharedGlobals`) and Turborepo `globalDependencies` from `turbo.json` / `turbo.jsonc`, so a change to a shared root file marks every project affected
- **Root tsconfig changes**: A change to the workspace-root `tsconfig.base.json` is handled in every workspace type by `--root-tsconfig-strategy`. The default, `aliases`, narrows a change to `compilerOptions.paths` alone: files using an added, removed or re-targeted alias are affected, whether they import it, `require` it, `import()` it, side-effect-import it or re-export it (config and other non-source files in a project root count too; `.git`, `node_modules` and files whose first 8 KiB are not UTF-8 are skipped, and a project rooted at the workspace root is checked through its `sourceRoot` only), and what uses them is traced. An import that binds a name is traced like a changed symbol, through the code using it; a named re-export by its name; an `export *` by every name importers take from the barrel, except names the barrel exports itself; and a file that reaches the alias without a binding has every export traced (as does one that only mentions it in a comment, `jest.mock()` or `declare module`, an accepted over-selection). Any other change (another compiler option, `baseUrl`, `extends`, a child `paths` appearing or vanishing under `extends`, an unparseable file, or an alias key with a `*` other than a trailing `/*`) affects every project. `all` always affects every project; `none` treats the file like any other root file. A `namedInputs` entry that lists the file still invalidates globally whatever the strategy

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

- `--base <BRANCH>`: Base branch to compare against (default: `origin/main`)
- `--head <COMMIT>`: Head commit to compare (defaults to working tree)
- `--all`: Show all projects regardless of changes
- `--json`: Output results as JSON
- `--report <PATH>`: Generate a detailed analysis report
- `--debug`: Enable debug logging
- `--cwd <PATH>`: Set the current working directory
- `--lockfile-strategy <STRATEGY>`: Lockfile change detection strategy (default: `direct`)
- `--root-tsconfig-strategy <STRATEGY>`: How a `tsconfig.base.json` change affects projects: `aliases`, `all` or `none` (default: `aliases`)

### Lockfile Change Detection

domino automatically detects when your lockfile changes and identifies which projects are affected by dependency version updates. This works with all major package managers:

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

## How It Works

1. **Git Diff Analysis**: Detects which files and specific lines have changed
2. **Semantic Parsing**: Parses all TypeScript/JavaScript files using Oxc
3. **Symbol Resolution**: Identifies which symbols (functions, classes, constants) were modified
4. **Reference Finding**: Recursively finds all cross-file references to those symbols
5. **Lockfile Analysis**: Detects dependency version changes and traces affected imports
6. **Project Mapping**: Maps affected files to their owning projects
7. **Implicit Dependencies**: Expands Nx `implicitDependencies` against known project **names**, including glob patterns (`app-*`, `integration-*-module`) and `!` exclusions — same idea as Nx/minimatch, not path globs
8. **Target Config Links**: Follows projects named in a `project.json` target's `inputs` (`{ "input": "production", "projects": ["shared-config"] }`) and `dependsOn` (`{ "projects": ["api"], "target": "build" }`, or the `"api:build"` string form), which create no project-graph edge of their own. `nx.json` `targetDefaults` supply those fields for targets a project declares without setting them, with Nx's key precedence (executor, then target name, then target-name glob, matched minimatch-style); a project's own field wins. The `self` and `dependencies` keywords add no link, tag selectors (`tag:x`) and extglob keys (`@(a|b)`) are not supported, and `filter`s on array-form `targetDefaults` entries are not evaluated (their links always apply, and a fully filtered key does not hide the next one). Target config declared in `package.json#nx`, and targets inferred by Nx plugins, are not read.

## Performance

Thanks to Rust and Oxc, domino is significantly faster than the TypeScript version:

- **Parsing**: 3-5x faster using Oxc
- **Memory**: Lower memory footprint
- **Startup**: Near-instant startup time

## Comparison with TypeScript Version

| Feature      | TypeScript                     | Rust                     |
| ------------ | ------------------------------ | ------------------------ |
| Parser       | ts-morph (TypeScript compiler) | Oxc parser               |
| Speed        | Baseline                       | 3-5x faster              |
| Memory       | Baseline                       | ~50% less                |
| Binary Size  | Requires Node.js + deps        | Single standalone binary |
| Startup Time | ~1-2s                          | <100ms                   |

## Architecture

### Core Components

- **Git Integration** (`src/git.rs`): Parses git diffs to identify changed files and lines
- **Workspace Discovery** (`src/workspace/`): Discovers projects in Nx, Turbo, and generic npm/yarn/pnpm/bun workspaces
- **Semantic Analyzer** (`src/semantic/analyzer.rs`): Uses Oxc to parse and analyze TypeScript/JavaScript
- **Reference Finder** (`src/semantic/reference_finder.rs`): Tracks cross-file symbol references
- **Lockfile Analyzer** (`src/lockfile.rs`): Parses lockfiles, builds reverse dependency graphs, and detects affected packages
- **Core Algorithm** (`src/core.rs`): Orchestrates the affected detection logic

### Key Technologies

- **[Oxc](https://github.com/oxc-project/oxc)**: High-performance JavaScript/TypeScript parser and toolchain
- **oxc_resolver**: Module resolution (used by Rolldown, Nova, knip)
- **clap**: CLI argument parsing
- **git2**: Git integration
- **serde**: JSON/YAML parsing

## Development

### Quick Reference

```bash
# Build (debug)
cargo build

# Build (release)
cargo build --release

# Run tests
cargo test

# Run integration tests (must be serial)
cargo test --test integration_test -- --test-threads=1

# Run from source
cargo run -- affected --all

# Format code
cargo fmt

# Lint code
cargo clippy

# Enable debug logging
RUST_LOG=domino=debug cargo run -- affected
```

## License

MIT - see [LICENSE](LICENSE).

## Credits

This is a Rust port of the original [traf](https://github.com/lemonade-hq/traf) TypeScript implementation.

Built with:

- [Oxc](https://github.com/oxc-project/oxc) - The JavaScript Oxidation Compiler
- [oxc_resolver](https://github.com/oxc-project/oxc-resolver) - Fast module resolution
