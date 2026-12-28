// Regressions found while comparing a rewrite against the Rust implementation (2.2.2). Every
// expectation is what the Rust binary prints for the same repository, unless a comment says otherwise.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { discoverProjects, findAffected } from '../index.js'
import { git_in, runCli, symlinkSync, tempdir, write } from './helpers.mjs'

/**
 * Commit `files` and the symlinks `links` (path to target) on `main`, set the git `config`, write
 * `ignored` (untracked build output), then apply `change` to the working tree without committing it.
 */
function scaffold(files, change, { ignored = {}, links = {}, config = {} } = {}) {
  const root = tempdir()
  const writeAll = (entries) => {
    for (const [path, content] of Object.entries(entries)) write(join(root, path), content)
  }
  git_in(root, ['init', '-q'])
  writeAll(files)
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(root, path))
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'a'])
  for (const [key, value] of Object.entries(config)) git_in(root, ['config', key, value])
  writeAll(ignored)
  writeAll(change)
  return root
}

function run(root, args = ['--json'], { timeout = 20_000, env } = {}) {
  return runCli(root, ['affected', '--base', 'main', ...args], env, timeout)
}

function assertAffected(files, change, expected, { timeout, env, ...setup } = {}) {
  const result = run(scaffold(files, change, setup), ['--json'], {
    timeout,
    env,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), expected)
}

const project = (name, sourceRoot = `libs/${name}/src`) => JSON.stringify({ name, sourceRoot })
const tsconfig = (paths) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths } })

/** `ui` (a library) and `app`, whose main.ts is `source`. */
const workspace = (paths, source, extra = {}) => ({
  'nx.json': '{}',
  'tsconfig.base.json': tsconfig(paths),
  'libs/ui/project.json': project('ui'),
  'libs/ui/src/index.ts': 'export const x = 1;\n',
  'apps/app/project.json': project('app', 'apps/app/src'),
  'apps/app/src/main.ts': source,
  ...extra,
})

const CHANGE = { 'libs/ui/src/index.ts': 'export const x = 2;\n' }
const BOTH = ['app', 'ui']
const EXACT = { '@acme/ui': ['libs/ui/src/index.ts'] }
const WILDCARD = { '@acme/*': ['libs/*/src/index.ts'] }
const IMPORT_UI = "import {x} from '@acme/ui'; console.log(x)\n"

// ---------------------------------------------------------------------------
// tsconfig path aliases and module resolution
// ---------------------------------------------------------------------------

const ALIASES = [
  ['@acme/* wildcard alias', WILDCARD, IMPORT_UI, BOTH],
  ['@/* wildcard alias', { '@/*': ['libs/*'] }, "import {x} from '@/ui/src/index'; console.log(x)\n", BOTH],
  ['~/* wildcard alias', { '~/*': ['libs/*'] }, "import {x} from '~/ui/src/index'; console.log(x)\n", BOTH],
  ['catch-all * alias', { '*': ['libs/*'] }, "import {x} from 'ui/src/index'; console.log(x)\n", BOTH],
  ['export * through a wildcard alias', WILDCARD, "export * from '@acme/ui'\n", ['ui']],
  ['exact alias', EXACT, IMPORT_UI, BOTH],
  ['wildcard alias beside an exact one', { '@acme/other': ['libs/o/i.ts'], ...WILDCARD }, IMPORT_UI, BOTH],
  [
    '${configDir} in an alias target',
    { '@acme/ui/*': ['${configDir}/libs/ui/src/*'] },
    "import {x} from '@acme/ui/index'; console.log(x)\n",
    BOTH,
  ],
]

for (const [name, paths, source, expected] of ALIASES) {
  test(name, () => assertAffected(workspace(paths, source), CHANGE, expected))
}

test('tsconfig extends array with a shared base', () => {
  assertAffected(
    workspace(EXACT, IMPORT_UI, {
      'common.json': tsconfig(EXACT),
      'left.json': '{"extends":"./common.json","compilerOptions":{"paths":{}}}',
      'right.json': '{"extends":"./common.json"}',
      'tsconfig.base.json': '{"extends":["./left.json","./right.json"]}',
    }),
    CHANGE,
    BOTH,
  )
})

const DIR_ALIAS = { '@acme/ui': ['libs/ui'] }

/** `ui` resolved through its package.json, by default with an alias pointing at the directory. */
function packageDirWorkspace(packageJson, extra, { keepSrc = false, paths = DIR_ALIAS } = {}) {
  const files = workspace(paths, IMPORT_UI, {
    'libs/ui/package.json': packageJson,
    'libs/ui/project.json': project('ui', 'libs/ui'),
    ...extra,
  })
  if (!keepSrc) delete files['libs/ui/src/index.ts']
  return files
}

const X1 = 'export const x=1;\n'
const X2 = 'export const x=2;\n'

test('package main pointing at a directory, sourceRoot on that directory', () => {
  assertAffected(
    packageDirWorkspace(
      '{"name":"@acme/ui","main":"lib"}',
      {
        'libs/ui/lib/index.ts': X1,
        'libs/ui/project.json': project('ui', 'libs/ui/lib'),
      },
      { keepSrc: true },
    ),
    { 'libs/ui/lib/index.ts': X2 },
    BOTH,
  )
})

test('package main pointing at a directory, no src', () => {
  assertAffected(
    packageDirWorkspace('{"name":"@acme/ui","main":"lib"}', {
      'libs/ui/lib/index.ts': X1,
    }),
    { 'libs/ui/lib/index.ts': X2 },
    BOTH,
  )
})

// Rust 2.2.2 ignored `exports` here and missed `app`.
test('package exports with a types condition first', () => {
  assertAffected(
    packageDirWorkspace('{"name":"@acme/ui","exports":{".":{"types":"./lib/main.ts","import":"./dist/main.js"}}}', {
      'libs/ui/lib/main.ts': X1,
    }),
    { 'libs/ui/lib/main.ts': X2 },
    BOTH,
  )
})

// Rust 2.2.2 ignored `exports` of a package directory and missed `app` in these.
const EXPORTS = [
  ['a string', './lib/main.ts'],
  ['. with a default condition', { '.': { default: './lib/main.ts' } }],
  ['. with an import condition naming the .js output', { '.': { import: './lib/main.js' } }],
]

for (const [name, exports] of EXPORTS) {
  for (const [how, paths] of [
    ['through a tsconfig alias', DIR_ALIAS],
    ['by package name', {}],
  ]) {
    test(`package exports: ${name}, ${how}`, () => {
      assertAffected(
        packageDirWorkspace(JSON.stringify({ name: '@acme/ui', exports }), { 'libs/ui/lib/main.ts': X1 }, { paths }),
        { 'libs/ui/lib/main.ts': X2 },
        BOTH,
      )
    })
  }
}

// `exports` speaks for the package name only. A relative import or a tsconfig alias of the directory
// uses main, then index. Rust 2.2.2 took index.ts for the package name too.
const EXPORTS_AND_INDEX = {
  'libs/ui/lib/main.ts': X1,
  'libs/ui/index.ts': X1,
}

for (const [how, specifier, paths, imported, other] of [
  ['by package name', '@acme/ui', {}, 'lib/main.ts', 'index.ts'],
  ['through a tsconfig alias', '@acme/ui', DIR_ALIAS, 'index.ts', 'lib/main.ts'],
  ['by a relative path', '../../../libs/ui', {}, 'index.ts', 'lib/main.ts'],
]) {
  test(`package directory with exports and an index, ${how}: ${imported} is imported, ${other} is not`, () => {
    const files = packageDirWorkspace(
      '{"name":"@acme/ui","exports":"./lib/main.ts"}',
      {
        ...EXPORTS_AND_INDEX,
        'apps/app/src/main.ts': `import {x} from '${specifier}'; console.log(x)\n`,
      },
      { paths },
    )
    assertAffected(files, { [`libs/ui/${imported}`]: X2 }, BOTH)
    assertAffected(files, { [`libs/ui/${other}`]: X2 }, ['ui'])
  })
}

