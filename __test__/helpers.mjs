// Shared scaffolding for the JavaScript port of the former Rust integration and CLI tests.
//
// Every test builds its own temporary git repository, so test files can run in parallel.
// The library under test is `../index.js` (override the addon with NAPI_RS_NATIVE_LIBRARY_PATH)
// and the CLI is DOMINO_BIN (default `../domino`).
//
// Names follow the Rust originals (snake_case) so that the ported test bodies stay comparable.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverProjects, findAffected } from '../index.js'

export { existsSync, renameSync, symlinkSync, dirname, join }

const here = dirname(fileURLToPath(import.meta.url))

export const DOMINO_BIN = resolve(
  process.env.DOMINO_BIN || join(here, '..', process.platform === 'win32' ? 'domino.exe' : 'domino'),
)

// ---------------------------------------------------------------------------
// Files and git
// ---------------------------------------------------------------------------

const tempDirs = []
process.on('exit', () => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Windows can keep a handle open for a moment; a leftover temp dir is harmless.
    }
  }
})

/** A fresh temporary directory in canonical form, removed when the test process exits. */
export function tempdir() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'domino-test-')))
  tempDirs.push(dir)
  return dir
}

/** Write a file, creating the directories above it. */
export function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

export const read = (path) => readFileSync(path, 'utf8')

/** Write each file of `{ path: contents }` under `root`; null deletes it. */
export function apply_files(root, files) {
  for (const [path, contents] of Object.entries(files)) {
    if (contents === null) rmSync(join(root, path))
    else write(join(root, path), contents)
  }
}

