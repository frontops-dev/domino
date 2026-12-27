// Regressions found while comparing a rewrite against the Rust implementation (2.2.2). Every
// expectation is what the Rust binary prints for the same repository, unless a comment says otherwise.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'

import { DOMINO_BIN, git_in, tempdir, write } from './helpers.mjs'

/**
 * Commit `files` on `main`, write `ignored` (untracked build output), then apply `change` to the
 * working tree without committing it.
 */
function scaffold(files, change, ignored = {}) {
  const root = tempdir()
  const writeAll = (entries) => {
    for (const [path, content] of Object.entries(entries)) write(join(root, path), content)
  }
  git_in(root, ['init', '-q'])
  writeAll(files)
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'a'])
  writeAll(ignored)
  writeAll(change)
  return root
}

function run(root, args = ['--json'], timeout = 20_000) {
  const result = spawnSync(DOMINO_BIN, ['affected', '--base', 'main', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout,
  })
  assert.ifError(result.error)
  return result
}

function assertAffected(files, change, expected, { ignored, timeout } = {}) {
  const result = run(scaffold(files, change, ignored), ['--json'], timeout)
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
      { 'libs/ui/lib/index.ts': X1, 'libs/ui/project.json': project('ui', 'libs/ui/lib') },
      { keepSrc: true },
    ),
    { 'libs/ui/lib/index.ts': X2 },
    BOTH,
  )
})

test('package main pointing at a directory, no src', () => {
  assertAffected(
    packageDirWorkspace('{"name":"@acme/ui","main":"lib"}', { 'libs/ui/lib/index.ts': X1 }),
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
  ['a string beside an unrelated index.ts', './lib/main.ts', { 'libs/ui/index.ts': 'export const x=0;\n' }],
]

for (const [name, exports, extra] of EXPORTS) {
  for (const [how, paths] of [
    ['through a tsconfig alias', DIR_ALIAS],
    ['by package name', {}],
  ]) {
    test(`package exports: ${name}, ${how}`, () => {
      assertAffected(
        packageDirWorkspace(
          JSON.stringify({ name: '@acme/ui', exports }),
          { 'libs/ui/lib/main.ts': X1, ...extra },
          { paths },
        ),
        { 'libs/ui/lib/main.ts': X2 },
        BOTH,
      )
    })
  }
}

// Also missed by Rust 2.2.2.
test('package exports: an exact subpath', () => {
  assertAffected(
    packageDirWorkspace(
      JSON.stringify({ name: '@acme/ui', exports: { './sub': './lib/main.ts' } }),
      { 'libs/ui/lib/main.ts': X1, 'apps/app/src/main.ts': "import {x} from '@acme/ui/sub'; console.log(x)\n" },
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
  JSON.stringify({ name: 'ui', exports: { './button': './src/button-entry.ts' } }),
  {
    'libs/ui/src/button-entry.ts': X1,
    'libs/ui-button/package.json': JSON.stringify({ name: 'ui/button', main: './src/main.ts' }),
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

// ---------------------------------------------------------------------------
// Workspace discovery and lockfiles
// ---------------------------------------------------------------------------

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

test('a malformed project.json is reported on stderr', () => {
  const root = scaffold(
    workspace(EXACT, "import {x} from '@acme/ui'\n", { 'libs/ui/project.json': '{"name":"ui",' }),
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
`
const LIB_CHANGE = {
  'libs/ui/src/index.ts': `export enum Events { Login = 'b' }
export interface Opts { a: 2 }
export const helper = () => 2;
export const Widget = () => 3;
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
    ...(second && { 'apps/b/project.json': project('second', 'apps/b/src'), 'apps/b/src/m.ts': second }),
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
    { ext: 'ts', second: "import { mixin } from '@r/app';\nexport const z = mixin(null as any);\n" },
    ALL,
  ],
  [
    'abstract new in a type alias',
    "import { Opts } from '@r/ui';\nexport type Ctor = abstract new (o: Opts) => object;\n",
    { ext: 'ts', second: "import { Ctor } from '@r/app';\nexport let z: Ctor;\n" },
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
    { ext: 'ts', extra: { 'apps/app/src/.hid.ts': "import { helper } from '@r/ui'; helper();\n" } },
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
    assertAffected(symbolWorkspace(source), LIB_CHANGE, BOTH, { timeout: 10_000 })
  })
}
