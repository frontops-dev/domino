// Workspace discovery, configuration and lockfile cases that no existing test covers.
//
// Run: DOMINO_BIN=/path/to/domino node --test __test__/gaps/config.test.mjs
//
// [regression]  Rust 2.2.2 is right, the first Blood preview was wrong.
// [both]        Rust 2.2.2 and the first Blood preview are both wrong: a pre-existing gap.
// [guard]       The preview is right and nothing tested it (often Rust was wrong).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'

import {
  DOMINO_BIN,
  git_in,
  tempdir,
  write,
} from '../helpers.mjs'

const json = JSON.stringify

function scaffold(files, change) {
  const root = tempdir()
  git_in(root, ['init', '-q'])
  for (const [path, content] of Object.entries(files)) write(join(root, path), content)
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'a'])
  for (const [path, content] of Object.entries(change)) write(join(root, path), content)
  return root
}

function assertAffected(files, change, expected, args = []) {
  const result = spawnSync(DOMINO_BIN, ['affected', '--base', 'main', '--json', ...args], {
    cwd: scaffold(files, change),
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.notEqual(result.stdout.trim(), '', 'no output at all: no project was discovered')
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), [...expected].sort())
}

const project = (name, sourceRoot, extra = {}) => json({ name, sourceRoot, ...extra })

// ---------------------------------------------------------------------------
// Lockfiles. Shapes are copied from files written by npm 10, pnpm 7/8/9/10, yarn 1/4 and bun 1.4.
// ---------------------------------------------------------------------------

/** An Nx workspace with one project per entry of `importers` ({ project: imported package }). */
function lockWorkspace(name, lock, importers, dependencies, extra = {}) {
  const files = {
    'nx.json': '{}',
    'package.json': json({ name: 'root', dependencies }),
    [name]: lock,
    'libs/none/project.json': project('none', 'libs/none/src'),
    'libs/none/src/index.ts': 'export const none = 1;\n',
  }
  for (const [name, specifier] of Object.entries(importers)) {
    files[`libs/${name}/project.json`] = project(name, `libs/${name}/src`)
    files[`libs/${name}/src/index.ts`] = `import x from '${specifier}';\nexport const y = x;\n`
  }
  return { ...files, ...extra }
}

function lockTest(title, name, lock, [before, after], importers, dependencies, expected, extra) {
  test(title, () =>
    assertAffected(
      lockWorkspace(name, lock(before), importers, dependencies, extra),
      { [name]: lock(after) },
      expected,
    ),
  )
}

const V = ['1.0.0', '1.0.1']
const NPM = 'package-lock.json'
const PNPM = 'pnpm-lock.yaml'
const YARN = 'yarn.lock'
const BUN = 'bun.lock'
const DEBUG = { debug: '^4.0.0' }

const npm = (root, packages) =>
  json({ name: 'root', lockfileVersion: 3, requires: true, packages: { '': root, ...packages } }, null, 2)

lockTest(
  '[both] npm: a package that is a direct dependency and also used by another direct dependency',
  NPM,
  (v) =>
    npm(
      { dependencies: { once: '1', wrappy: '1' } },
      { 'node_modules/once': { version: '1.4.0', dependencies: { wrappy: '1' } }, 'node_modules/wrappy': { version: v } },
    ),
  V,
  { 'uses-once': 'once', 'uses-wrappy': 'wrappy' },
  { once: '1', wrappy: '1' },
  ['uses-once', 'uses-wrappy'],
)

lockTest(
  '[both] npm workspaces: dependency declared only by a workspace member',
  NPM,
  (v) =>
    npm(
      { workspaces: ['libs/*'] },
      { 'libs/a': { version: '1.0.0', dependencies: { debug: '4' } }, 'node_modules/a': { resolved: 'libs/a', link: true }, 'node_modules/debug': { version: v } },
    ),
  V,
  { a: 'debug' },
  {},
  ['a'],
)

lockTest(
  '[both] npm: auto-installed peer dependency of a direct dependency',
  NPM,
  (v) =>
    npm(
      { dependencies: { store: '1' } },
      { 'node_modules/store': { version: '1.2.0', peerDependencies: { react: '^18' } }, 'node_modules/react': { version: v, peer: true } },
    ),
  V,
  { a: 'store' },
  { store: '1' },
  ['a'],
)

lockTest(
  '[both] npm: git dependency moves to another commit with the same version',
  NPM,
  (v) =>
    npm(
      { dependencies: { a: 'github:x/a' } },
      { 'node_modules/a': { version: '1.0.0', resolved: `git+ssh://git@github.com/x/a.git#${v}` } },
    ),
  ['aaaa', 'bbbb'],
  { a: 'a' },
  { a: 'github:x/a' },
  ['a'],
)