function runGit(dir, args) {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed:\n${result.stderr || result.error}`)
  }
  // Not String.trim(): that would also strip a byte order mark, which some tests assert on.
  return result.stdout.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')
}

/** Run git in `dir`. `init` also pins the branch name and the settings the tests depend on. */
export function git_in(dir, args) {
  const output = runGit(dir, args)
  if (args[0] === 'init') {
    runGit(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    for (const [key, value] of [
      ['user.name', 'Test'],
      ['user.email', 'test@example.com'],
      ['commit.gpgsign', 'false'],
      ['core.autocrlf', 'false'],
    ]) {
      runGit(dir, ['config', key, value])
    }
  }
  return output
}

/** A git command whose failure the test tolerates. */
export const try_git = (dir, args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })

/**
 * A new repository with `files` and the symlinks `links` (path to target) committed on `main`.
 * Afterwards the git `config` is set and `ignored` (untracked build output) is written.
 */
export function commit_files(files, { links = {}, config = {}, ignored = {} } = {}) {
  const root = tempdir()
  git_in(root, ['init', '-q'])
  apply_files(root, files)
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(root, path))
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'initial'])
  for (const [key, value] of Object.entries(config)) git_in(root, ['config', key, value])
  apply_files(root, ignored)
  return root
}

export const range = (start, end) => Array.from({ length: end - start }, (_, i) => start + i)
export const isEmpty = (value) => value.length === 0
export const J = (base, part) => (Array.isArray(base) ? base.join(part) : join(base, part))
export function dedup(array) {
  const unique = [...new Set(array)]
  array.length = 0
  array.push(...unique)
}

// ---------------------------------------------------------------------------
// Library and CLI
// ---------------------------------------------------------------------------

export const discover_projects = (root) => discoverProjects(root)
export const find_affected = (config) => findAffected(config)

export function runCli(cwd, args, env = {}, timeout = 60_000) {
  const childEnv = { ...process.env, ...env }
  if (!('DOMINO_PROFILE' in env)) delete childEnv.DOMINO_PROFILE
  const result = spawnSync(DOMINO_BIN, args, { cwd, env: childEnv, encoding: 'utf8', timeout })
  if (result.error) throw result.error
  return result
}

/**
 * Commit `files` (see `commit_files` for `setup`), apply `change` to the working tree without
 * committing it, run `affected --base main --json` and compare the sorted projects with `expected`.
 *
 * `change` is `{ path: contents }` (see `apply_files`) or a function of the workspace root. `stage`
 * runs `git add` after the change. `subdir` is where in the git repository the workspace is: `files`,
 * `change` and the CLI's working directory are relative to it.
 */
export function assert_affected(
  files,
  change,
  expected,
  { args = [], env, timeout = 20_000, subdir = '', stage = false, ...setup } = {},
) {
  const placed = Object.entries(files).map(([path, contents]) => [join(subdir, path), contents])
  const repo = commit_files(Object.fromEntries(placed), setup)
  const root = join(repo, subdir)
  if (typeof change === 'function') change(root)
  else apply_files(root, change)
  if (stage) git_in(repo, ['add', '-A'])
  const result = runCli(root, ['affected', '--base', 'main', '--json', ...args], env, timeout)
  assert.equal(result.status, 0, result.stderr)
  assert.notEqual(result.stdout.trim(), '', 'no output at all: no project was discovered')
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), expected)
}

/**
 * The CLI equivalent of the Rust `find_affected_with_report`: run with `--report` and read the
 * JSON metadata embedded in the HTML. The CLI discovers projects itself, so this refuses to run
 * when discovery would not give the project names the test asked for.
 */
export function find_affected_with_report(config) {
  assert.deepStrictEqual(
    discoverProjects(config.cwd)
      .map((p) => p.name)
      .sort(),
    config.projects.map((p) => p.name).sort(),
    'the CLI must discover the same projects as the test configured',
  )
  const out = join(tempdir(), 'report.html')
  const args = ['affected', '--base', config.base, '--json', '--report', out]
  if (config.head) args.push('--head', config.head)
  if (config.lockfileStrategy) args.push('--lockfile-strategy', config.lockfileStrategy)
  if (config.rootTsconfigStrategy) args.push('--root-tsconfig-strategy', config.rootTsconfigStrategy)
  const result = runCli(config.cwd, args)
  assert.equal(result.status, 0, result.stderr)

  const html = read(out)
  const meta = html.match(/<script type="application\/json" id="domino-meta">([\s\S]*?)<\/script>/)
  assert.ok(meta, 'the report must embed the #domino-meta block')
  const report = JSON.parse(meta[1].replaceAll('<\\/', '</'))
  report.global_triggers = (report.globalTriggers ?? []).map((t) => ({ ...t, named_input: t.namedInput }))
  return { affectedProjects: JSON.parse(result.stdout), report, html }
}

/** Project files that make Nx discovery yield the given hand-built `[name, sourceRoot]` projects. */
export function nx_project_files(projects) {
  return [
    ['nx.json', '{}\n'],
    ...projects.map(({ name, sourceRoot }) => [
      `${dirname(sourceRoot).replaceAll('\\', '/')}/project.json`,
      JSON.stringify({ name, sourceRoot }),
    ]),
  ]
}

// ---------------------------------------------------------------------------
// Fixtures shared by the CLI case files
// ---------------------------------------------------------------------------

/** The contents of a `project.json`. */
export const project_json = (name, sourceRoot = `libs/${name}/src`, extra = {}) =>
  JSON.stringify({ name, sourceRoot, ...extra })

/** A file that imports `name` from the app file, `@r/app`. */
export const app_consumer = (name) =>
  name === 'default'
    ? "import probe from '@r/app';\nexport const z = probe;\n"
    : `import { ${name} } from '@r/app';\nexport type Z = typeof ${name};\nexport const z = ${name};\n`

/** `inner`, wrapped `depth` times by `wrap`. */
export const nested = (depth, inner, wrap) => {
  let out = inner
  for (let i = 0; i < depth; i++) out = wrap(out)
  return out
}

/** Two packages, `b` importing from `a`, without the files that make them a workspace. */
export const PACKAGES = {
  'packages/a/package.json': JSON.stringify({ name: 'a' }),
  'packages/a/index.ts': 'export const a = 1;\n',
  'packages/b/package.json': JSON.stringify({ name: 'b' }),
  'packages/b/index.ts': "import { a } from '../a/index';\nexport const b = a;\n",
}
export const CHANGE_A = { 'packages/a/index.ts': 'export const a = 2;\n' }

/** The files that declare a workspace with the given globs, by kind of workspace. */
export const WORKSPACE_FILES = {
  npm: (globs) => ({ 'package.json': JSON.stringify({ name: 'root', workspaces: globs }) }),
  'npm object form': (globs) => ({
    'package.json': JSON.stringify({ name: 'root', workspaces: { packages: globs } }),
  }),
  pnpm: (globs) => ({
    'package.json': JSON.stringify({ name: 'root' }),
    'pnpm-workspace.yaml': `packages:\n${globs.map((glob) => `  - '${glob}'\n`).join('')}`,
  }),
  turbo: (globs) => ({ 'turbo.json': '{}', 'package.json': JSON.stringify({ name: 'root', workspaces: globs }) }),
}

export const PNPM_ALIAS_WORKSPACE = {
  'package.json': '{}',
  'pnpm-workspace.yaml': 'x: &globs\n  - packages/*\npackages: *globs\n',
}

/** A `rush.json` for `PACKAGES`, with project folders `<prefix>packages/<name>`. */
export const rush_json = (prefix, comment = '') =>
  `${comment}${JSON.stringify({
    projects: ['a', 'b'].map((n) => ({ packageName: n, projectFolder: `${prefix}packages/${n}` })),
  })}\n`

// ---------------------------------------------------------------------------
// The three-project monorepo fixture
// ---------------------------------------------------------------------------

const FIXTURE_FILES = [
  [
    'nx.json',
    `{}
`,
  ],
  [
    'tsconfig.base.json',
    `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@monorepo/proj1": ["proj1/index.ts"],
      "@monorepo/proj1/*": ["proj1/*"],
      "@monorepo/proj2": ["proj2/index.ts"],
      "@monorepo/proj2/*": ["proj2/*"],
      "@monorepo/proj3": ["proj3/index.ts"],
      "@monorepo/proj3/*": ["proj3/*"]
    }
  }
}
`,
  ],
  [
    'tsconfig.json',
    `{
  "extends": "./tsconfig.base.json"
}
`,
  ],
  [
    'proj1/project.json',
    `{
  "name": "proj1",
  "sourceRoot": "proj1",
  "targets": {
    "build": {
      "options": {
        "tsConfig": "proj1/tsconfig.json"
      }
    }
  }
}
`,
  ],
  [
    'proj1/tsconfig.json',
    `{
  "extends": "../tsconfig.base.json"
}
`,
  ],
  [
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  ],
  [
    'proj2/project.json',
    `{
  "name": "proj2",
  "sourceRoot": "proj2",
  "targets": {
    "build": {
      "options": {
        "tsConfig": "proj2/tsconfig.json"
      }
    }
  }
}
`,
  ],
  [
    'proj2/tsconfig.json',
    `{
  "extends": "../tsconfig.base.json"
}
`,
  ],
  [
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}

const Decorator = () => (target: typeof MyClass) => target;

@Decorator()
export class MyClass {
  constructor() {
    proj1();
  }
}
`,
  ],
  [
    'proj2/lazy-loader.tsx',
    `import { lazy } from 'react';

export const LazyProj1 = lazy(() => import('@monorepo/proj1'));
`,
  ],
  [
    'proj2/page-wrapper.tsx',
    `import { lazy } from 'react';

const Proj1Page = lazy(() => import('@monorepo/proj1'));

export function PageWrapper() {
  return Proj1Page;
}
`,
  ],
  [
    'proj2/mixed-imports.ts',
    `import { proj1 } from '@monorepo/proj1';

export function useStaticProj1() {
  return proj1();
}

export async function useDynamicProj1() {
  const mod = await import('@monorepo/proj1');
  return mod.proj1();
}
`,
  ],
  [
    'proj3/project.json',
    `{
  "name": "proj3",
  "sourceRoot": "proj3",
  "implicitDependencies": ["proj1"],
  "targets": {
    "build": {
      "options": {
        "tsConfig": "proj3/tsconfig.json"
      }
    }
  }
}
`,
  ],
  [
    'proj3/tsconfig.json',
    `{
  "extends": "../tsconfig.base.json"
}
`,
  ],
  [
    'proj3/index.ts',
    `import { anotherFn } from '@monorepo/proj2';

export function proj3() {
  return anotherFn();
}
`,
  ],
  [
    'proj3/dynamic-loader.tsx',
    `export async function loadProj1() {
  const mod = await import('@monorepo/proj1');
  return mod.proj1();
}

export async function loadProj2() {
  const mod = await import('@monorepo/proj2');
  return mod.proj2();
}
`,
  ],
  // Keeps the directory present so tests can write assets outside any project
  ['shared-assets/.gitkeep', ''],
]

