// Which files a lockfile change reaches: the importer that moved to another installed copy, what a
// `require()` exposes, and optional peers. Rust 2.2.2 compares package names only.

import { join } from 'node:path'
import test from 'node:test'

import { assert_affected, project_json } from './helpers.mjs'

const json = JSON.stringify

const assertAffected = (files, change, expected, options) =>
  assert_affected(files, change, expected, { stage: true, timeout: 60_000, ...options })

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
      [`${dir}/project.json`, project_json(name, `${dir}/src`)],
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

/** pnpm 9: `versions` are those of `t` in `one` and `two`; only the copy with j@1.0.0 depends on `s`. */
const twoTrees = (s, versions) => {
  const lock = `lockfileVersion: '9.0'

importers:

  .: {}

  apps/one:
    dependencies:
      t:
        specifier: ^1
        version: 1.0.0(j@${versions[0]})

  apps/two:
    dependencies:
      t:
        specifier: ^1
        version: 1.0.0(j@${versions[1]})

packages:

  j@1.0.0:
    resolution: {integrity: sha512-j1}

  j@2.0.0:
    resolution: {integrity: sha512-j2}

  s@${s}:
    resolution: {integrity: sha512-s${s}}

  t@1.0.0:
    resolution: {integrity: sha512-t}

snapshots:

  j@1.0.0:
    dependencies:
      s: ${s}

  j@2.0.0: {}

  s@${s}: {}

  t@1.0.0(j@1.0.0):
    dependencies:
      j: 1.0.0

  t@1.0.0(j@2.0.0):
    dependencies:
      j: 2.0.0
`
  return { 'pnpm-lock.yaml': lock }
}

// `root-user` has no manifest above it that declares `t`, so it may get any copy
for (const [title, versions, expected] of [
  ['only the importer with that copy', ['1.0.0', '2.0.0'], ['one', 'root-user']],
  ['both importers when they share it', ['1.0.0', '1.0.0'], ['one', 'root-user', 'two']],
]) {
  test(`pnpm: a change below one copy reaches ${title}`, () =>
    assertAffected(
      { ...workspace('t'), ...twoTrees('1.0.0', versions) },
      twoTrees('1.0.1', versions),
      expected,
    ))
}

test('npm: a member moves to a version that is new in the lockfile', () => {
  const lock = (own) =>
    json({
      lockfileVersion: 3,
      packages: {
        '': { workspaces: ['apps/*'], dependencies: { react: '*' } },
        'apps/one': { dependencies: { react: '*' } },
        'apps/two': { dependencies: { react: '*' } },
        'node_modules/react': { version: '17.0.0' },
        ...own,
      },
    })
  assertAffected(
    { ...workspace('react'), 'package-lock.json': lock({}) },
    { 'package-lock.json': lock({ 'apps/one/node_modules/react': { version: '18.0.0' } }) },
    ['one'],
  )
})

// `ui` has `react` as a peer, so it may get the copy of `app` although the root has its own
for (const [strategy, expected] of [
  ['direct', ['ui']],
  ['full', ['app', 'ui']],
]) {
  test(`npm: the copy of an app changes for a library with a peer dependency (${strategy})`, () => {
    const manifests = {
      '': { workspaces: ['apps/*', 'libs/*'], devDependencies: { react: '17' } },
      'apps/app': { dependencies: { react: '18' } },
      'libs/own': { peerDependencies: { react: '*' }, devDependencies: { react: '17' } },
      'libs/ui': { peerDependencies: { react: '*' } },
    }
    const lock = (version) =>
      json({
        lockfileVersion: 3,
        packages: {
          ...manifests,
          'node_modules/react': { version: '17.0.0' },
          'apps/app/node_modules/react': { version },
        },
      })
    const usesReact = "import x from 'react';\nexport const y = x;\n"
    assertAffected(
      {
        'nx.json': '{}',
        ...Object.fromEntries(
          Object.entries(manifests).map(([dir, manifest]) => [join(dir, 'package.json'), json(manifest)]),
        ),
        'apps/app/project.json': project_json('app', 'apps/app/src'),
        'apps/app/src/index.ts': "import { y } from '../../../libs/ui/src/index';\nexport const z = y;\n",
        'libs/own/project.json': project_json('own'),
        'libs/own/src/index.ts': usesReact,
        'libs/ui/project.json': project_json('ui'),
        'libs/ui/src/index.ts': usesReact,
        'package-lock.json': lock('18.0.0'),
      },
      { 'package-lock.json': lock('18.0.1') },
      expected,
      { args: ['--lockfile-strategy', strategy] },
    )
  })
}