lockTest(
  '[both] npm lockfileVersion 1: transitive change',
  NPM,
  (v) =>
    json({ lockfileVersion: 1, requires: true, dependencies: { debug: { version: '4.3.4', requires: { ms: '2' } }, ms: { version: v } } }),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

lockTest(
  '[guard] npm: nested copy of a transitive dependency',
  NPM,
  (v) =>
    npm(
      { dependencies: { debug: '4' } },
      { 'node_modules/debug': { version: '4.3.4', dependencies: { ms: '2' } }, 'node_modules/debug/node_modules/ms': { version: v } },
    ),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

const pnpm9 = ({ importer = '.', name, specifier = '^1', version, packages, snapshots, head = '' }) =>
  [
    `lockfileVersion: '9.0'\n\n${head}importers:\n\n  ${importer}:\n    dependencies:\n`,
    `      ${name}:\n        specifier: ${specifier}\n        version: ${version}\n\npackages:\n\n`,
    ...packages.map((key) => `  ${key}:\n    resolution: {integrity: sha512-${key.replace(/\W/g, '')}==}\n\n`),
    'snapshots:\n\n',
    ...Object.entries(snapshots).map(([key, deps]) => {
      const lines = Object.entries(deps).map(([dep, version]) => `      ${dep}: ${version}\n`)
      return lines.length > 0 ? `  ${key}:\n    dependencies:\n${lines.join('')}\n` : `  ${key}: {}\n\n`
    }),
  ].join('')

lockTest(
  '[both] pnpm 9/10: transitive change (dependencies live in `snapshots`)',
  PNPM,
  (v) =>
    pnpm9({ name: 'debug', version: '4.3.4', packages: ['debug@4.3.4', `ms@${v}`], snapshots: { 'debug@4.3.4': { ms: v }, [`ms@${v}`]: {} } }),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

lockTest(
  '[guard] pnpm 9/10: direct change',
  PNPM,
  (v) => pnpm9({ name: 'debug', version: v, packages: [`debug@${v}`], snapshots: { [`debug@${v}`]: {} } }),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

lockTest(
  '[both] pnpm 9/10: npm: alias',
  PNPM,
  (v) =>
    pnpm9({ name: 'al', specifier: 'npm:is-odd@^1', version: `is-odd@${v}`, packages: [`is-odd@${v}`], snapshots: { [`is-odd@${v}`]: {} } }),
  V,
  { a: 'al' },
  { al: 'npm:is-odd@^1' },
  ['a'],
)

lockTest(
  '[both] pnpm 9/10: patchedDependencies hash changes',
  PNPM,
  (h) =>
    pnpm9({
      head: `patchedDependencies:\n  a@1.0.0:\n    hash: ${h}\n    path: patches/a.patch\n\n`,
      name: 'a',
      version: `1.0.0(patch_hash=${h})`,
      packages: ['a@1.0.0'],
      snapshots: { [`a@1.0.0(patch_hash=${h})`]: {} },
    }),
  ['aaaa', 'bbbb'],
  { a: 'a' },
  { a: '1.0.0' },
  ['a'],
)

lockTest(
  '[both] pnpm 9/10: importer moves between two versions that both stay in the lockfile',
  PNPM,
  (v) =>
    pnpm9({ importer: 'libs/a', name: 'a', version: v, packages: ['a@1.0.0', 'a@1.0.1'], snapshots: { 'a@1.0.0': {}, 'a@1.0.1': {} } }),
  V,
  { a: 'a' },
  {},
  ['a'],
)

lockTest(
  '[both] pnpm 8 without workspaces: no `importers`, direct dependencies at the top level',
  PNPM,
  (v) =>
    `lockfileVersion: '6.0'\n\ndependencies:\n  debug:\n    specifier: ^4.0.0\n    version: ${v}\n\npackages:\n\n  /debug@${v}:\n    resolution: {integrity: sha512-${v}==}\n    dev: false\n`,
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

lockTest(
  '[both] pnpm 7: `/name/version` package keys',
  PNPM,
  (v) =>
    `lockfileVersion: 5.4\n\nimporters:\n\n  .:\n    specifiers:\n      debug: ^4.0.0\n    dependencies:\n      debug: ${v}\n\npackages:\n\n  /debug/${v}:\n    resolution: {integrity: sha512-${v}==}\n    dev: false\n`,
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

const yarn1 = (header, v) => `# yarn lockfile v1\n\n\n${header}:\n  version "${v}"\n  resolved "https://r.example/a.tgz"\n`

for (const range of ['^3.0.0 || ^4.0.0', '>=1.0.0 <2.0.0', '1.0.0 - 2.0.0']) {
  lockTest(
    `[both] yarn 1: range with spaces, "${range}"`,
    YARN,
    (v) => yarn1(`"debug@${range}"`, v),
    V,
    { a: 'debug' },
    { debug: range },
    ['a'],
  )
}

lockTest(
  '[both] yarn 1: git dependency moves to another commit with the same version',
  YARN,
  (h) =>
    `# yarn lockfile v1\n\n\n"a@git+https://g.example/a.git":\n  version "1.0.0"\n  resolved "git+https://g.example/a.git#${h}"\n`,
  ['aaaa', 'bbbb'],
  { a: 'a' },
  { a: 'git+https://g.example/a.git' },
  ['a'],
)

test('[both] yarn workspaces: import covered only by peerDependencies of the library', () =>
  assertAffected(
    {
      ...lockWorkspace(YARN, yarn1('react@^18', '18.0.0'), { a: 'react' }, {}),
      'package.json': json({ name: 'root', workspaces: ['libs/*'] }),
      'libs/a/package.json': json({ name: 'a', peerDependencies: { react: '^18' } }),
    },
    { [YARN]: yarn1('react@^18', '18.0.1') },
    ['a'],
  ))

/** bun writes trailing commas, which made Rust give up on every real bun.lock. */
const bun = (packages, dependencies = DEBUG) =>
  `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "root",\n      "dependencies": ${json(dependencies)},\n    },\n  },\n  "packages": {\n${Object.entries(
    packages,
  )
    .map(([key, value]) => `    "${key}": ${json(value)},\n\n`)
    .join('')}  }\n}\n`

lockTest(
  '[guard] bun: direct change in a lockfile with trailing commas',
  BUN,
  (v) => bun({ debug: [`debug@${v}`, '', {}, `sha512-${v}`] }),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

const bunDebug = ['debug@4.3.4', '', { dependencies: { ms: '2' } }, 'sha512-d']

lockTest(
  '[both] bun: transitive change',
  BUN,
  (v) => bun({ debug: bunDebug, ms: [`ms@${v}`, '', {}, `sha512-${v}`] }),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

lockTest(
  '[both] bun: nested copy of a transitive dependency (`debug/ms`)',
  BUN,
  (v) => bun({ debug: bunDebug, ms: ['ms@9.0.0', '', {}, 'sha512-m'], 'debug/ms': [`ms@${v}`, '', {}, `sha512-${v}`] }),
  V,
  { a: 'debug' },
  DEBUG,
  ['a'],
)

const LOCK_IMPORTS = [
  ['re-export of a name', "export { x } from 'debug';\n"],
  ['export *', "export * from 'debug';\n"],
  ['default re-export', "export { default } from 'debug';\n"],
  ['side-effect import', "import 'debug';\nexport const a = 1;\n"],
  ['require()', "const debug = require('debug');\nmodule.exports = debug;\n"],
]
for (const [name, source] of LOCK_IMPORTS) {
  test(`[both] lockfile change reaches a file using the package through: ${name}`, () => {
    const lock = (version) => npm({ dependencies: { debug: '4' } }, { 'node_modules/debug': { version } })
    assertAffected(
      lockWorkspace(NPM, lock('1.0.0'), { a: 'debug' }, DEBUG, { 'libs/a/src/index.ts': source }),
      { [NPM]: lock('1.0.1') },
      ['a'],
    )
  })
}

// ---------------------------------------------------------------------------
// Package workspaces
// ---------------------------------------------------------------------------

const PACKAGES = {
  'packages/a/package.json': json({ name: 'a' }),
  'packages/a/index.ts': 'export const a = 1;\n',
  'packages/b/package.json': json({ name: 'b' }),
  'packages/b/index.ts': "import { a } from '../a/index';\nexport const b = a;\n",
}
const CHANGE_A = { 'packages/a/index.ts': 'export const a = 2;\n' }

const workspaceFiles = {
  npm: (globs) => ({ 'package.json': json({ name: 'root', workspaces: globs }) }),
  'npm object form': (globs) => ({ 'package.json': json({ name: 'root', workspaces: { packages: globs } }) }),
  pnpm: (globs) => ({
    'package.json': json({ name: 'root' }),
    'pnpm-workspace.yaml': `packages:\n${globs.map((glob) => `  - '${glob}'\n`).join('')}`,
  }),
  turbo: (globs) => ({ 'turbo.json': '{}', 'package.json': json({ name: 'root', workspaces: globs }) }),
}

const WORKSPACE_GLOBS = [
  ['[both]', ['./packages/*'], ['a', 'b']],
  ['[both]', ['./packages/a', './packages/b'], ['a', 'b']],
  ['[both]', ['packages/@(a|b)'], ['a', 'b']],
  ['[both]', ['packages/*', '!packages/b'], ['a']],
  ['[guard]', ['packages/*/'], ['a', 'b']],
  ['[guard]', ['{packages,apps}/*'], ['a', 'b']],
  ['[guard]', ['packages/{a,b}'], ['a', 'b']],
]
for (const [kind, files] of Object.entries(workspaceFiles)) {
  for (const [label, globs, expected] of WORKSPACE_GLOBS) {
    test(`${label} ${kind} workspaces ${json(globs)}`, () =>
      assertAffected({ ...PACKAGES, ...files(globs) }, CHANGE_A, expected))
  }
}

test('[guard] workspace root package.json without a name', () =>
  assertAffected(
    { ...PACKAGES, 'package.json': json({ private: true, workspaces: ['packages/*'] }) },
    CHANGE_A,
    ['a', 'b'],
  ))

test('[both] package.json with a byte order mark', () =>
  assertAffected(
    { ...PACKAGES, ...workspaceFiles.npm(['packages/*']), 'packages/a/package.json': `\uFEFF${json({ name: 'a' })}` },
    CHANGE_A,
    ['a', 'b'],
  ))

test('[regression] pnpm-workspace.yaml with a YAML alias for packages', () =>
  assertAffected(
    { ...PACKAGES, 'package.json': '{}', 'pnpm-workspace.yaml': 'x: &globs\n  - packages/*\npackages: *globs\n' },
    CHANGE_A,
    ['a', 'b'],
  ))

const rush = (prefix, comment = '') =>
  `${comment}${json({ projects: ['a', 'b'].map((n) => ({ packageName: n, projectFolder: `${prefix}packages/${n}` })) })}\n`

test('[guard] rush.json with comments', () =>
  assertAffected({ ...PACKAGES, 'rush.json': rush('', '/* Rush */\n// config\n') }, CHANGE_A, ['a', 'b']))

test('[both] rush.json with ./ project folders', () =>
  assertAffected({ ...PACKAGES, 'rush.json': rush('./') }, CHANGE_A, ['a', 'b']))

// ---------------------------------------------------------------------------
// Nx
// ---------------------------------------------------------------------------

const nx = (extra = {}) => ({
  'nx.json': '{}',
  'tsconfig.base.json': json({ compilerOptions: { baseUrl: '.', paths: { '@acme/ui': ['libs/ui/src/index.ts'] } } }),
  'libs/ui/project.json': project('ui', 'libs/ui/src'),
  'libs/ui/src/index.ts': 'export const x = 1;\n',
  'apps/app/project.json': project('app', 'apps/app/src'),
  'apps/app/src/main.ts': "import { x } from '@acme/ui';\nconsole.log(x);\n",
  ...extra,
})
const CHANGE_UI = { 'libs/ui/src/index.ts': 'export const x = 2;\n' }

for (const [label, sourceRoot] of [
  ['[regression]', './libs/ui/src'],
  ['[regression]', 'libs//ui/src'],
  ['[regression]', 'libs/./ui/src'],
]) {
  test(`${label} sourceRoot ${sourceRoot}`, () =>
    assertAffected(nx({ 'libs/ui/project.json': project('ui', sourceRoot) }), CHANGE_UI, ['app', 'ui']))
}

for (const sourceRoot of ['.', './src']) {
  test(`[both] standalone workspace, root project with sourceRoot ${sourceRoot}`, () =>
    assertAffected(
      { 'nx.json': '{}', 'project.json': project('root', sourceRoot), 'src/index.ts': 'export const a = 1;\n' },
      { 'src/index.ts': 'export const a = 2;\n' },
      ['root'],
    ))
}

test('[both] Nx projects that only have a package.json', () =>
  assertAffected({ ...PACKAGES, ...workspaceFiles.npm(['packages/*']), 'nx.json': '{}' }, CHANGE_A, ['a', 'b']))

for (const [name, content] of [
  ['comments and a trailing comma', '{ // ui\n  "name": "ui",\n  "sourceRoot": "libs/ui/src", /* x */\n}\n'],
  ['a byte order mark', `\uFEFF${project('ui', 'libs/ui/src')}`],
  ['a null target', project('ui', 'libs/ui/src', { targets: { build: null } })],
]) {
  test(`[guard] project.json with ${name}`, () =>
    assertAffected(nx({ 'libs/ui/project.json': content }), CHANGE_UI, ['app', 'ui']))
}

const DEPLOY = (implicitDependencies) => ({
  'libs/deploy/project.json': project('deploy', 'libs/deploy/src', { implicitDependencies }),
  'libs/deploy/src/index.ts': 'export {};\n',
})

test('[both] implicitDependencies with a brace pattern', () =>
  assertAffected(nx(DEPLOY(['{ui,core}'])), CHANGE_UI, ['app', 'deploy', 'ui']))

test('[both] implicitDependencies with a tag', () =>
  assertAffected(
    nx({ ...DEPLOY(['tag:scope:ui']), 'libs/ui/project.json': project('ui', 'libs/ui/src', { tags: ['scope:ui'] }) }),
    CHANGE_UI,
    ['app', 'deploy', 'ui'],
  ))

const NAMED_INPUTS = [
  ['[guard]', 'brace pattern', { default: ['{workspaceRoot}/{babel,jest}.config.js'] }],
  ['[both]', 'fileset object', { default: [{ fileset: '{workspaceRoot}/babel.config.js' }] }],
  ['[both]', 'input object', { default: [{ input: 'shared' }], shared: ['{workspaceRoot}/babel.config.js'] }],
]
for (const [label, name, namedInputs] of NAMED_INPUTS) {
  test(`${label} namedInputs: ${name}`, () =>
    assertAffected(
      nx({ 'nx.json': json({ namedInputs }), 'babel.config.js': 'module.exports = 1;\n' }),
      { 'babel.config.js': 'module.exports = 2;\n' },
      ['app', 'ui'],
    ))
}

const negated = (pattern) => json({ namedInputs: { default: ['{projectRoot}/**/*', pattern] } })

test('[both] namedInputs: !{projectRoot}/*.js does not exclude nested files', () =>
  assertAffected(
    nx({ 'nx.json': negated('!{projectRoot}/*.js'), 'libs/ui/src/a.js': 'export const a = 1;\n' }),
    { 'libs/ui/src/a.js': 'export const a = 2;\n' },
    ['ui'],
  ))

test('[both] namedInputs: the spec pattern Nx generates excludes spec files', () =>
  assertAffected(
    nx({
      'nx.json': negated('!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)'),
      'libs/ui/src/a.spec.ts': 'export const a = 1;\n',
    }),
    { 'libs/ui/src/a.spec.ts': 'export const a = 2;\n' },
    [],
  ))

// ---------------------------------------------------------------------------
// Project tsconfig `exclude`: `file` is the only file of app that imports ui
// ---------------------------------------------------------------------------

const NOT_EXCLUDED = ['app', 'ui']
const EXCLUDED = ['ui']
const EXCLUDES = [
  ['[regression]', 'TypeScript globs have no braces', '**/*.{spec,test}.ts', 'src/a.spec.ts', NOT_EXCLUDED],
  ['[both]', '* stays inside one directory', 'src/*.spec.ts', 'src/nested/a.spec.ts', NOT_EXCLUDED],
  ['[both]', 'TypeScript globs have no [classes]', 'src/[id]/**', 'src/i/a.ts', NOT_EXCLUDED],
  ['[both]', 'a directory name excludes its files', 'src/test', 'src/test/a.ts', EXCLUDED],
  ['[both]', 'leading ./', './src/a.spec.ts', 'src/a.spec.ts', EXCLUDED],
  ['[guard]', '** matches zero directories', 'src/**/*.spec.ts', 'src/a.spec.ts', EXCLUDED],
]
for (const [label, name, pattern, file, expected] of EXCLUDES) {
  test(`${label} tsconfig exclude ${pattern}: ${name}`, () =>
    assertAffected(
      nx({
        'apps/app/tsconfig.app.json': json({ exclude: [pattern] }),
        'apps/app/src/main.ts': 'export {};\n',
        [`apps/app/${file}`]: "import { x } from '@acme/ui';\nconsole.log(x);\n",
      }),
      CHANGE_UI,
      expected,
    ))
}

test('[both] tsconfig exclude of a project without sourceRoot', () =>
  assertAffected(
    nx({
      'apps/app/project.json': json({ name: 'app' }),
      'apps/app/tsconfig.app.json': json({ exclude: ['src/**/*.spec.ts'] }),
      'apps/app/src/main.ts': 'export {};\n',
      'apps/app/src/a.spec.ts': "import { x } from '@acme/ui';\nconsole.log(x);\n",
    }),
    CHANGE_UI,
    EXCLUDED,
  ))