// Also missed by Rust 2.2.2.
test('package exports: an exact subpath', () => {
  assertAffected(
    packageDirWorkspace(
      JSON.stringify({
        name: '@acme/ui',
        exports: { './sub': './lib/main.ts' },
      }),
      {
        'libs/ui/lib/main.ts': X1,
        'apps/app/src/main.ts': "import {x} from '@acme/ui/sub'; console.log(x)\n",
      },
      { paths: {} },
    ),
    { 'libs/ui/lib/main.ts': X2 },
    BOTH,
  )
})

// A package with a `src` directory: its name stands for `src`, which has no package.json. Rust 2.2.2
// never read the one above it and missed `app` in these.
const SRC_PACKAGE = [
  ['exports names a subpath', { exports: { './button': './src/parts/button.tsx' } }, 'parts/button.tsx', '/button'],
  ['exports names the entry', { exports: './src/main.ts' }, 'main.ts', ''],
  ['main names the entry', { main: './src/main.ts' }, 'main.ts', ''],
]

for (const [name, fields, file, subpath] of SRC_PACKAGE) {
  test(`package with src and no index: ${name}`, () => {
    assertAffected(
      packageDirWorkspace(
        JSON.stringify({ name: '@acme/ui', ...fields }),
        {
          [`libs/ui/src/${file}`]: X1,
          'apps/app/src/main.ts': `import {x} from '@acme/ui${subpath}'; console.log(x)\n`,
        },
        { paths: {} },
      ),
      { [`libs/ui/src/${file}`]: X2 },
      BOTH,
    )
  })
}

// `ui/button` is a project of its own and an `exports` key of `ui`: the longest name wins.
const NESTED_NAMES = packageDirWorkspace(
  JSON.stringify({
    name: 'ui',
    exports: { './button': './src/button-entry.ts' },
  }),
  {
    'libs/ui/src/button-entry.ts': X1,
    'libs/ui-button/package.json': JSON.stringify({
      name: 'ui/button',
      main: './src/main.ts',
    }),
    'libs/ui-button/project.json': project('ui/button', 'libs/ui-button/src'),
    'libs/ui-button/src/main.ts': X1,
    'apps/app/src/main.ts': "import {x} from 'ui/button'; console.log(x)\n",
  },
  { paths: {} },
)

// Rust 2.2.2 missed `app` here too.
test('project names ui and ui/button: the longest name is the one imported', () => {
  assertAffected(NESTED_NAMES, { 'libs/ui-button/src/main.ts': X2 }, ['app', 'ui/button'])
})

test('project names ui and ui/button: the shorter name is not', () => {
  assertAffected(NESTED_NAMES, { 'libs/ui/src/button-entry.ts': X2 }, ['ui'])
})

test('stale dist named by package exports does not hide the source entry', () => {
  assertAffected(
    packageDirWorkspace('{"name":"@acme/ui","main":"./index.ts","exports":"./dist/index.js"}', {
      'libs/ui/index.ts': X1,
      '.gitignore': 'dist\n',
    }),
    { 'libs/ui/index.ts': X2 },
    BOTH,
    { ignored: { 'libs/ui/dist/index.js': X1 } },
  )
})

for (const [how, specifier, paths] of [
  ['through a tsconfig alias', '@acme/ui', DIR_ALIAS],
  ['by a relative path', '../../../libs/ui', {}],
]) {
  test(`built dist named by package main does not hide the source in exports, ${how}`, () => {
    assertAffected(
      packageDirWorkspace(
        '{"name":"@acme/ui","main":"./dist/index.js","exports":"./lib/main.ts"}',
        {
          'libs/ui/lib/main.ts': X1,
          'apps/app/src/main.ts': `import {x} from '${specifier}'; console.log(x)\n`,
          '.gitignore': 'dist\n',
        },
        { paths },
      ),
      { 'libs/ui/lib/main.ts': X2 },
      BOTH,
      { ignored: { 'libs/ui/dist/index.js': X1 } },
    )
  })
}

test('import with a unicode escape in the specifier', () => {
  assertAffected(workspace(EXACT, "import {x} from '@acme/\\u0075i'; console.log(x)\n"), CHANGE, BOTH)
})

test('directory import with a trailing slash does not resolve to the sibling file', () => {
  assertAffected(
    workspace({}, "import {x} from '../../../libs/ui/src/utils/'; console.log(x)\n", {
      'libs/ui/src/utils.ts': 'export const x=0;\n',
      'libs/ui/src/utils/index.ts': X1,
    }),
    { 'libs/ui/src/utils/index.ts': X2 },
    BOTH,
  )
})

test('foo.d.ts wins over foo/index.ts', () => {
  assertAffected(
    workspace({}, "import {x} from '../../../libs/ui/src/types'; console.log(x)\n", {
      'libs/ui/src/types.d.ts': X1,
      'libs/ui/src/types/index.ts': X1,
    }),
    { 'libs/ui/src/types.d.ts': X2 },
    BOTH,
  )
})

const SOURCES = { '@s/*': ['libs/ui/src/*'] }
const RELATIVE = '../../../libs/ui/src'

/** `app` imports `specifier`, which must stand for libs/ui/src/`file`. */
function assertImports(specifier, file, { paths = {}, extra = {}, links } = {}) {
  const source = `import {x} from ${JSON.stringify(specifier)}; console.log(x)\n`
  assertAffected(
    workspace(paths, source, { [`libs/ui/src/${file}`]: X1, ...extra }),
    { [`libs/ui/src/${file}`]: X2 },
    BOTH,
    { links },
  )
}

for (const [name, specifier] of [
  ['?inline', `${RELATIVE}/w?inline`],
  ['?worker', `${RELATIVE}/w?worker`],
  ['?url after the extension', `${RELATIVE}/w.ts?url`],
  ['?raw after the output extension', `${RELATIVE}/w.js?raw`],
  ['two parameters', `${RELATIVE}/w?a=1&b=2`],
  ['#fragment', `${RELATIVE}/w#frag`],
  ['? through a wildcard alias', '@s/w?worker'],
  ['? through a project name', 'ui/w?worker'],
]) {
  test(`bundler suffix in a specifier: ${name}`, () => assertImports(specifier, 'w.ts', { paths: SOURCES }))
}

test('a file name that contains # wins over reading it as a fragment', () => {
  assertImports(`${RELATIVE}/a#b`, 'a#b.ts', {
    extra: { 'libs/ui/src/a.ts': X1 },
  })
})

for (const name of ['.hidden', '...rest']) {
  test(`import of a file named ${name}.ts`, () => assertImports(`${RELATIVE}/${name}`, `${name}.ts`))
}

for (const name of ['[id]', '(group)', '@slot', 'a+b', 'a b', 'UPPER', 'a.b.c', "it's"]) {
  test(`wildcard alias to a file named ${name}.ts`, () => {
    assertImports(`@s/${name}`, `${name}.ts`, { paths: SOURCES })
  })
}

// Rust 2.2.2 missed these: git quotes such paths unless told not to.
for (const name of ['ü', '日本']) {
  test(`non-ASCII file name ${name}.ts`, () => assertImports(`${RELATIVE}/${name}`, `${name}.ts`))
}

const posix = { skip: process.platform === 'win32' }