test('npm: a hoisted copy changes for every member that uses it', () => {
  const lock = (version) =>
    json({
      lockfileVersion: 3,
      packages: {
        '': { workspaces: ['apps/*'] },
        'apps/one': { dependencies: { react: '18' } },
        'apps/two': { dependencies: { react: '17' } },
        'node_modules/react': { version },
        'apps/one/node_modules/react': { version: '18.0.0' },
      },
    })
  // Nothing above `root-user` declares it
  assertAffected(
    { ...workspace('react'), 'package-lock.json': lock('17.0.0') },
    { 'package-lock.json': lock('17.0.1') },
    ['root-user', 'two'],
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
    'libs/lib/project.json': project_json('lib'),
    'libs/lib/src/index.ts': source,
    'libs/uses-it/project.json': project_json('uses-it'),
    'libs/uses-it/src/index.ts': user('withDep'),
    'libs/uses-other/project.json': project_json('uses-other'),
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
        'libs/user/project.json': project_json('user'),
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
  'libs/a/project.json': project_json('a'),
  'libs/a/src/index.ts': "import x from 'dep';\nexport const y = x;\n",
  'libs/b/project.json': project_json('b'),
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

// ---------------------------------------------------------------------------
// Copies with the same name and version but another checksum
// ---------------------------------------------------------------------------

/** Yarn berry writes a second entry, with its own checksum, for the packages it patches itself. */
const berry = ({ leftPad = '1.0.0', npm = 'aaa', patch = 'bbb' }) => `__metadata:
  version: 8
  cacheKey: 10c0

"left-pad@npm:^1.0.0":
  version: ${leftPad}
  resolution: "left-pad@npm:${leftPad}"
  checksum: 10c0/${leftPad}
  languageName: node
  linkType: hard

"resolve@npm:^1.0.0":
  version: 1.22.0
  resolution: "resolve@npm:1.22.0"
  checksum: 10c0/${npm}
  languageName: node
  linkType: hard

"resolve@patch:resolve@npm%3A^1.0.0#optional!builtin<compat/resolve>":
  version: 1.22.0
  resolution: "resolve@patch:resolve@npm%3A1.22.0#optional!builtin<compat/resolve>::version=1.22.0&hash=c3c19d"
  checksum: 10c0/${patch}
  languageName: node
  linkType: hard
`

for (const [title, change, expected] of [
  ['another package changes', { leftPad: '1.0.1' }, ['b']],
  ['only the patch changes', { patch: 'ccc' }, []],
  ['the package itself changes', { npm: 'ccc' }, ['a']],
]) {
  test(`yarn berry: a package that yarn patches, ${title}`, () =>
    assertAffected(
      {
        'nx.json': '{}',
        'package.json': json({ name: 'root', dependencies: { resolve: '^1.0.0', 'left-pad': '^1.0.0' } }),
        'yarn.lock': berry({}),
        'libs/a/project.json': project_json('a'),
        'libs/a/src/index.ts': "import x from 'resolve';\nexport const y = x;\n",
        'libs/b/project.json': project_json('b'),
        'libs/b/src/index.ts': "import x from 'left-pad';\nexport const y = x;\n",
      },
      { 'yarn.lock': berry(change) },
      expected,
    ))
}

test('npm: a package becomes a workspace link while another copy of the version stays', () => {
  const lock = (ms) =>
    npmLock(
      {
        'node_modules/a': { version: '1.0.0', dependencies: { ms: '1' } },
        'node_modules/a/node_modules/ms': { version: '1.0.0' },
        'node_modules/ms': ms,
      },
      { a: '1', ms: '1' },
    )
  assertAffected(
    {
      'nx.json': '{}',
      'package.json': '{}',
      'package-lock.json': lock({ version: '1.0.0' }),
      'libs/uses-a/project.json': project_json('uses-a'),
      'libs/uses-a/src/index.ts': "import x from 'a';\nexport const y = x;\n",
      'libs/uses-ms/project.json': project_json('uses-ms'),
      'libs/uses-ms/src/index.ts': "import x from 'ms';\nexport const y = x;\n",
    },
    { 'package-lock.json': lock({ resolved: 'libs/ms', link: true }) },
    ['uses-ms'],
  )
})

// `b` has a private `x` and an `x` from `dep2`. In one of the two orders the private one is visited first.
for (const first of ['a', 'z']) {
  test(`npm: a private name is traced when a changed package exports the same name, after project ${first}`, () => {
    const lock = (version) =>
      npmLock({ 'node_modules/dep1': { version }, 'node_modules/dep2': { version } }, { dep1: '1', dep2: '1' })
    assertAffected(
      {
        'nx.json': '{}',
        'package.json': '{}',
        'package-lock.json': lock('1.0.0'),
        [`libs/${first}/project.json`]: project_json(first),
        [`libs/${first}/src/index.ts`]: "import { v } from 'dep1';\nexport const a = v;\n",
        'libs/b/project.json': project_json('b'),
        'libs/b/src/index.ts': `import { a } from '../../${first}/src/index';\nconst x = a;\nexport const y = 1;\nexport * from 'dep2';\n`,
        'libs/user/project.json': project_json('user'),
        'libs/user/src/index.ts': "import { x } from '../../b/src/index';\nexport const u = x;\n",
      },
      { 'package-lock.json': lock('1.0.1') },
      [first, 'b', 'user'].sort(),
      { args: ['--lockfile-strategy', 'full'] },
    )
  })
}
