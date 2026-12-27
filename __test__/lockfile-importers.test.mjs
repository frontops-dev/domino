// Which files a lockfile change reaches: the importer that moved to another installed copy, what a
// `require()` exposes, and optional peers. Rust 2.2.2 compares package names only.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { git_in, runCli, tempdir, write } from './helpers.mjs'

const json = JSON.stringify
const project = (name, dir) => json({ name, sourceRoot: `${dir}/src` })

/** `subdir` is where in the git repository the workspace is. */
function assertAffected(files, change, expected, { args = [], subdir = '' } = {}) {
  const repo = tempdir()
  const root = join(repo, subdir)
  const writeAll = (entries) => {
    for (const [path, content] of Object.entries(entries)) write(join(root, path), content)
  }
  git_in(repo, ['init', '-q'])
  writeAll(files)
  git_in(repo, ['add', '.'])
  git_in(repo, ['commit', '-q', '-m', 'a'])
  writeAll(change)
  git_in(repo, ['add', '.'])
  const result = runCli(root, ['affected', '--base', 'main', '--json', ...args])
  assert.equal(result.status, 0, result.stderr)
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), expected)
}

/** Projects `one` and `two` in `apps/` and `root-user`, which has no manifest; all import `dep`. */
const workspace = (dep) => ({
  'nx.json': '{}',
  'package.json': json({ name: 'root', workspaces: ['apps/*'] }),
  ...Object.fromEntries(
    [
      ['one', 'apps/one'],
      ['two', 'apps/two'],
      ['root-user', 'libs/root-user'],
    ].flatMap(([name, dir]) => [
      [`${dir}/project.json`, project(name, dir)],
      [`${dir}/src/index.ts`, `import x from '${dep}';\nexport const y = x;\n`],
    ]),
  ),
})

// ---------------------------------------------------------------------------
// One importer moves between copies that both stay installed
// ---------------------------------------------------------------------------

/** pnpm 9 lockfile with `a` and `react` in two versions each; `versions` maps importer to `[name, version]`. */
const pnpm = (versions) => `lockfileVersion: '9.0'

importers:

${Object.entries(versions)
  .map(
    ([dir, [name, version]]) =>
      `  ${dir}:\n    dependencies:\n      ${name}:\n        specifier: '*'\n        version: ${version}\n`,
  )
  .join('\n')}
packages:

  a@1.0.0:
    resolution: {integrity: sha512-a1}
    peerDependencies:
      react: '*'

  react@17.0.0:
    resolution: {integrity: sha512-r17}

  react@18.0.0:
    resolution: {integrity: sha512-r18}

snapshots:

  a@1.0.0(react@17.0.0):
    dependencies:
      react: 17.0.0

  a@1.0.0(react@18.0.0):
    dependencies:
      react: 18.0.0

  react@17.0.0: {}

  react@18.0.0: {}
`

const importers = (name, root, one, two) => pnpm({ '.': [name, root], 'apps/one': [name, one], 'apps/two': [name, two] })
const WITH_17 = '1.0.0(react@17.0.0)'
const WITH_18 = '1.0.0(react@18.0.0)'

for (const [title, dep, before, after, expected] of [
  ['another version', 'react', ['17.0.0', '17.0.0', '17.0.0'], ['17.0.0', '18.0.0', '17.0.0'], ['one']],
  ['the same version with another peer', 'a', [WITH_17, WITH_17, WITH_17], [WITH_17, WITH_18, WITH_17], ['one']],
  ['a linked package', 'a', [WITH_17, WITH_17, WITH_17], [WITH_17, 'link:../../libs/a', WITH_17], ['one']],
  ['another version, at the root', 'react', ['17.0.0', '17.0.0', '17.0.0'], ['18.0.0', '17.0.0', '17.0.0'], ['root-user']],
]) {
  test(`pnpm: an importer moves to ${title}`, () =>
    assertAffected(
      { ...workspace(dep), 'pnpm-lock.yaml': importers(dep, ...before) },
      { 'pnpm-lock.yaml': importers(dep, ...after) },
      expected,
    ))
}

test('pnpm: changed content still reaches every importer', () => {
  const lock = importers('react', '17.0.0', '17.0.0', '17.0.0')
  assertAffected(
    { ...workspace('react'), 'pnpm-lock.yaml': lock },
    { 'pnpm-lock.yaml': lock.replace('sha512-r17', 'sha512-new') },
    ['one', 'root-user', 'two'],
  )
})