test('import through a symlinked file', posix, () => {
  assertImports(`${RELATIVE}/link`, 'real.ts', {
    links: { 'libs/ui/src/link.ts': 'real.ts' },
  })
})

test('wildcard alias through a symlinked directory', posix, () => {
  assertImports('@l/real', 'real.ts', {
    paths: { '@l/*': ['linked/src/*'] },
    links: { linked: 'libs/ui' },
  })
})

test('wildcard alias whose first target does not exist', () => {
  assertAffected(workspace({ '@acme/*': ['dist/libs/*', 'libs/*/src'] }, IMPORT_UI), CHANGE, BOTH)
})

test('the wildcard alias with the longest prefix wins', () => {
  const files = workspace(
    { '@acme/*': ['libs/other/src/*'], '@acme/ui/*': ['libs/ui/src/*'] },
    "import {x} from '@acme/ui/button'; console.log(x)\n",
    {
      'libs/ui/src/button.ts': X1,
      'libs/other/project.json': project('other'),
      'libs/other/src/ui/button.ts': X1,
    },
  )
  assertAffected(files, { 'libs/ui/src/button.ts': X2 }, BOTH)
  assertAffected(files, { 'libs/other/src/ui/button.ts': X2 }, ['other'])
})

for (const [name, compilerOptions] of [
  ['relative to the parent config that declares them', { paths: { '@acme/ui': ['../libs/ui/src/index.ts'] } }],
  ['relative to an inherited baseUrl', { baseUrl: '..', paths: EXACT }],
]) {
  test(`alias targets ${name}`, () => {
    assertAffected(
      workspace({}, IMPORT_UI, {
        'tsconfig.base.json': '{"extends":"./config/parent"}',
        'config/parent.json': JSON.stringify({ compilerOptions }),
      }),
      CHANGE,
      BOTH,
    )
  })
}

// ---------------------------------------------------------------------------
// Project roots
// ---------------------------------------------------------------------------

const IMPORT_RELATIVE = `import {x} from '${RELATIVE}/index'; console.log(x)\n`

for (const sourceRoot of ['./libs/ui/src', './libs/ui', 'libs//ui/src', 'libs/ui/./src', 'libs/./ui/src']) {
  test(`sourceRoot ${sourceRoot} is the same directory as its normalized form`, () => {
    assertAffected(
      workspace({}, IMPORT_RELATIVE, {
        'libs/ui/project.json': project('ui', sourceRoot),
      }),
      CHANGE,
      BOTH,
    )
  })
}

for (const sourceRoot of ['.', './', './src']) {
  // Rust 2.2.2 found `app` and forgot `root`.
  test(`project at the workspace root with sourceRoot ${sourceRoot}`, () => {
    assertAffected(
      {
        'nx.json': '{}',
        'project.json': project('root', sourceRoot),
        'src/a.ts': X1,
        'apps/app/project.json': project('app', 'apps/app/src'),
        'apps/app/src/main.ts': "import {x} from '../../../src/a'; console.log(x)\n",
      },
      { 'src/a.ts': X2 },
      ['app', 'root'],
    )
  })
}

test('barrel in a project whose sourceRoot starts with ./', () => {
  assertAffected(
    workspace(EXACT, "import {x} from '../../../libs/kit/src'; console.log(x)\n", {
      'libs/kit/project.json': project('kit', './libs/kit/src'),
      'libs/kit/src/index.ts': "export {x} from '@acme/ui'\n",
    }),
    CHANGE,
    BOTH,
  )
})

// Rust 2.2.2 printed [] here.
test('rush projectFolder that starts with ./', () => {
  const folder = (packageName, projectFolder) => ({
    packageName,
    projectFolder,
  })
  assertAffected(
    {
      'rush.json': JSON.stringify({
        projects: [folder('ui', './libs/ui'), folder('app', './apps/app')],
      }),
      'libs/ui/package.json': '{"name":"ui"}',
      'libs/ui/src/index.ts': X1,
      'apps/app/package.json': '{"name":"app"}',
      'apps/app/src/main.ts': IMPORT_RELATIVE,
    },
    CHANGE,
    BOTH,
  )
})

// Rust 2.2.2 returned [] for both spellings.
test('Node API: project roots may be spelled with ./ or be absolute', () => {
  const root = scaffold(workspace({}, IMPORT_RELATIVE), CHANGE)
  const affected = (prefix) =>
    findAffected({
      cwd: root,
      base: 'main',
      projects: [
        ['ui', 'libs/ui'],
        ['app', 'apps/app'],
      ].map(([name, dir]) => ({
        name,
        root: `${prefix}${dir}`,
        sourceRoot: `${prefix}${dir}/src`,
        implicitDependencies: [],
        targets: [],
      })),
    }).affectedProjects.sort()

  assert.deepStrictEqual(affected('./'), BOTH)
  assert.deepStrictEqual(affected(`${root}/`), BOTH)
})

test('Node API: discoverProjects reports sourceRoot as written', () => {
  const root = scaffold({ 'nx.json': '{}', 'libs/ui/project.json': project('ui', './libs/ui/src') }, {})
  assert.deepStrictEqual(
    discoverProjects(root).map((p) => p.sourceRoot),
    ['./libs/ui/src'],
  )
})

// ---------------------------------------------------------------------------
// Workspace discovery and lockfiles
// ---------------------------------------------------------------------------

const PACKAGES = {
  'packages/a/package.json': '{"name":"a"}',
  'packages/a/index.ts': 'export const a = 1\n',
  'packages/b/package.json': '{"name":"b"}',
  'packages/b/index.ts': "import {a} from '../a/index'\nexport const b = a\n",
}
const CHANGE_A = { 'packages/a/index.ts': 'export const a = 2\n' }

// Rust 2.2.2 found no projects in these.
for (const [name, files] of [
  ['package.json workspaces', { 'package.json': '{"name":"r","workspaces":["./libs/*","!./libs/none"]}' }],
  [
    'pnpm-workspace.yaml',
    {
      'pnpm-workspace.yaml': "packages:\n  - './libs/*'\n  - '!./libs/none'\n",
    },
  ],
]) {
  test(`${name} with a leading ./`, () => {
    assertAffected(
      {
        ...files,
        'libs/ui/package.json': '{"name":"ui"}',
        'libs/ui/src/index.ts': X1,
        'libs/app/package.json': '{"name":"app"}',
        'libs/app/index.ts': "import {x} from '../ui/src/index'; console.log(x)\n",
      },
      CHANGE,
      BOTH,
    )
  })
}

test('yarn lockfile change with a ./packages/* workspaces glob', () => {
  const lock = (version) =>
    `# yarn lockfile v1\n\n\nlodash@^4.0.0:\n  version "${version}"\n  resolved "https://e.com/${version}.tgz"\n`
  assertAffected(
    {
      'nx.json': '{}',
      'package.json': '{"name":"r","workspaces":["./packages/*"]}',
      'yarn.lock': lock('4.1.0'),
      'packages/a/package.json': '{"name":"a","dependencies":{"lodash":"^4.0.0"}}',
      'packages/a/project.json': project('a', 'packages/a/src'),
      'packages/a/src/index.ts': "import l from 'lodash'; export const q=l;\n",
    },
    { 'yarn.lock': lock('4.2.0') },
    ['a'],
  )
})

test('pnpm-workspace.yaml without packages is an error', () => {
  const root = scaffold(
    {
      'pnpm-workspace.yaml': 'catalog:\n  react: ^18\n',
      'package.json': '{"name":"r","workspaces":["packages/*"]}',
      'packages/a/package.json': '{"name":"a"}',
      'packages/a/i.ts': 'export const a=1\n',
    },
    { 'packages/a/i.ts': 'export const a=2\n' },
  )
  const result = run(root)
  assert.notEqual(result.status, 0, `expected a failure, stdout: ${result.stdout}`)
  assert.match(result.stderr, /pnpm-workspace\.yaml|packages/, 'the error must say what is wrong')
})