/** A fresh copy of the fixture, committed on `main`. */
export function fixture_repo() {
  const root = tempdir()
  git_in(root, ['init', '-q'])
  for (const [path, contents] of FIXTURE_FILES) write(join(root, path), contents)
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'Initial commit'])
  return root
}

export function fixture_projects() {
  return ['proj1', 'proj2', 'proj3'].map((name) =>
    make_project(name, name, name, {
      tsConfig: `${name}/tsconfig.json`,
      implicitDependencies: name === 'proj3' ? ['proj1'] : [],
    }),
  )
}

/** A fixture repo checked out on its own branch. */
export class TestBranch {
  constructor(name) {
    this.root = fixture_repo()
    this.git('checkout', '-q', '-b', name)
  }

  git(...args) {
    return git_in(this.root, args)
  }

  make_change(file, content) {
    write(join(this.root, file), content)
    this.git('add', file)
    if (this.git('status', '--porcelain') !== '') this.git('commit', '-q', '-m', `Change ${file}`)
  }

  get_affected() {
    return find_affected({
      cwd: this.root,
      base: 'main',
      projects: fixture_projects(),
      lockfileStrategy: 'none',
    }).affectedProjects
  }

  run_domino(args) {
    return runCli(this.root, args, { RUST_LOG: 'off' })
  }

  run_domino_with_env(args, env) {
    return runCli(this.root, args, env)
  }
}

/** A two-library Nx monorepo, checked out on `test-branch`. */
export class TempNxRepo {
  constructor(nxJson) {
    const root = tempdir()
    this.root = root
    git_in(root, ['init', '-q'])
    write(join(root, 'nx.json'), nxJson)
    write(join(root, 'libs/lib-a/project.json'), '{ "name": "lib-a", "sourceRoot": "libs/lib-a/src" }')
    write(join(root, 'libs/lib-a/src/index.ts'), 'export const a = 1;\n')
    write(join(root, 'libs/lib-b/project.json'), '{ "name": "lib-b" }')
    write(join(root, 'libs/lib-b/src/index.ts'), 'export const b = 2;\n')
    // A workspace-root config file that might be a global input
    write(join(root, 'babel.config.json'), '{}')
    git_in(root, ['add', '.'])
    git_in(root, ['commit', '-q', '-m', 'init'])
    git_in(root, ['checkout', '-q', '-b', 'test-branch'])
  }

  change_and_commit(file, content) {
    write(join(this.root, file), content)
    git_in(this.root, ['add', file])
    git_in(this.root, ['commit', '-q', '-m', `change ${file}`])
  }

  get_affected() {
    return find_affected({
      cwd: this.root,
      base: 'main',
      projects: discover_projects(this.root),
      lockfileStrategy: 'none',
    }).affectedProjects
  }