/** Like `importers`, but `one` declares nothing when its version is missing. */
const optionalOne = (root, one) => {
  const lock = importers('react', root, one ?? 'NONE', '17.0.0')
  return lock.replace("  apps/one:\n    dependencies:\n      react:\n        specifier: '*'\n        version: NONE\n", '  apps/one: {}\n')
}

for (const [title, before, after, expected] of [
  ['the root moves and a member declares the new version itself', ['17.0.0'], ['18.0.0', '18.0.0'], ['one', 'root-user']],
  ['a member drops its own version and falls back to the root', ['17.0.0', '18.0.0'], ['17.0.0'], ['one']],
  ['the root moves and a member keeps the old version by declaring it', ['17.0.0', '17.0.0'], ['18.0.0', '17.0.0'], ['root-user']],
]) {
  test(`pnpm: ${title}`, () =>
    assertAffected(
      { ...workspace('react'), 'pnpm-lock.yaml': optionalOne(...before) },
      { 'pnpm-lock.yaml': optionalOne(...after) },
      expected,
    ))
}

test('pnpm: a new importer does not affect the users of its dependencies', () => {
  const versions = { '.': ['react', '17.0.0'], 'apps/one': ['react', '17.0.0'] }
  assertAffected(
    { ...workspace('react'), 'pnpm-lock.yaml': pnpm(versions) },
    { 'pnpm-lock.yaml': pnpm({ ...versions, 'libs/new': ['react', '18.0.0'] }) },
    [],
  )
})

test('npm: a member gets its own copy with other nested packages', () => {
  const lock = (own) =>
    json({
      lockfileVersion: 3,
      packages: {
        '': { workspaces: ['apps/*'], dependencies: { a: '1', b: '1' } },
        'apps/one': { dependencies: { a: '1' } },
        'apps/two': { dependencies: { a: '1' } },
        ...own,
        'node_modules/a': { version: '1.0.0', dependencies: { ms: '*' } },
        'node_modules/b': { version: '1.0.0', dependencies: { a: '1', ms: '1' } },
        'node_modules/b/node_modules/a': { version: '1.0.0', dependencies: { ms: '*' } },
        'node_modules/b/node_modules/ms': { version: '1.0.0' },
        'node_modules/ms': { version: '2.0.0' },
      },
    })
  const own = {
    'apps/one/node_modules/a': { version: '1.0.0', dependencies: { ms: '*' } },
    'apps/one/node_modules/ms': { version: '1.0.0' },
  }
  assertAffected({ ...workspace('a'), 'package-lock.json': lock({}) }, { 'package-lock.json': lock(own) }, ['one'])
})

test('bun: a member moves to a version that another one already has', () => {
  const lock = (own) =>
    json({
      lockfileVersion: 1,
      workspaces: {
        '': { name: 'root', dependencies: { react: '*' } },
        'apps/one': { name: '@acme/one', dependencies: { react: '*' } },
        'apps/two': { name: '@acme/two', dependencies: { react: '18' } },
      },
      packages: {
        '@acme/one': ['@acme/one@workspace:apps/one'],
        '@acme/two': ['@acme/two@workspace:apps/two'],
        react: ['react@17.0.0', '', {}, 'sha512-r17'],
        '@acme/two/react': ['react@18.0.0', '', {}, 'sha512-r18'],
        ...own,
      },
    })
  const own = { '@acme/one/react': ['react@18.0.0', '', {}, 'sha512-r18'] }
  assertAffected({ ...workspace('react'), 'bun.lock': lock({}) }, { 'bun.lock': lock(own) }, ['one'])
})

test('yarn: a member moves to a range that another one already uses', () => {
  const entry = (range, version) => `react@${range}:\n  version "${version}"\n  resolved "https://r.example/react.tgz"\n`
  const manifest = (name, react) => json({ name, dependencies: { react } })
  const lock = `# yarn lockfile v1\n\n\n${entry('^17.0.0', '17.0.0')}\n${entry('^18.0.0', '18.0.0')}`
  assertAffected(
    {
      ...workspace('react'),
      'package.json': json({ name: 'root', workspaces: ['apps/*'], dependencies: { react: '^17.0.0' } }),
      'apps/one/package.json': manifest('one', '^17.0.0'),
      'apps/two/package.json': manifest('two', '^18.0.0'),
      'yarn.lock': lock,
    },
    // The manifest change alone marks `one`; the lockfile must not add `two` or `root-user`
    { 'apps/one/package.json': manifest('one', '^18.0.0'), 'yarn.lock': `${lock}\n` },
    ['one'],
  )
})