test('pnpm-workspace.yaml with a YAML alias for packages', () => {
  const list = { 'package.json': '{}', 'pnpm-workspace.yaml': 'x: &globs\n  - packages/*\npackages: *globs\n' }
  assertAffected({ ...PACKAGES, ...list }, CHANGE_A, ['a', 'b'])
})

const WORKSPACE_FILES = {
  'package.json': (workspaces) => ({ 'package.json': JSON.stringify({ name: 'root', workspaces }) }),
  'package.json, object form': (packages) => ({
    'package.json': JSON.stringify({ name: 'root', workspaces: { packages } }),
  }),
  pnpm: (globs) => ({
    'package.json': '{"name":"root"}',
    'pnpm-workspace.yaml': `packages:\n${globs.map((glob) => `  - '${glob}'\n`).join('')}`,
  }),
  turbo: (workspaces) => ({ 'turbo.json': '{}', 'package.json': JSON.stringify({ name: 'root', workspaces }) }),
}

// Rust 2.2.2 found no projects in these.
for (const [name, files] of Object.entries(WORKSPACE_FILES)) {
  for (const glob of ['packages/*/', '{packages,apps}/*', 'packages/{a,b}']) {
    test(`workspaces glob ${glob} in ${name}`, () => {
      assertAffected({ ...PACKAGES, ...files([glob]) }, CHANGE_A, ['a', 'b'])
    })
  }
}

// Rust 2.2.2 required a name.
test('workspace root package.json without a name', () => {
  const root = { 'package.json': '{"private":true,"workspaces":["packages/*"]}' }
  assertAffected({ ...PACKAGES, ...root }, CHANGE_A, ['a', 'b'])
})

// rush.json has comments by default; Rust 2.2.2 failed to parse them.
test('rush.json with comments', () => {
  const projects = ['a', 'b'].map((n) => ({ packageName: n, projectFolder: `packages/${n}` }))
  const rush = { 'rush.json': `/* Rush */\n// config\n${JSON.stringify({ projects })}\n` }
  assertAffected({ ...PACKAGES, ...rush }, CHANGE_A, ['a', 'b'])
})

test('rush.json without a usable project list is an error', () => {
  for (const [rush, message] of [
    ['{}', /projects/],
    ['{"projects":null}', /rush\.json/],
    ['{"projects":{}}', /rush\.json/],
    ['{"projects":[{"packageName":"a"}]}', /projectFolder/],
    ['{"projects":[{"projectFolder":"packages/a"}]}', /packageName/],
  ]) {
    const result = run(scaffold({ ...PACKAGES, 'rush.json': rush }, CHANGE_A))
    assert.notEqual(result.status, 0, `${rush}: ${result.stdout}`)
    assert.equal(result.stdout, '', rush)
    assert.match(result.stderr, message)
  }
})

// Rust 2.2.2 skipped these projects.
for (const [name, content] of [
  ['comments and a trailing comma', '{ // ui\n  "name": "ui",\n  "sourceRoot": "libs/ui/src", /* x */\n}\n'],
  ['a byte order mark', `\uFEFF${project('ui')}`],
  ['a null target', '{"name":"ui","sourceRoot":"libs/ui/src","targets":{"build":null}}'],
]) {
  test(`project.json with ${name}`, () => {
    assertAffected(workspace(EXACT, IMPORT_UI, { 'libs/ui/project.json': content }), CHANGE, BOTH)
  })
}

// Rust 2.2.2 read the braces literally, but Nx expands them.
test('namedInputs with a brace pattern', () => {
  const namedInputs = { default: ['{workspaceRoot}/{babel,jest}.config.js'] }
  const files = { 'nx.json': JSON.stringify({ namedInputs }), 'babel.config.js': 'module.exports = 1\n' }
  assertAffected(workspace(EXACT, IMPORT_UI, files), { 'babel.config.js': 'module.exports = 2\n' }, BOTH)
})

// `src/a.spec.ts` is the only file of `app` that imports `ui`.
for (const [name, pattern, expected] of [
  ['braces are literal, as in TypeScript', '**/*.{spec,test}.ts', BOTH],
  ['** matches zero directories', 'src/**/*.spec.ts', ['ui']],
]) {
  test(`tsconfig exclude ${pattern}: ${name}`, () => {
    const files = {
      'apps/app/tsconfig.app.json': JSON.stringify({ exclude: [pattern] }),
      'apps/app/src/a.spec.ts': IMPORT_UI,
    }
    assertAffected(workspace(EXACT, 'export {}\n', files), CHANGE, expected)
  })
}

test('a malformed project.json is reported on stderr', () => {
  const root = scaffold(
    workspace(EXACT, "import {x} from '@acme/ui'\n", {
      'libs/ui/project.json': '{"name":"ui",',
    }),
    CHANGE,
  )
  const json = run(root)
  assert.equal(json.status, 0, json.stderr)
  assert.deepStrictEqual(JSON.parse(json.stdout), [])

  // --json silences warnings, so look for it in the default output mode. It belongs on stderr, but
  // Rust 2.2.2 logs to stdout, so either stream is accepted.
  const plain = run(root, [])
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stderr + plain.stdout, /project\.json/, 'a warning must name the unreadable project.json')
})

// ---------------------------------------------------------------------------
// Lockfiles
// ---------------------------------------------------------------------------

const npmLock = (ms) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { debug: '4' } },
      'node_modules/debug': { version: '4.3.4', dependencies: { ms: '2' } },
      'node_modules/debug/node_modules/ms': { version: ms },
    },
  })

const pnpm9Lock = (v) => `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      debug:
        specifier: ^4.0.0
        version: ${v}

packages:

  debug@${v}:
    resolution: {integrity: sha512-${v}==}

snapshots:

  debug@${v}: {}
`

/** bun writes trailing commas, which made Rust 2.2.2 give up on every real bun.lock. */
const bunLock = (v) => `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "root",
      "dependencies": { "debug": "^4.0.0", },
    },
  },
  "packages": {
    "debug": ["debug@${v}", "", {}, "sha512-${v}"],
  }
}
`

for (const [name, file, lock] of [
  ['npm: nested copy of a transitive dependency', 'package-lock.json', npmLock],
  ['pnpm 9: direct dependency', 'pnpm-lock.yaml', pnpm9Lock],
  ['bun: direct dependency, with trailing commas', 'bun.lock', bunLock],
]) {
  test(`lockfile change, ${name}`, () => {
    const files = { 'package.json': '{"name":"root","dependencies":{"debug":"^4.0.0"}}', [file]: lock('1.0.0') }
    assertAffected(
      workspace(EXACT, "import debug from 'debug'\nexport const y = debug\n", files),
      { [file]: lock('1.0.1') },
      ['app'],
    )
  })
}

// ---------------------------------------------------------------------------
// The user's git setup and unusual diffs
// ---------------------------------------------------------------------------

// Rust 2.2.2 passed no options to pin the diff format and missed projects with some of these.
for (const [key, value] of [
  ['diff.noprefix', 'true'],
  ['diff.mnemonicPrefix', 'true'],
  ['diff.external', 'true'],
  ['color.ui', 'always'],
  ['color.diff', 'always'],
  ['diff.renames', 'copies'],
  ['diff.context', '9'],
  ['core.quotePath', 'true'],
]) {
  test(`git config ${key}=${value}`, () => {
    assertAffected(workspace(EXACT, IMPORT_UI), CHANGE, BOTH, {
      config: { [key]: value },
    })
  })
}