  get_html_report() {
    return find_affected_with_report({
      cwd: this.root,
      base: 'main',
      projects: discover_projects(this.root),
      lockfileStrategy: 'none',
    }).html
  }
}

// ---------------------------------------------------------------------------
// Scaffolds for individual test groups
// ---------------------------------------------------------------------------

// ===========================================================================
// Lockfile change detection integration tests
// ===========================================================================
export function setup_lockfile_test_repo() {
  const root = tempdir()
  // Create project structure:
  //   proj-a/src/index.ts  - imports from "lib-a"
  //   proj-b/src/index.ts  - imports from proj-a (re-export of lib-a usage)
  //   proj-c/src/index.ts  - no lib-a dependency
  const proj_a_src = J(root, 'proj-a/src')
  const proj_b_src = J(root, 'proj-b/src')
  const proj_c_src = J(root, 'proj-c/src')
  // proj-a: imports from the external package "lib-a"
  write(
    J(proj_a_src, 'index.ts'),
    `import { helper } from 'lib-a';

export function useHelper() {
  return helper();
}
`,
  )
  // proj-b: imports from proj-a (re-exports helper usage)
  write(
    J(proj_b_src, 'index.ts'),
    `import { useHelper } from '../../proj-a/src/index';

export function main() {
  return useHelper();
}
`,
  )
  // proj-c: standalone, no lib-a dependency
  write(
    J(proj_c_src, 'index.ts'),
    `export function standalone() {
  return 'no deps';
}
`,
  )
  // Root package.json
  write(J(root, 'package.json'), '{"dependencies": {"lib-a": "^1.0.0"}}')
  // Initial package-lock.json with lib-a@1.0.0
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": {
      "dependencies": { "lib-a": "^1.0.0" }
    },
    "node_modules/lib-a": {
      "version": "1.0.0",
      "dependencies": { "lib-nested": "^1.0.0" }
    },
    "node_modules/lib-nested": {
      "version": "1.0.0"
    }
  }
}`,
  )
  // Init git repo
  git_in(root, ['init'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  return root
}
export function lockfile_projects() {
  return [make_project('proj-a', 'proj-a'), make_project('proj-b', 'proj-b'), make_project('proj-c', 'proj-c')]
}
/// Scaffold a two-package monorepo where `app` imports `widget` from `lib`, then
/// return the temp dir (kept alive by the caller), its canonical root, and a
/// ready `TrueAffectedConfig`. `lib_src` is the initial contents of
/// `libs/lib/src/index.ts`.
export function scaffold_lib_app_repo(lib_src) {
  const root = tempdir()
  const lib_dir = J(root, 'libs/lib/src')
  const app_dir = J(root, 'apps/app/src')
  write(J(lib_dir, 'index.ts'), lib_src)
  write(
    J(app_dir, 'main.ts'),
    `import { widget } from '@scope/lib';