// ---------------------------------------------------------------------------
// `--lockfile-strategy full` after a `require()`
// ---------------------------------------------------------------------------

const npmLock = (packages, dependencies) => json({ lockfileVersion: 3, packages: { '': { dependencies }, ...packages } })

/** `lib` (index.ts is `source`) requires `dep`; `uses-it` and `uses-other` import one name each. */
function requireRepo(source) {
  const user = (name) => `import { ${name} } from '../../lib/src/index';\nexport const y = ${name};\n`
  return {
    'nx.json': '{}',
    'package.json': '{}',
    'package-lock.json': npmLock({ 'node_modules/dep': { version: '1.0.0' } }, { dep: '1' }),
    'libs/lib/project.json': project('lib', 'libs/lib'),
    'libs/lib/src/index.ts': source,
    'libs/uses-it/project.json': project('uses-it', 'libs/uses-it'),
    'libs/uses-it/src/index.ts': user('withDep'),
    'libs/uses-other/project.json': project('uses-other', 'libs/uses-other'),
    'libs/uses-other/src/index.ts': user('other'),
  }
}
const DEP_CHANGE = { 'package-lock.json': npmLock({ 'node_modules/dep': { version: '1.0.1' } }, { dep: '1' }) }

test('full: require() in an ES module reaches only the exports that use it', () =>
  assertAffected(
    requireRepo("const dep = require('dep');\nexport const withDep = () => dep();\nexport const other = 1;\n"),
    DEP_CHANGE,
    ['lib', 'uses-it'],
    { args: ['--lockfile-strategy', 'full'] },
  ))

test('full: require() in a CommonJS module reaches everything imported from it', () =>
  assertAffected(
    requireRepo("const dep = require('dep');\nmodule.exports = { withDep: () => dep(), other: 1 };\n"),
    DEP_CHANGE,
    ['lib', 'uses-it', 'uses-other'],
    { args: ['--lockfile-strategy', 'full'] },
  ))

// ---------------------------------------------------------------------------
// Optional peers
// ---------------------------------------------------------------------------

for (const [peer, expected] of [
  ['typescript', []],
  ['@types/node', []],
  ['sass', ['user']],
]) {
  test(`npm: an optional peer changes, ${peer}`, () => {
    const lock = (version) =>
      npmLock(
        {
          'node_modules/dep': {
            version: '1.0.0',
            peerDependencies: { [peer]: '*' },
            peerDependenciesMeta: { [peer]: { optional: true } },
          },
          [`node_modules/${peer}`]: { version },
        },
        { dep: '1', [peer]: '*' },
      )
    assertAffected(
      {
        'nx.json': '{}',
        'package.json': '{}',
        'package-lock.json': lock('1.0.0'),
        'libs/user/project.json': project('user', 'libs/user'),
        'libs/user/src/index.ts': "import dep from 'dep';\nexport const y = dep;\n",
      },
      { 'package-lock.json': lock('1.0.1') },
      expected,
    )
  })
}

// ---------------------------------------------------------------------------
// The lockfile at the base revision
// ---------------------------------------------------------------------------

const twoDeps = (version) =>
  npmLock({ 'node_modules/dep': { version }, 'node_modules/other': { version: '1.0.0' } }, { dep: '1', other: '1' })
const usersOfTwoDeps = {
  'nx.json': '{}',
  'package.json': '{}',
  'libs/a/project.json': project('a', 'libs/a'),
  'libs/a/src/index.ts': "import x from 'dep';\nexport const y = x;\n",
  'libs/b/project.json': project('b', 'libs/b'),
  'libs/b/src/index.ts': "import x from 'other';\nexport const y = x;\n",
}

test('a workspace below the root of the git repository compares its own base lockfile', () =>
  assertAffected(
    { ...usersOfTwoDeps, 'package-lock.json': twoDeps('1.0.0') },
    { 'package-lock.json': twoDeps('1.0.1') },
    ['a'],
    { subdir: 'frontend' },
  ))

test('a lockfile that is new since the base affects the users of everything in it', () =>
  assertAffected(usersOfTwoDeps, { 'package-lock.json': twoDeps('1.0.0') }, ['a', 'b']))