test('GIT_EXTERNAL_DIFF is ignored', posix, () => {
  assertAffected(workspace(EXACT, IMPORT_UI), CHANGE, BOTH, {
    env: { GIT_EXTERNAL_DIFF: 'true' },
  })
})

// Rust 2.2.2 counted the lines between two joined hunks as changed.
test('git config diff.interHunkContext does not widen the change', () => {
  const lib = (n) => `export const a = ${n}\n\nexport const x = 1\n\nexport const c = ${n}\n`
  assertAffected(
    workspace(EXACT, IMPORT_UI, { 'libs/ui/src/index.ts': lib(1) }),
    { 'libs/ui/src/index.ts': lib(2) },
    ['ui'],
    { config: { 'diff.interHunkContext': '5' } },
  )
})

// A textconv filter shows something other than the lines of the file.
test('git config diff.<driver>.textconv is ignored', posix, () => {
  assertAffected(workspace(EXACT, IMPORT_UI, { '.gitattributes': '*.ts diff=upper\n' }), CHANGE, BOTH, {
    config: { 'diff.upper.textconv': 'true' },
  })
})

// Git prints "Binary files differ" for these, without line numbers. Rust 2.2.2 missed `app`.
for (const attribute of ['-diff', 'binary']) {
  test(`generated source marked ${attribute} in .gitattributes is traced`, () => {
    assertAffected(
      workspace(EXACT, IMPORT_UI, {
        '.gitattributes': `*.gen.ts ${attribute}\n`,
        'libs/ui/src/index.ts': "export * from './api [v1].gen'\n",
        'libs/ui/src/api [v1].gen.ts': X1,
      }),
      { 'libs/ui/src/api [v1].gen.ts': X2 },
      BOTH,
    )
  })
}

test('source with a NUL character is traced', () => {
  const lib = (n) => `const separator = '\0'\nexport const x = ${n}\n`
  assertAffected(
    workspace(EXACT, IMPORT_UI, { 'libs/ui/src/index.ts': lib(1) }),
    { 'libs/ui/src/index.ts': lib(2) },
    BOTH,
  )
})

test('a binary asset is still only a changed file', () => {
  assertAffected(workspace(EXACT, IMPORT_UI, { 'libs/ui/src/logo.png': '\0a' }), { 'libs/ui/src/logo.png': '\0b' }, [
    'ui',
  ])
})

// Rust 2.2.2 missed `app`: it split the diff header at its last " b/".
for (const dir of ['plan b', 'b b b']) {
  test(`changed file in the directory "${dir}"`, () => {
    assertAffected(
      workspace(EXACT, IMPORT_UI, {
        'libs/ui/src/index.ts': `export {x} from './${dir}/value'\n`,
        [`libs/ui/src/${dir}/value.ts`]: X1,
      }),
      { [`libs/ui/src/${dir}/value.ts`]: X2 },
      BOTH,
    )
  })
}

// On macOS git stores a decomposed name composed (core.precomposeUnicode) while the disk keeps it as
// written, so that spelling cannot be matched there.
const decomposed = process.platform === 'darwin' ? [] : ['e\u0301']
for (const dir of ['é', '日本', ...decomposed, '[id]', '(group)', '$x', '#h', 'a%20b', "it's", '-dash']) {
  // Rust 2.2.2 missed the non-ASCII ones.
  test(`changed file in the directory ${dir}`, () => {
    assertAffected(
      workspace(EXACT, IMPORT_UI, {
        'libs/ui/src/index.ts': `export {x} from ${JSON.stringify(`./${dir}/value`)}\n`,
        [`libs/ui/src/${dir}/value.ts`]: X1,
      }),
      { [`libs/ui/src/${dir}/value.ts`]: X2 },
      BOTH,
    )
  })
}

// An empty file has no hunks. Rust 2.2.2 printed [].
test('adding or deleting an empty file affects its project', () => {
  const added = scaffold(workspace(EXACT, IMPORT_UI), {
    'libs/ui/src/empty.ts': '',
  })
  git_in(added, ['add', '-A'])
  const deleted = scaffold(workspace(EXACT, IMPORT_UI, { 'libs/ui/src/empty.ts': '' }), {})
  git_in(deleted, ['rm', '-q', 'libs/ui/src/empty.ts'])
  for (const root of [added, deleted]) assert.deepStrictEqual(JSON.parse(run(root).stdout), ['ui'])
})

test('a mode change alone affects nothing', posix, () => {
  const root = scaffold(workspace(EXACT, IMPORT_UI), {}, { config: { 'core.fileMode': 'true' } })
  chmodSync(join(root, 'libs/ui/src/index.ts'), 0o755)
  assert.notEqual(spawnSync('git', ['diff', '--quiet'], { cwd: root }).status, 0, 'the mode change must show up')
  assert.deepStrictEqual(JSON.parse(run(root).stdout), [])
})

// TypeScript and bundlers read these with replacement characters. Rust 2.2.2 dropped the file.
const latin1 = (text) => Buffer.from(text, 'latin1')

for (const [name, files, change] of [
  [
    'the changed file',
    { 'libs/ui/src/index.ts': latin1(`// caf\xe9\n${X1}`) },
    { 'libs/ui/src/index.ts': latin1(`// caf\xe9\n${X2}`) },
  ],
  ['the importing file', { 'apps/app/src/main.ts': latin1(`// caf\xe9\n${IMPORT_UI}`) }, CHANGE],
  [
    'a barrel',
    {
      'libs/ui/src/index.ts': latin1("// caf\xe9\nexport * from './b'\n"),
      'libs/ui/src/b.ts': X1,
    },
    { 'libs/ui/src/b.ts': X2 },
  ],
  [
    'project.json',
    {
      'libs/ui/project.json': latin1('{"name":"ui","sourceRoot":"libs/ui/src","description":"caf\xe9"}'),
    },
    CHANGE,
  ],
  ['tsconfig.base.json', { 'tsconfig.base.json': latin1(`// caf\xe9\n${tsconfig(EXACT)}`) }, CHANGE],
]) {
  test(`Latin-1 character in ${name}`, () => assertAffected(workspace(EXACT, IMPORT_UI, files), change, BOTH))
}

test('a 5 MB line and a 20 MB file do not hide the change', () => {
  const filler = `export const blob = '${'a'.repeat(5_000_000)}'\n${'// filler filler\n'.repeat(900_000)}`
  assertAffected(
    workspace(EXACT, IMPORT_UI, { 'libs/ui/src/index.ts': filler + X1 }),
    { 'libs/ui/src/index.ts': filler + X2 },
    BOTH,
    { timeout: 60_000 },
  )
})

// ---------------------------------------------------------------------------
// Parsing and symbol tracing
// ---------------------------------------------------------------------------

test('parentheses nested around assignments', () => {
  const source = `import {x} from '@acme/ui'; let a; console.log(${'(a = '.repeat(32)}x${')'.repeat(32)})\n`
  assertAffected(workspace(EXACT, source), CHANGE, BOTH)
})

test('array literals nested 300 deep', () => {
  const source = `let q = ${'['.repeat(300)}1${']'.repeat(300)}\n${IMPORT_UI}`
  assertAffected(workspace(EXACT, source), CHANGE, BOTH)
})

test('comment between async and its arrow parameter', () => {
  assertAffected(workspace(EXACT, "import {x} from '@acme/ui'; export const f = async/**/y => y + x;\n"), CHANGE, BOTH)
})