export function run() {
  return widget();
}
`,
  )
  write(
    J(root, 'tsconfig.base.json'),
    `{
  "compilerOptions": {
    "paths": {
      "@scope/lib": ["libs/lib/src/index.ts"]
    }
  }
}`,
  )
  git_in(root, ['init'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [make_project('lib', 'libs/lib/src'), make_project('app', 'apps/app/src')],
    lockfileStrategy: 'none',
  }
  return [root, config]
}
// ===========================================================================
// Turborepo workspace integration tests
// ===========================================================================
/// Scaffold a self-contained Turborepo-style monorepo:
///
/// ```text
///   package.json           workspaces: ["packages/*"]
///   tsconfig.base.json     path alias @repo/ui -> packages/ui/src/index.ts
///   .env                   candidate globalDependency
///   packages/ui            exports helper()
///   packages/app           imports helper() from @repo/ui
///   packages/tools         standalone, no relation to ui/app
/// ```
///
/// `turbo_config` is written to `turbo_filename` (turbo.json or turbo.jsonc).
/// The repo is committed on `main`; callers create a feature branch.
export function setup_turbo_repo(turbo_filename, turbo_config) {
  const root = tempdir()
  const ui_src = J(root, 'packages/ui/src')
  const app_src = J(root, 'packages/app/src')
  const tools_src = J(root, 'packages/tools/src')
  write(
    J(root, 'package.json'),
    `{
  "name": "turbo-root",
  "private": true,
  "workspaces": ["packages/*"]
}`,
  )
  write(
    J(root, 'tsconfig.base.json'),
    `{
  "compilerOptions": {
    "paths": {
      "@repo/ui": ["packages/ui/src/index.ts"]
    }
  }
}`,
  )
  write(
    J(root, '.env'),
    `API_URL=https://example.test
`,
  )
  write(J(root, turbo_filename), turbo_config)
  write(J(root, 'packages/ui/package.json'), '{"name": "@repo/ui", "version": "0.0.0"}')
  write(
    J(ui_src, 'index.ts'),
    `export function helper() {
  return 'original';
}
`,
  )
  write(J(root, 'packages/app/package.json'), '{"name": "@repo/app", "version": "0.0.0"}')
  write(
    J(app_src, 'index.ts'),
    `import { helper } from '@repo/ui';

export function run() {
  return helper();
}
`,
  )
  write(J(root, 'packages/tools/package.json'), '{"name": "@repo/tools", "version": "0.0.0"}')
  write(
    J(tools_src, 'index.ts'),
    `export function standalone() {
  return 'unrelated';
}
`,
  )
  git_in(root, ['init', '-q'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'initial'])
  return root
}
/// Projects of the scaffolded turbo repo, declared explicitly so that tests of import tracing do
/// not depend on discovery.
export function turbo_projects() {
  return ['app', 'tools', 'ui'].map((pkg) => make_project(`@repo/${pkg}`, `packages/${pkg}`))
}
export function turbo_config_for(root, projects, base) {
  return { cwd: root, base, projects, lockfileStrategy: 'none' }
}
// ---------------------------------------------------------------------------
// Barrel-file / re-export characterization tests
//
// These pin down the behavior of the "reverse re-export" traversal in
// `ReferenceFinder::find_refs_recursive`: given a changed symbol, find the
// barrel files that re-export it and keep following the chain to consumers.
// They are deliberately behavior-focused (public `find_affected` API) so they
// stay green across refactors of the underlying indexing strategy.
// ---------------------------------------------------------------------------
export function scaffold_repo(files) {
  const root = tempdir()
  for (const [rel, contents] of files) {
    write(J(root, rel), contents)
  }
  git_in(root, ['init'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  return root
}
/** A project with no declared dependencies or targets, plus the fields in `extra`. */
export function make_project(name, root, source_root = root, extra = {}) {
  return {
    name,
    root,
    sourceRoot: source_root,
    implicitDependencies: [],
    configDependencies: [],
    targets: [],
    ...extra,
  }
}
export function affected_in(root, projects) {
  const config = { cwd: root, base: 'main', projects, lockfileStrategy: 'none' }
  return find_affected(config).affectedProjects
}
/// Fixture for the shared-mid tests: two core files `a_file` / `b_file`
/// (exporting `a` / `b`), a mid lib whose `midA` uses `a` and `midB` uses `b`
/// behind a barrel, and two-hop chains `x -> x2` (via `midA`) and `y -> y2`
/// (via `midB`). Every changed file reaches the same mid file, but through a
/// different symbol, so a visited set keyed by file alone would drop one chain.
///
/// Each element of `scenarios` is a list of changed files; every scenario is
/// committed on its own branch off `main` in one repo, so report paths are
/// comparable across scenarios.
///
/// Unlike the Rust original this also commits nx.json and project.json files, so that the CLI
/// (used for reports) discovers the same projects.
export function shared_mid_repo(a_file, b_file, scenarios) {
  const paths = Object.fromEntries(
    ['core', 'mid', 'x', 'y', 'x2', 'y2'].map((n) => [`@scope/${n}`, [`libs/${n}/src/index.ts`]]),
  )
  delete paths['@scope/x2']
  delete paths['@scope/y2']
  const tsconfig = JSON.stringify({ compilerOptions: { baseUrl: '.', paths } }, null, 2)
  const a_path = `libs/core/src/${a_file}.ts`
  const b_path = `libs/core/src/${b_file}.ts`
  const files = [
    [a_path, "export const a = () => 'a';\n"],
    [b_path, "export const b = () => 'b';\n"],
    ['libs/core/src/index.ts', `export { a } from './${a_file}';\nexport { b } from './${b_file}';\n`],
    [
      'libs/mid/src/mid.ts',
      "import { a, b } from '@scope/core';\n\nexport const midA = () => a();\nexport const midB = () => b();\n",
    ],
    ['libs/mid/src/index.ts', "export { midA, midB } from './mid';\n"],
    ['libs/x/src/index.ts', "import { midA } from '@scope/mid';\n\nexport const xVal = () => midA();\n"],
    ['apps/x2/src/main.ts', "import { xVal } from '@scope/x';\n\nexport const run = () => xVal();\n"],
    ['libs/y/src/index.ts', "import { midB } from '@scope/mid';\n\nexport const yVal = () => midB();\n"],
    ['apps/y2/src/main.ts', "import { yVal } from '@scope/y';\n\nexport const run = () => yVal();\n"],
    ['tsconfig.base.json', tsconfig],
    ...nx_project_files(shared_mid_projects()),
  ]
  const root = scaffold_repo(files)
  for (const [branch, changed] of scenarios) {
    git_in(root, ['checkout', '-q', 'main'])
    git_in(root, ['checkout', '-q', '-b', branch])
    for (const which of changed) {
      const [rel, contents] = {
        a: [a_path, "export const a = () => 'a2';\n"],
        b: [b_path, "export const b = () => 'b2';\n"],
      }[which]
      write(join(root, rel), contents)
    }
    git_in(root, ['add', '.'])
    git_in(root, ['commit', '-q', '-m', branch])
  }
  return root
}

export function shared_mid_projects() {
  return [
    make_project('core', 'libs/core/src'),
    make_project('mid', 'libs/mid/src'),
    make_project('x', 'libs/x/src'),
    make_project('x2', 'apps/x2/src'),
    make_project('y', 'libs/y/src'),
    make_project('y2', 'apps/y2/src'),
  ]
}
export function shared_mid_config(root) {
  return { cwd: root, base: 'main', projects: shared_mid_projects(), lockfileStrategy: 'none' }
}
export const SHARED_MID_SCENARIOS = [
  ['only-a', ['a']],
  ['only-b', ['b']],
  ['both', ['a', 'b']],
]
/// Commit `content` to `file` on `main` and fast-forward `test-branch` onto it,
/// so a later change on `test-branch` diffs as a modification, not an addition.
export function commit_on_main(repo, file, content) {
  const root = repo.root
  git_in(root, ['checkout', '-q', 'main'])
  write(J(root, file), content)
  git_in(root, ['add', file])
  git_in(root, ['commit', '-q', '-m', `add ${file}`])
  git_in(root, ['checkout', '-q', 'test-branch'])
  git_in(root, ['merge', '-q', '--ff-only', 'main'])
}
/// Commit every `(path, content)` in `files` on `main` in one commit and
/// fast-forward `test-branch` onto it.
export function commit_files_on_main(repo, files) {
  const root = repo.root
  git_in(root, ['checkout', '-q', 'main'])
  for (const [file, content] of files) write(J(root, file), content)
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'add files'])
  git_in(root, ['checkout', '-q', 'test-branch'])
  git_in(root, ['merge', '-q', '--ff-only', 'main'])
}
/// Run `repo` with an explicit root-tsconfig strategy, sorted.
export function affected_with_root_tsconfig_strategy(repo, strategy) {
  const config = {
    cwd: repo.root,
    base: 'main',
    projects: discover_projects(repo.root),
    lockfileStrategy: 'none',
    rootTsconfigStrategy: strategy,
  }
  let affected = find_affected(config).affectedProjects
  affected.sort()
  return affected
}
/// `tsconfig.base.json` for the alias fixture, with `extra` spliced into
/// `compilerOptions.paths` and `options` into `compilerOptions`.
export function alias_tsconfig(a_target, extra, options) {
  return `{
  "compilerOptions": {${options}
    "baseUrl": ".",
    "paths": {
      "@acme/a": ["${a_target}"],
      "@acme/a/*": ["libs/lib-a/src/*"],
      "@acme/b": ["libs/lib-b/src/index.ts"],
      "@acme/g": ["libs/lib-g/src/index.ts"],
      "@acme/i": ["libs/lib-i/src/index.ts"],
      "@acme/m": ["libs/lib-m/src/index.ts"]${extra}
    }
  }
}`
}
export const A_INDEX = 'libs/lib-a/src/index.ts'
export const A_OTHER = 'libs/lib-a/src/other.ts'
/// A workspace where many projects reach `@acme/a` in different ways. On top of
/// TempNxRepo's lib-a / lib-b (project names that differ from the aliases):
///
/// - lib-b imports `a` from `@acme/a`; its `b` uses it, its `unrelated` does not
/// - lib-c uses `b`, lib-d uses only `unrelated` (precision: d is not affected)
/// - lib-e side-effect-imports `@acme/a/polyfill` (the `@acme/a/*` alias)
/// - lib-f `require`s `@acme/a`
/// - lib-g `export *`s `@acme/a`; lib-h imports `a` from that barrel
/// - lib-i re-exports `a` as `ia`; lib-j imports `ia`
/// - lib-k imports `@acme/new`, an alias that does not exist yet
/// - lib-l mentions `@acme/a` only in `jest.config.ts`, outside its sourceRoot
/// - lib-m `export *`s lib-g's barrel (`@acme/g`); lib-n imports `a` from it
export function alias_repo() {
  const repo = new TempNxRepo('{}')
  const project = (name) => `{ "name": "${name}", "sourceRoot": "libs/${name}/src" }`
  const projects = ['c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n'].map((n) => {
    const name = `lib-${n}`
    return [`libs/${name}/project.json`, project(name)]
  })
  const tsconfig = alias_tsconfig(A_INDEX, '', '')
  let files = projects.map(([p, c]) => [p, c])
  files.push(
    ...[
      ['tsconfig.base.json', tsconfig],
      [
        A_OTHER,
        `export const a = 2;
export const polyfill = 0;
`,
      ],
      [
        'libs/lib-a/src/polyfill.ts',
        `export const polyfill = 1;
`,
      ],
      ['libs/lib-b/project.json', '{ "name": "lib-b", "sourceRoot": "libs/lib-b/src" }'],
      [
        'libs/lib-b/src/index.ts',
        `import { a } from '@acme/a';

export const b = a + 1;

export const unrelated = 0;
`,
      ],
      [
        'libs/lib-c/src/index.ts',
        `import { b } from '@acme/b';

export const c = b;
`,
      ],
      [
        'libs/lib-d/src/index.ts',
        `import { unrelated } from '@acme/b';

export const d = unrelated;
`,
      ],
      [
        'libs/lib-e/src/index.ts',
        `import '@acme/a/polyfill';

export const e = 1;
`,
      ],
      [
        'libs/lib-f/src/index.ts',
        `const { a } = require('@acme/a');

export const f = a;
`,
      ],
      [
        'libs/lib-g/src/index.ts',
        `export * from '@acme/a';
`,
      ],
      [
        'libs/lib-h/src/index.ts',
        `import { a } from '@acme/g';

export const h = a;
`,
      ],
      [
        'libs/lib-i/src/index.ts',
        `export { a as ia } from '@acme/a';
`,
      ],
      [
        'libs/lib-j/src/index.ts',
        `import { ia } from '@acme/i';

export const j = ia;
`,
      ],
      [
        'libs/lib-k/src/index.ts',
        `import { n } from '@acme/new';

export const k = n;
`,
      ],
      [
        'libs/lib-l/src/index.ts',
        `export const l = 1;
`,
      ],
      [
        'libs/lib-l/jest.config.ts',
        `export default {
  moduleNameMapper: { '@acme/a': '<rootDir>/../lib-a/src/index.ts' },
};
`,
      ],
      [
        'libs/lib-m/src/index.ts',
        `export * from '@acme/g';
`,
      ],
      [
        'libs/lib-n/src/index.ts',
        `import { a } from '@acme/m';

export const n = a;
`,
      ],
    ],
  )
  commit_files_on_main(repo, files)
  return repo
}
/// Every project that reaches `@acme/a` (exact alias) in the fixture.
export const USES_ACME_A = ['lib-b', 'lib-c', 'lib-f', 'lib-g', 'lib-h', 'lib-i', 'lib-j', 'lib-l', 'lib-n']
/// `tsconfig.base.json` for the alias-consumer fixture, with `@acme/a` and
/// `@acme/b` pointing at the given targets.
export function alias_consumer_tsconfig(a_target, b_target) {
  const consumers = ['req', 'side', 'dyn', 'same', 'mixed', 'struct']
    .map(
      (n) => `,
      "@acme/${n}": ["libs/lib-${n}/src/index.ts"]`,
    )
    .join('')
  return `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@acme/a": ["${a_target}"],
      "@acme/b": ["${b_target}"]${consumers}
    }
  }
}`
}
export const B_INDEX = 'libs/lib-b/src/index.ts'
export const B_OTHER = 'libs/lib-b/src/other.ts'
/// A workspace where each lib-X reaches `@acme/a` in one way and lib-X-user
/// imports an export of lib-X:
///
/// - lib-req `require`s `@acme/a`
/// - lib-side side-effect-imports `@acme/a`
/// - lib-dyn dynamically `import()`s `@acme/a`
/// - lib-same imports `a` from `@acme/a` and also `require`s it; the user takes
///   the export built from the `require`
/// - lib-mixed imports `b` from `@acme/b` and `require`s `@acme/a`; the user
///   takes the export built from the `require`
/// - lib-struct only imports `a` from `@acme/a`; the user takes an export that
///   does not use it (precision: lib-struct-user is not affected)
export function alias_consumer_repo() {
  const repo = new TempNxRepo('{}')
  const project = (name) => `{ "name": "${name}", "sourceRoot": "libs/${name}/src" }`
  const libs = ['b', 'req', 'side', 'dyn', 'same', 'mixed', 'struct']
  const projects = libs
    .flatMap((n) => [`lib-${n}`, `lib-${n}-user`])
    .filter((name) => name !== 'lib-b-user')
    .map((name) => [`libs/${name}/project.json`, project(name)])
  const user = (n, export_) => {
    return [
      `libs/lib-${n}-user/src/index.ts`,
      `import { ${export_} } from '@acme/${n}';

export const user = ${export_};
`,
    ]
  }
  const users = [
    user('req', 'req'),
    user('side', 'side'),
    user('dyn', 'loadA'),
    user('same', 'late'),
    user('mixed', 'ma'),
    user('struct', 'unrelated'),
  ]
  const tsconfig = alias_consumer_tsconfig(A_INDEX, B_INDEX)
  let files = projects.concat(users).map(([p, c]) => [p, c])
  files.push(
    ...[
      ['tsconfig.base.json', tsconfig],
      [
        A_OTHER,
        `export const a = 2;
`,
      ],
      [
        B_OTHER,
        `export const b = 3;
`,
      ],
      [
        'libs/lib-req/src/index.ts',
        `const { a } = require('@acme/a');

export const req = a;
`,
      ],
      [
        'libs/lib-side/src/index.ts',
        `import '@acme/a';

export const side = 1;
`,
      ],
      [
        'libs/lib-dyn/src/index.ts',
        `export const loadA = () => import('@acme/a');
`,
      ],
      [
        'libs/lib-same/src/index.ts',
        `import { a } from '@acme/a';
const { a: late } = require('@acme/a');

export const early = a;

export { late };
`,
      ],
      [
        'libs/lib-mixed/src/index.ts',
        `import { b } from '@acme/b';
const { a } = require('@acme/a');

export const mb = b;

export const ma = a;
`,
      ],
      [
        'libs/lib-struct/src/index.ts',
        `import { a } from '@acme/a';

export const sa = a;

export const unrelated = 0;
`,
      ],
    ],
  )
  commit_files_on_main(repo, files)
  return repo
}
export function all_alias_repo_projects() {
  return [
    'lib-a',
    'lib-b',
    'lib-c',
    'lib-d',
    'lib-e',
    'lib-f',
    'lib-g',
    'lib-h',
    'lib-i',
    'lib-j',
    'lib-k',
    'lib-l',
    'lib-m',
    'lib-n',
  ]
}
/// Report for `repo` under the `aliases` root-tsconfig strategy.
export function alias_strategy_report(repo) {
  const config = {
    cwd: repo.root,
    base: 'main',
    projects: discover_projects(repo.root),
    lockfileStrategy: 'none',
    rootTsconfigStrategy: 'aliases',
  }
  return find_affected_with_report(config).report
}
/// Re-targets `@acme/a` in a workspace where lib-x (`@acme/x`) has `source` as
/// its index and each `(project, name)` consumer imports `name` from `@acme/x`,
/// and returns the affected projects.
export function affected_by_retargeting_through(source, consumers) {
  const repo = new TempNxRepo('{}')
  const project = (name) => `{ "name": "${name}", "sourceRoot": "libs/${name}/src" }`
  let owned = [['libs/lib-x/project.json', project('lib-x')]]
  for (const [consumer, name] of consumers) {
    owned.push([`libs/${consumer}/project.json`, project(consumer)])
    owned.push([
      `libs/${consumer}/src/index.ts`,
      `import { ${name} } from '@acme/x';

export const user = ${name};
`,
    ])
  }
  const tsconfig = (a_target) => {
    return `{ "compilerOptions": { "baseUrl": ".", "paths": { "@acme/a": ["${a_target}"], "@acme/x": ["libs/lib-x/src/index.ts"] } } }`
  }
  const base = tsconfig(A_INDEX)
  let files = owned.map(([p, c]) => [p, c])
  files.push(
    ...[
      ['tsconfig.base.json', base],
      [
        A_OTHER,
        `export const a = 2;
`,
      ],
      ['libs/lib-x/src/index.ts', source],
    ],
  )
  commit_files_on_main(repo, files)
  repo.change_and_commit('tsconfig.base.json', tsconfig(A_OTHER))
  return affected_with_root_tsconfig_strategy(repo, 'aliases')
}
// ============================================================================
// Project links declared in target config (inputs / dependsOn)
// ============================================================================
/// A TempNxRepo where lib-b's project.json declares `targets` (on `main`), and a
/// change to lib-a is committed on the test branch. lib-b never imports lib-a,
/// so any edge between them can only come from the target config.
export function affected_after_lib_a_change(lib_b_targets) {
  return affected_after_lib_a_change_with_nx_json('{}', lib_b_targets)
}
export function affected_after_lib_a_change_with_nx_json(nx_json, lib_b_targets) {
  const repo = new TempNxRepo(nx_json)
  commit_on_main(repo, 'libs/lib-b/project.json', `{ "name": "lib-b", "targets": ${lib_b_targets} }`)
  repo.change_and_commit(
    'libs/lib-a/src/index.ts',
    `export const a = 42;
`,
  )
  let affected = repo.get_affected()
  affected.sort()
  return affected
}
// --- targetDefaults ---
export const DEPLOY_DEFAULT_LINKS_LIB_A = `{
  "targetDefaults": {
    "deploy": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
  }
}`
/// Commit `lib_base` as `libs/lib/src/index.ts` byte for byte (no line-ending
/// normalisation), apply `from` -> `to` to it on a feature branch, and return
/// the affected projects. `app-widget` consumes `widget`, `app-other` consumes
/// `other`.
export function affected_after_raw_lib_edit(lib_base, from, to) {
  const root = tempdir()
  const files = [
    [
      '.gitattributes',
      `* -text
`,
    ],
    ['libs/lib/src/index.ts', lib_base],
    [
      'apps/app-widget/src/main.ts',
      `import { widget } from '@scope/lib';

export const useWidget = () => widget();
`,
    ],
    [
      'apps/app-other/src/main.ts',
      `import { other } from '@scope/lib';

export const useOther = () => other();
`,
    ],
    ['tsconfig.base.json', '{ "compilerOptions": { "paths": { "@scope/lib": ["libs/lib/src/index.ts"] } } }'],
  ]
  git_in(root, ['init'])
  for (const [rel, contents] of files) {
    write(J(root, rel), contents)
  }
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  assert.ok(
    git_in(root, ['show', 'HEAD:libs/lib/src/index.ts']).startsWith('\uFEFF'),
    'the committed lib must keep its BOM',
  )
  git_in(root, ['checkout', '-b', 'feature'])
  assert.ok(lib_base.includes(from))
  write(J(root, 'libs/lib/src/index.ts'), lib_base.replaceAll(from, to))
  git_in(root, ['commit', '-am', 'change widget'])
  return affected_in(root, [
    make_project('lib', 'libs/lib/src'),
    make_project('app-widget', 'apps/app-widget/src'),
    make_project('app-other', 'apps/app-other/src'),
  ])
}
export function assert_only_widget_consumer_affected(affected) {
  assert.ok(
    affected.includes('app-widget'),
    `app-widget consumes the changed \`widget\`; got ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('app-other'),
    `app-other consumes the unchanged \`other\`; got ${JSON.stringify(affected)}`,
  )
}