const LIB = `export enum Events { Login = 'a' }
export interface Opts { a: 1 }
export const helper = () => 1;
export const Widget = () => null;
export const Über = () => null;
export const declare = (...a: any[]) => 1;
`
const LIB_CHANGE = {
  'libs/ui/src/index.ts': `export enum Events { Login = 'b' }
export interface Opts { a: 2 }
export const helper = () => 2;
export const Widget = () => 3;
export const Über = () => 3;
export const declare = (...a: any[]) => 2;
`,
}

/**
 * `app` has `source` as apps/app/src/main.<ext> (importable as `@r/app`); `second` adds a
 * project that imports from it.
 */
function symbolWorkspace(source, { ext = 'tsx', second, extra = {} } = {}) {
  return {
    'nx.json': '{}',
    'tsconfig.base.json': tsconfig({
      '@r/ui': ['libs/ui/src/index.ts'],
      '@r/app': [`apps/app/src/main.${ext}`],
    }),
    'libs/ui/project.json': project('ui'),
    'libs/ui/src/index.ts': LIB,
    'apps/app/project.json': project('app', 'apps/app/src'),
    [`apps/app/src/main.${ext}`]: source,
    ...(second && {
      'apps/b/project.json': project('second', 'apps/b/src'),
      'apps/b/src/m.ts': second,
    }),
    ...extra,
  }
}

const WIDGET = "import { Widget } from '@r/ui';\n"
const ALL = ['app', 'second', 'ui']

const SYMBOL_CASES = [
  [
    'multiline JSX attribute',
    `${WIDGET}export const P = () => (\n  <section title="flex\n    p-4">\n    <Widget />\n  </section>\n);\n`,
  ],
  [
    'JSX attribute ending in a backslash',
    `${WIDGET}export const P = () => <section title="C:\\dir\\"><Widget /></section>;\n`,
  ],
  [
    'multiline className with a sibling after it',
    `${WIDGET}export const P = () => (\n  <div>\n    <div className="flex\n      p-4" />\n    <Widget />\n  </div>\n);\n`,
  ],
  [
    'computed key in a mapped type',
    "import { Events } from '@r/ui';\nexport type M = { [Events.Login]: string };\n",
    { ext: 'ts' },
  ],
  [
    'computed key in an interface',
    "import { Events } from '@r/ui';\nexport interface M { [Events.Login]: string }\n",
    { ext: 'ts' },
  ],
  [
    'abstract new in a mixin constraint',
    "import { helper } from '@r/ui';\nexport function mixin<T extends abstract new (...args: any[]) => object>(Base: T) { return helper(); }\n",
    {
      ext: 'ts',
      second: "import { mixin } from '@r/app';\nexport const z = mixin(null as any);\n",
    },
    ALL,
  ],
  [
    'abstract new in a type alias',
    "import { Opts } from '@r/ui';\nexport type Ctor = abstract new (o: Opts) => object;\n",
    {
      ext: 'ts',
      second: "import { Ctor } from '@r/app';\nexport let z: Ctor;\n",
    },
    ALL,
  ],
  ['>= right after a JSX opening tag', `${WIDGET}export const P = () => <p>= <Widget /></p>;\n`],
  [
    'non-breaking space in an import clause',
    "import {\u00a0helper\u00a0} from '@r/ui';\nexport const q = helper();\n",
    { ext: 'ts' },
  ],
  [
    'arrow function in a ternary branch',
    "import { helper } from '@r/ui';\ndeclare const c: any;\nexport const f = c ? ({ helper }) : x => x;\n",
    { ext: 'ts' },
  ],
  [
    'using declaration',
    "import { helper } from '@r/ui';\nusing h = helper();\nexport const y = () => h;\n",
    { ext: 'ts', second: "import { y } from '@r/app';\nexport const z = y;\n" },
    ALL,
  ],
  [
    'import from a dotfile',
    'export const n=1;\n',
    {
      ext: 'ts',
      extra: {
        'apps/app/src/.hid.ts': "import { helper } from '@r/ui'; helper();\n",
      },
    },
  ],
  [
    'comment inside an export type declaration',
    "import { Opts } from '@r/ui';\nexport type /* c */ F = Opts;\n",
    { ext: 'ts', second: "import { F } from '@r/app';\nexport let z: F;\n" },
    ALL,
  ],
]

for (const [name, source, options, expected = BOTH] of SYMBOL_CASES) {
  test(name, () => assertAffected(symbolWorkspace(source, options), LIB_CHANGE, expected))
}

const HELPER = "import { helper } from '@r/ui';\n"
const OPTS = "import { Opts } from '@r/ui';\n"
const EVENTS = "import { Events } from '@r/ui';\n"
const C = 'declare const c: any;\n'
const F = 'declare const f: any;\n'
/** A project importing `name` from the app file. */
const consumer = (name) =>
  name === 'default'
    ? "import probe from '@r/app';\nexport const z = probe;\n"
    : `import { ${name} } from '@r/app';\nexport type Z = typeof ${name};\nexport const z = ${name};\n`
const PROBE = 'export const probe = () => helper();\n'

const nested = (depth, inner, wrap) => {
  let out = inner
  for (let i = 0; i < depth; i++) out = wrap(out)
  return out
}

/** [name, source, name that `second` imports from the app file (optional), extension, expected]. */
const SYNTAX_CASES = [
  // new.target
  [
    'new.target.name in a template literal',
    `${HELPER}export abstract class A {\n  constructor() {\n    if (new.target === A) throw new Error(\`\${new.target.name} is abstract\`);\n  }\n}\n${PROBE}`,
    'probe',
  ],
  [
    'new.target.name as a left operand',
    `${HELPER}export function probe(this: any) {\n  return new.target.name + helper();\n}\n`,
    'probe',
  ],
  ['new new in a template literal', `${HELPER}${C}export const s = \`\${new new c()()} b\`;\n${PROBE}`, 'probe'],

  // Type arguments without a call
  [
    'instantiation expression before export default',
    `${HELPER}${C}export const ctx = c<string>\nexport default () => helper()\n`,
    'default',
  ],
  [
    'new without parentheses before export default',
    `${HELPER}const cache = new Set<string>\nexport default function () { return helper() }\n`,
    'default',
  ],
  [
    'new without parentheses before an import',
    `const cache = new Set<string>\n${HELPER}export const probe = helper()\n`,
    'probe',
  ],
  [
    'new without parentheses before a renaming export',
    `${HELPER}const p = () => helper()\nconst cache = new Set<string>\nexport { p as probe }\n`,
    'probe',
  ],
  [
    'new without parentheses before export *',
    "const cache = new Set<string>\nexport * from '@r/ui'\n",
    'helper',
    'ts',
    ['second', 'ui'],
  ],
  [
    'new without parentheses in a class field before a static block',
    `${HELPER}export class A {\n  seen = new Set<string>\n  static { helper() }\n}\n`,
  ],
  [
    'new without parentheses in a class field before a decorator',
    `${HELPER}export class A {\n  seen = new Set<string>\n  @helper() b\n}\n`,
  ],

  // Arrow function or parenthesised value in a conditional
  ...['c && (helper)', '!(helper)', 'c ?? (helper)', 'c + (helper)', 'c.d = (helper)', 'c && ({ helper })'].map(
    (branch) => [
      `parenthesised value inside a true branch: ${branch}`,
      `${HELPER}${C}export const f = c ? ${branch} : x => x;\n`,
    ],
  ),
  ['parenthesised value as a true branch', `${HELPER}${C}export const f = c ? (helper) : x => x;\n`],
  ['parenthesised values as nested true branches', `${HELPER}${C}export const f = c ? c ? (c) : (helper) : x => x;\n`],

  // A block-bodied arrow function ends its expression
  [
    'arrow field without a semicolon before a computed method',
    `${HELPER}${C}export class A {\n  a = () => { }\n  [c]() { return helper() }\n}\n`,
  ],
  [
    'arrow field without a semicolon before a generator',
    `${HELPER}export class A {\n  a = () => { }\n  *g() { yield helper() }\n}\n`,
  ],

  // `declare` as a name
  ['an imported function named declare, called', "import { declare } from '@r/ui';\ndeclare('x');\n"],
  ['an imported function named declare, as a tag', "import { declare } from '@r/ui';\ndeclare`x`;\n"],

  [
    'decorator with arguments after export default',
    `${HELPER}${C}export default @c({ a: helper }) class A {}\n`,
    'default',
  ],

  // `<<` that opens type arguments
  ['<< in a type alias', `${OPTS}export type probe = Array<<X>(x: X) => Opts>;\n`, 'probe'],
  ['<< in a variable annotation', `${OPTS}export let probe: Array<<X>(x: X) => Opts>;\n`, 'probe'],
  ['<< in a parameter', `${OPTS}export function probe(a: Array<<X>(x: X) => Opts>): void {}\n`, 'probe'],
  ['<< in a call', `${OPTS}${C}export const probe = c<<X>(x: X) => Opts>(1);\n`, 'probe'],

  // JSX names
  [
    'attribute name with a digit after the dash, trailing backslash',
    `${HELPER}export const probe = <a data-1="C:\\" title={helper()} />;\n`,
    'probe',
    'tsx',
  ],
  [
    'attribute name with a digit after the dash, multiline value',
    `${HELPER}export const probe = <a data-2xl="it's\n  flex" title={helper()} />;\n`,
    'probe',
    'tsx',
  ],
  [
    'component name that starts with a non-ASCII letter',
    "import { \u00dcber } from '@r/ui';\nexport const P = () => <\u00dcber />;\n",
    undefined,
    'tsx',
  ],

  // Unicode escapes in identifiers
  [
    'unicode escape in an identifier inside a template',
    `${HELPER}const abc = 1;\nconst s = \`\${a\\u0062c} it\`;\n${PROBE}`,
    'probe',
  ],
  [
    'unicode escape in an import specifier',
    "import { \\u0068elper as h } from '@r/ui';\nexport const probe = h();\n",
    'probe',
  ],

  [
    'a type named infer in implements',
    "import { Opts as infer } from '@r/ui';\nexport class A implements infer { a: any }\n",
  ],

  // Nesting below the parser's depth limit
  ['30 nested callbacks', `${HELPER}${F}f(${nested(30, 'helper()', (s) => `() => { f(${s}); }`)});\n`],
  [
    '40 nested callbacks around a template, a regex and a namespace member',
    `import * as ui from '@r/ui';\n${F}f(${nested(40, "f(/[)'}]/, `it's ${f(1)}`, ui.helper())", (s) => `(a: Map<string, number>) => { f(${s}); }`)});\nexport const probe = () => ui.helper();\n`,
    'probe',
  ],
  ['60 nested if statements', `${HELPER}${F}${nested(60, 'helper();', (s) => `if (f) { ${s} }`)}\n`],
  [
    '20 nested JSX map calls',
    `${WIDGET}${F}export const probe = () => ${nested(20, "<p>don't<Widget /></p>", (s) => `<a>{f.map((x: any) => (${s}))}</a>`)};\n`,
    'probe',
    'tsx',
  ],
  [
    '20 nested JSX map calls around text that looks like a signature',
    `${HELPER}${F}export const page = () => ${nested(20, '<label>(optional): {f}</label>', (s) => `<ul>{f.map((x: any) => (${s}))}</ul>`)};\nexport const probe = () => helper();\n`,
    'probe',
    'tsx',
  ],

  // JSX attributes
  [
    'attribute callback whose body has two arrow functions',
    `${HELPER}${F}export const probe = () => <a b={f(() => { helper(); }, () => f)} />;\n`,
    'probe',
    'tsx',
  ],
  [
    'generic component with a multiline attribute',
    `${WIDGET}declare const Table: any;\nexport const probe = () => (\n  <Table<string, number> className="it's\n    flex">\n    <Widget />\n  </Table>\n);\n`,
    'probe',
    'tsx',
  ],

  // Computed keys in types
  ...[
    ['optional property', 'interface M { [Events.Login]?: string }'],
    ['readonly property', 'interface M { readonly [Events.Login]: string }'],
    ['method', 'interface M { [Events.Login](): void }'],
    ['getter', 'interface M { get [Events.Login](): string }'],
    ['setter', 'interface M { set [Events.Login](v: string) }'],
    ['type literal in a union', "type M = 'a' | { [Events.Login]?: string }"],
  ].map(([name, declaration]) => [`computed key: ${name}`, `${EVENTS}export ${declaration}\n`]),

  ['abstract new in a union', `${OPTS}export type probe = string | (abstract new (o: Opts) => object);\n`, 'probe'],
  [
    'abstract new in a conditional type',
    `${OPTS}export type probe<T> = T extends abstract new (...a: infer P) => any ? P : Opts;\n`,
    'probe',
  ],

  // Comments and line ends
  [
    'block comment that ends right before the newline before an arrow',
    `${HELPER}export const probe = (\n  x: any /* a */,\n) /* b */ => {\n  return helper();\n};\n`,
    'probe',
  ],
  ['line comment ended by U+2028', `${HELPER}const a = 1; // it's\u2028${PROBE}`, 'probe'],
  [
    'line continuation in a module specifier',
    "import { helper } from '@r/u\\\ni';\nexport const probe = helper();\n",
    'probe',
  ],
]

for (const [name, source, probe, ext = 'ts', expected = probe ? ALL : BOTH] of SYNTAX_CASES) {
  test(`syntax: ${name}`, () => {
    assertAffected(symbolWorkspace(source, { ext, second: probe && consumer(probe) }), LIB_CHANGE, expected)
  })
}

// The changed line (`OLD`) is in the app file itself.
for (const [name, source, probe = 'probe'] of [
  ['line after new without parentheses', 'export const other = new Set<Date>\nexport const probe = OLD\n'],
  [
    'default export after new without parentheses',
    'const s = new Set<Date>\nexport default {\n  a: OLD\n}\n',
    'default',
  ],
  ['decorator arguments after export default', `${C}export default @c({\n  a: OLD,\n})\nclass A {}\n`, 'default'],
  [
    'field after a generator that follows an arrow field',
    'class P {\n  a = () => {}\n  *g() {\n    return 1\n  }\n  z = OLD\n}\nexport { P as probe }\n',
  ],
  ['using declaration', `${F}using p = f(OLD);\nexport const probe = () => p;\n`],
]) {
  test(`changed line: ${name}`, () => {
    assertAffected(
      symbolWorkspace(source.replace('OLD', '1'), { ext: 'ts', second: consumer(probe) }),
      { 'apps/app/src/main.ts': source.replace('OLD', '2') },
      ['app', 'second'],
    )
  })
}

test('asset reference after an apostrophe inside a string', () => {
  assertAffected(
    symbolWorkspace('export const n=1;\n', {
      ext: 'ts',
      extra: {
        'assets/logo.svg': '<svg/>',
        'apps/app/src/a.ts': `const l = "don't"; import logo from '../../../assets/logo.svg'; console.log(l,logo);\n`,
      },
    }),
    { 'assets/logo.svg': '<svg>2</svg>' },
    ['app'],
  )
})

for (const depth of [12, 16, 20, 28]) {
  // Parsing time must not grow exponentially with the nesting depth.
  test(`nested JSX in attributes, depth ${depth}`, () => {
    let element = '<B/>'
    for (let i = 0; i < depth; i++) element = `<A x={[${element}]}/>`
    const source = `${WIDGET}export const P = () => ${element};\nexport const Q = () => <Widget/>;\n`
    assertAffected(symbolWorkspace(source), LIB_CHANGE, BOTH, {
      timeout: 10_000,
    })
  })
}

// Rust 2.2.2 does not detect Nx projects without a project.json. A project at the workspace root
// would own every file and be affected by any change.
test('Nx packages selected by ** do not include the workspace root', () => {
  const root = { 'nx.json': '{}', 'package.json': '{"name":"root","workspaces":["**"]}' }
  assertAffected({ ...PACKAGES, ...root }, CHANGE_A, ['a', 'b'])
})

test('tsconfig exclude inherited through an extends with a dot in its name and no .json', () => {
  const files = {
    'tsconfig.paths.json': '{"exclude":["**/*.spec.ts"]}',
    'apps/app/tsconfig.app.json': '{"extends":"../../tsconfig.paths"}',
    'apps/app/src/a.spec.ts': IMPORT_UI,
  }
  assertAffected(workspace(EXACT, 'export {}\n', files), CHANGE, ['ui'])
})

// `exports` naming build output. Without the source at the same path, Rust 2.2.2 misses `a` too.
const outputWorkspace = (fields, specifier) => ({
  'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}',
  '.gitignore': 'dist\n',
  'packages/lib/package.json': JSON.stringify({ name: '@x/lib', ...fields }),
  'packages/lib/src/index.ts': 'export const u = 0;\n',
  'packages/lib/src/internal/util.ts': 'export const u = 1;\n',
  'packages/a/package.json': '{"name":"@x/a"}',
  'packages/a/src/index.ts': `import { u } from '${specifier}';\nexport const a = u;\n`,
})
const UTIL_CHANGE = { 'packages/lib/src/internal/util.ts': 'export const u = 2;\n' }
const LIB_INDEX_CHANGE = { 'packages/lib/src/index.ts': 'export const u = 9;\n' }
const OUTPUT_EXPORTS = [
  [
    'a pattern key',
    { exports: { '.': './dist/index.js', './_internal/*': './dist/internal/*' } },
    '@x/lib/_internal/util.js',
    'dist/internal/util.js',
  ],
  [
    'an exact key',
    { exports: { './util': './dist/internal/util.js' } },
    '@x/lib/util',
    'dist/internal/util.js',
  ],
  [
    'esm, cjs and types directories',
    {
      exports: {
        './util': {
          types: './dist/types/internal/util.d.ts',
          import: './dist/esm/internal/util.mjs',
          require: './dist/cjs/internal/util.cjs',
        },
      },
    },
    '@x/lib/util',
    'dist/esm/internal/util.mjs',
  ],
]

for (const [name, fields, specifier, output] of OUTPUT_EXPORTS) {
  for (const [state, ignored] of [
    ['not built', {}],
    ['built', { [`packages/lib/${output}`]: 'export const u = 1;\n' }],
  ]) {
    test(`build output named by ${name} leads to its source, ${state}`, () => {
      assertAffected(outputWorkspace(fields, specifier), UTIL_CHANGE, ['@x/a', '@x/lib'], { ignored })
    })
    test(`build output named by ${name} does not lead to src/index, ${state}`, () => {
      assertAffected(outputWorkspace(fields, specifier), LIB_INDEX_CHANGE, ['@x/lib'], { ignored })
    })
  }
}

// Bundlers often name the output after the package, so for the package itself src/index wins.
for (const [state, ignored] of [
  ['not built', {}],
  ['built', { 'packages/lib/dist/internal/util.js': 'export const u = 1;\n' }],
]) {
  const files = () => outputWorkspace({ main: './dist/internal/util.js' }, '@x/lib')

  test(`build output named by main: an existing src/index wins, ${state}`, () => {
    assertAffected(files(), LIB_INDEX_CHANGE, ['@x/a', '@x/lib'], { ignored })
    assertAffected(files(), UTIL_CHANGE, ['@x/lib'], { ignored })
  })
  test(`build output named by main leads to its source without a src/index, ${state}`, () => {
    const { 'packages/lib/src/index.ts': _, ...withoutIndex } = files()
    assertAffected(withoutIndex, UTIL_CHANGE, ['@x/a', '@x/lib'], { ignored })
  })
}

test('build output without a source at the same path does not lead to src/index', () => {
  const files = outputWorkspace({ exports: { './gone': './dist/gone.js' } }, '@x/lib/gone')
  const ignored = { 'packages/lib/dist/gone.js': 'export const u = 1;\n' }
  assertAffected(files, LIB_INDEX_CHANGE, ['@x/lib'])
  assertAffected(files, LIB_INDEX_CHANGE, ['@x/lib'], { ignored })
})

test('build output of a package without src mirrors the package directory', () => {
  const files = outputWorkspace({ exports: { './tool': './dist/util.js' } }, '@x/lib/tool')
  delete files['packages/lib/src/index.ts']
  delete files['packages/lib/src/internal/util.ts']
  files['packages/lib/util.ts'] = 'export const u = 1;\n'
  assertAffected(files, { 'packages/lib/util.ts': 'export const u = 2;\n' }, ['@x/a', '@x/lib'])
})

// `sources` of @x/lib, whose project.json sets `sourceRoot`. Each case names the file that
// `specifier` stands for and one that it does not.
const nxOutputWorkspace = (fields, specifier, sourceRoot, sources) => ({
  'nx.json': '{}',
  'packages/lib/project.json': project('@x/lib', sourceRoot),
  'packages/lib/package.json': JSON.stringify({ name: '@x/lib', ...fields }),
  ...Object.fromEntries(sources.map((path) => [`packages/lib/${path}`, 'export const u = 1;\n'])),
  'packages/a/project.json': project('@x/a', 'packages/a/src'),
  'packages/a/src/index.ts': `import { u } from '${specifier}';\nexport const a = u;\n`,
})

for (const [name, fields, specifier, sourceRoot, imported, other, extra = []] of [
  [
    'a source named beside build output wins over src/index',
    { exports: { '.': { types: './dist/main.d.ts', default: './src/main.js' } } },
    '@x/lib',
    'packages/lib/src',
    'src/main.js',
    'src/index.ts',
  ],
  [
    'main in a source directory called lib wins over its index',
    { main: './lib/main.js' },
    '@x/lib',
    'packages/lib/lib',
    'lib/main.js',
    'lib/index.ts',
  ],
  [
    'build output of a directory entry leads to its index, not to a file in the package root',
    { exports: { './cfg': './dist/config.js' } },
    '@x/lib/cfg',
    'packages/lib',
    'src/config/index.ts',
    'config.ts',
  ],
  [
    'hand-written lib/test.js is not replaced by test.ts in the package root',
    { exports: { './*': './lib/*.js' } },
    '@x/lib/test',
    'packages/lib',
    'lib/test.js',
    'test.ts',
  ],
  [
    'lib/tool.js with a declaration beside it is a build of tool.ts',
    { exports: { './*': './lib/*.js' } },
    '@x/lib/tool',
    'packages/lib',
    'tool.ts',
    'other.ts',
    ['lib/tool.js', 'lib/tool.d.ts'],
  ],
]) {
  test(name, () => {
    const files = nxOutputWorkspace(fields, specifier, sourceRoot, [imported, other, ...extra])
    const change = 'export const u = 2;\n'
    assertAffected(files, { [`packages/lib/${imported}`]: change }, ['@x/a', '@x/lib'])
    assertAffected(files, { [`packages/lib/${other}`]: change }, ['@x/lib'])
  })
}
