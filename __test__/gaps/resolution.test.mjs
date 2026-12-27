// Module resolution cases found by generating repositories and comparing Rust 2.2.2, the first Blood
// preview and TypeScript 6's own `ts.resolveModuleName`. Every expectation is the correct answer
// (TypeScript or Node), not what a given build prints. Run with DOMINO_BIN=<binary> node --test.
//
// `todo` marks the cases Rust 2.2.2 gets wrong as well: they are gaps, not regressions of the rewrite.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { DOMINO_BIN, git_in, tempdir, write } from '../helpers.mjs'

const X1 = 'export const x = 1;\n'
const X2 = 'export const x = 2;\n'
const RUST_TOO = { todo: 'also wrong in Rust 2.2.2' }

const project = (name, sourceRoot = `libs/${name}/src`) => JSON.stringify({ name, sourceRoot })
const tsconfig = (paths, options = { baseUrl: '.' }) => JSON.stringify({ compilerOptions: { ...options, paths } })
const pkg = (fields) => JSON.stringify({ name: '@acme/ui', ...fields })
const use = (specifier) => `import { x } from '${specifier}';\nexport const y = x;\n`

/** `ui` and an `app` whose main.ts imports `x` from `specifier`; `files` adds to or replaces them. */
const workspace = (specifier, files = {}) => ({
  'nx.json': '{}',
  'libs/ui/project.json': project('ui'),
  'apps/app/project.json': project('app', 'apps/app/src'),
  'apps/app/src/main.ts': use(specifier),
  ...files,
})

/** Commit `files` (and `links`), change each file of `changed` from X1 to X2, compare the affected projects. */
function check(files, changed, expected, { links = {}, ignored = {} } = {}) {
  const root = tempdir()
  git_in(root, ['init', '-q', '-b', 'main'])
  for (const [path, content] of Object.entries(files)) write(join(root, path), content)
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(root, path))
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'a'])
  for (const [path, content] of Object.entries(ignored)) write(join(root, path), content)
  for (const [path, content] of Object.entries(typeof changed === 'string' ? { [changed]: X2 } : changed)) {
    write(join(root, path), content)
  }
  const result = spawnSync(DOMINO_BIN, ['affected', '--base', 'main', '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), expected)
}

const BOTH = ['app', 'ui']
const UP = '../../../libs/ui'

// ---------------------------------------------------------------------------
// Regressions: Rust 2.2.2 is right, the preview is not
// ---------------------------------------------------------------------------

for (const sourceRoot of ['./libs/ui/src', './libs/ui', 'libs//ui/src', 'libs/ui/./src']) {
  test(`sourceRoot ${sourceRoot} is the same directory as its normalized form`, () => {
    check(
      workspace(`${UP}/src/a`, { 'libs/ui/project.json': project('ui', sourceRoot), 'libs/ui/src/a.ts': X1 }),
      'libs/ui/src/a.ts',
      BOTH,
    )
  })
}

for (const sourceRoot of ['.', './', './src']) {
  // Rust finds `app` and forgets `root`; the preview printed [].
  test(`project at the workspace root with sourceRoot ${sourceRoot}`, () => {
    const { 'libs/ui/project.json': _, ...files } = workspace('../../../src/a')
    check(
      { ...files, 'project.json': project('root', sourceRoot), 'src/a.ts': X1 },
      'src/a.ts',
      ['app', 'root'],
    )
  })
}

test('barrel in a project whose sourceRoot starts with ./', () => {
  check(
    workspace('../../../libs/kit/src', {
      'tsconfig.base.json': tsconfig({ '@acme/ui': ['libs/ui/src/index.ts'] }),
      'libs/ui/src/index.ts': X1,
      'libs/kit/project.json': project('kit', './libs/kit/src'),
      'libs/kit/src/index.ts': "export { x } from '@acme/ui';\n",
    }),
    'libs/ui/src/index.ts',
    BOTH,
  )
})

for (const [name, specifier] of [
  ['?inline', `${UP}/src/w?inline`],
  ['?worker', `${UP}/src/w?worker`],
  ['?url after the extension', `${UP}/src/w.ts?url`],
  ['?raw after the output extension', `${UP}/src/w.js?raw`],
  ['two parameters', `${UP}/src/w?a=1&b=2`],
  ['#fragment', `${UP}/src/w#frag`],
  ['? through a wildcard alias', '@s/w?worker'],
  ['? through a project name', 'ui/w?worker'],
]) {
  test(`bundler query in a specifier: ${name}`, () => {
    check(
      workspace(specifier, { 'tsconfig.base.json': tsconfig({ '@s/*': ['libs/ui/src/*'] }), 'libs/ui/src/w.ts': X1 }),
      'libs/ui/src/w.ts',
      BOTH,
    )
  })
}

// Guard for the fix above: a real file name wins over reading `#` as a fragment.
test('a file name that contains #', () => {
  check(
    workspace(`${UP}/src/a#b`, { 'libs/ui/src/a#b.ts': X1, 'libs/ui/src/a.ts': X1 }),
    'libs/ui/src/a#b.ts',
    BOTH,
  )
})

// `exports` applies to a package name. A relative import of the directory uses main, then index.
const RELATIVE_DIR = {
  'libs/ui/project.json': project('ui', 'libs/ui'),
  'libs/ui/package.json': pkg({ exports: './lib/main.ts' }),
  'libs/ui/index.ts': X1,
  'libs/ui/lib/main.ts': X1,
}
test('relative import of a package directory ignores exports', () => {
  check(workspace(UP, RELATIVE_DIR), 'libs/ui/index.ts', BOTH)
})
test('relative import of a package directory does not reach the exports entry', () => {
  check(workspace(UP, RELATIVE_DIR), 'libs/ui/lib/main.ts', ['ui'])
})

test('foo.d.ts wins over foo/index.ts', () => {
  check(
    workspace(`${UP}/src/types`, { 'libs/ui/src/types.d.ts': X1, 'libs/ui/src/types/index.ts': X1 }),
    'libs/ui/src/types.d.ts',
    BOTH,
  )
})

// ---------------------------------------------------------------------------
// Guards: failed on the preview, or risky and untested
// ---------------------------------------------------------------------------

for (const name of ['.hidden', '...rest']) {
  test(`import of a file named ${name}.ts`, () => {
    check(workspace(`${UP}/src/${name}`, { [`libs/ui/src/${name}.ts`]: X1 }), `libs/ui/src/${name}.ts`, BOTH)
  })
}

for (const name of ['[id]', '(group)', '@slot', 'a+b', 'a b', 'UPPER', 'a.b.c', "it's"]) {
  test(`wildcard alias to a file named ${name}.ts`, () => {
    check(
      {
        ...workspace(''),
        'tsconfig.base.json': tsconfig({ '@s/*': ['libs/ui/src/*'] }),
        [`libs/ui/src/${name}.ts`]: X1,
        'apps/app/src/main.ts': `import { x } from "@s/${name}";\nexport const y = x;\n`,
      },
      `libs/ui/src/${name}.ts`,
      BOTH,
    )
  })
}

// Rust 2.2.2 missed these: git quotes such paths unless told not to.
for (const name of ['ü', '日本']) {
  test(`non-ASCII file name ${name}.ts`, () => {
    check(workspace(`${UP}/src/${name}`, { [`libs/ui/src/${name}.ts`]: X1 }), `libs/ui/src/${name}.ts`, BOTH)
  })
}

const posix = { skip: process.platform === 'win32' }
test('import through a symlinked file', posix, () => {
  const files = workspace(`${UP}/src/link`, { 'libs/ui/src/real.ts': X1 })
  check(files, 'libs/ui/src/real.ts', BOTH, { links: { 'libs/ui/src/link.ts': 'real.ts' } })
})
test('wildcard alias through a symlinked directory', posix, () => {
  const files = workspace('@l/real', {
    'tsconfig.base.json': tsconfig({ '@l/*': ['linked/src/*'] }),
    'libs/ui/src/real.ts': X1,
  })
  check(files, 'libs/ui/src/real.ts', BOTH, { links: { linked: 'libs/ui' } })
})

test('wildcard alias whose first target does not exist', () => {
  check(
    workspace('@acme/ui', {
      'tsconfig.base.json': tsconfig({ '@acme/*': ['dist/libs/*', 'libs/*/src'] }),
      'libs/ui/project.json': project('nx-ui', 'libs/ui/src'),
      'libs/ui/src/index.ts': X1,
    }),
    'libs/ui/src/index.ts',
    ['app', 'nx-ui'],
  )
})

const TWO_WILDCARDS = {
  'tsconfig.base.json': tsconfig({ '@acme/*': ['libs/other/src/*'], '@acme/ui/*': ['libs/ui/src/*'] }),
  'libs/ui/src/button.ts': X1,
  'libs/other/project.json': project('other'),
  'libs/other/src/ui/button.ts': X1,
}
test('the wildcard with the longest prefix wins', () => {
  check(workspace('@acme/ui/button', TWO_WILDCARDS), 'libs/ui/src/button.ts', BOTH)
})
test('the wildcard with the shorter prefix does not', () => {
  check(workspace('@acme/ui/button', TWO_WILDCARDS), 'libs/other/src/ui/button.ts', ['other'])
})

for (const [name, configs] of [
  ['inherited through a parent directory', { 'config/p.json': tsconfig({ '@q/ui': ['../libs/ui/src/index.ts'] }, {}) }],
  ['relative to an inherited baseUrl', { 'config/p.json': tsconfig({ '@q/ui': ['libs/ui/src/index.ts'] }, { baseUrl: '..' }) }],
]) {
  test(`alias targets ${name}`, () => {
    check(
      workspace('@q/ui', { 'tsconfig.base.json': '{"extends":"./config/p"}', ...configs, 'libs/ui/src/index.ts': X1 }),
      'libs/ui/src/index.ts',
      BOTH,
    )
  })
}

// ---------------------------------------------------------------------------
// Gaps: wrong in Rust 2.2.2 as well
// ---------------------------------------------------------------------------

test('@acme/ui/src/button when the package has a src directory', RUST_TOO, () => {
  check(
    workspace('@acme/ui/src/button', { 'libs/ui/package.json': pkg({}), 'libs/ui/src/button.ts': X1 }),
    'libs/ui/src/button.ts',
    BOTH,
  )
})

for (const [name, exports, specifier] of [
  ['./*', { './*': './src/components/*.tsx' }, '@acme/ui/button'],
  ['./ui/*', { './ui/*': './src/components/*.tsx' }, '@acme/ui/ui/button'],
  ['./* with conditions', { './*': { types: './src/components/*.tsx', default: './dist/*.js' } }, '@acme/ui/button'],
  ['./*.js', { './*.js': './src/components/*.tsx' }, '@acme/ui/button.js'],
]) {
  test(`package exports pattern ${name}`, RUST_TOO, () => {
    check(
      workspace(specifier, { 'libs/ui/package.json': pkg({ exports }), 'libs/ui/src/components/button.tsx': X1 }),
      'libs/ui/src/components/button.tsx',
      BOTH,
    )
  })
}

test('package exports entry other than an existing src/index.ts', RUST_TOO, () => {
  check(
    workspace('@acme/ui', {
      'libs/ui/package.json': pkg({ exports: './src/main.ts' }),
      'libs/ui/src/index.ts': X1,
      'libs/ui/src/main.ts': X1,
    }),
    'libs/ui/src/main.ts',
    BOTH,
  )
})

for (const [name, imports, specifier] of [
  ['an exact key', { '#x': './src/lib/x.ts' }, '#x'],
  ['a pattern', { '#lib/*': './src/lib/*.ts' }, '#lib/x'],
]) {
  test(`package.json imports: ${name}`, RUST_TOO, () => {
    check(
      workspace('ui', {
        'libs/ui/package.json': JSON.stringify({ name: 'ui', imports }),
        'libs/ui/src/index.ts': `export { x } from '${specifier}';\n`,
        'libs/ui/src/lib/x.ts': X1,
      }),
      'libs/ui/src/lib/x.ts',
      BOTH,
    )
  })
}

test("a library's own tsconfig paths", RUST_TOO, () => {
  check(
    workspace('ui', {
      'libs/ui/tsconfig.json': tsconfig({ '@/*': ['./src/*'] }, {}),
      'libs/ui/src/index.ts': "export { x } from '@/x';\n",
      'libs/ui/src/x.ts': X1,
    }),
    'libs/ui/src/x.ts',
    BOTH,
  )
})

test('paths in a root tsconfig.json without tsconfig.base.json', RUST_TOO, () => {
  check(
    workspace('@q/ui', { 'tsconfig.json': tsconfig({ '@q/ui': ['libs/ui/src/index.ts'] }), 'libs/ui/src/index.ts': X1 }),
    'libs/ui/src/index.ts',
    BOTH,
  )
})

for (const [key, target, specifier] of [
  ['@acme-*', 'libs/*/src', '@acme-ui'],
  ['~*', 'libs/*/src', '~ui'],
  ['@acme/u*', 'libs/u*/src', '@acme/ui'],
  ['@acme/*/testing', 'libs/*/src', '@acme/ui/testing'],
  ['*', 'libs/*/src', 'ui'],
]) {
  test(`alias pattern ${key}`, RUST_TOO, () => {
    check(
      workspace(specifier, {
        'tsconfig.base.json': tsconfig({ [key]: [target] }),
        'libs/ui/project.json': project('nx-ui', 'libs/ui/src'),
        'libs/ui/src/index.ts': X1,
      }),
      'libs/ui/src/index.ts',
      ['app', 'nx-ui'],
    )
  })
}

test('import relative to baseUrl', RUST_TOO, () => {
  check(
    workspace('libs/ui/src/button', { 'tsconfig.base.json': tsconfig(undefined), 'libs/ui/src/button.ts': X1 }),
    'libs/ui/src/button.ts',
    BOTH,
  )
})

test('tsconfig extends ./tsconfig.paths without .json', RUST_TOO, () => {
  check(
    workspace('@q/ui', {
      'tsconfig.base.json': '{"extends":"./tsconfig.paths"}',
      'tsconfig.paths.json': tsconfig({ '@q/ui': ['libs/ui/src/index.ts'] }),
      'libs/ui/src/index.ts': X1,
    }),
    'libs/ui/src/index.ts',
    BOTH,
  )
})

for (const [name, specifier] of [
  ['..', '..'],
  ['../.', '../.'],
]) {
  test(`${name} is a directory, not the sibling file`, RUST_TOO, () => {
    check(
      workspace('', {
        'libs/ui/src/utils.ts': X1,
        'libs/ui/src/utils/index.ts': X1,
        'libs/ui/src/utils/deep/project.json': project('deep', 'libs/ui/src/utils/deep'),
        'libs/ui/src/utils/deep/a.ts': use(specifier),
        'apps/app/src/main.ts': 'export const y = 1;\n',
      }),
      'libs/ui/src/utils/index.ts',
      ['deep', 'ui'],
    )
  })
}

test('./types.js naming a hand-written types.d.ts', RUST_TOO, () => {
  check(workspace(`${UP}/src/types.js`, { 'libs/ui/src/types.d.ts': X1 }), 'libs/ui/src/types.d.ts', BOTH)
})

test('dist built from a package without src does not hide the source entry named by types', RUST_TOO, () => {
  check(
    workspace('@acme/ui', {
      '.gitignore': 'dist\n',
      'libs/ui/project.json': project('ui', 'libs/ui'),
      'libs/ui/package.json': pkg({ main: './dist/index.js', types: './index.ts' }),
      'libs/ui/index.ts': X1,
    }),
    'libs/ui/index.ts',
    BOTH,
    { ignored: { 'libs/ui/dist/index.js': X1 } },
  )
})

for (const query of ['?url', '?react']) {
  test(`asset import with ${query}`, RUST_TOO, () => {
    check(
      workspace('', {
        'libs/ui/src/logo.svg': '<svg a="1"/>\n',
        'apps/app/src/main.ts': `import logo from '${UP}/src/logo.svg${query}';\nexport const y = logo;\n`,
      }),
      { 'libs/ui/src/logo.svg': '<svg a="2"/>\n' },
      BOTH,
    )
  })
}

test('directory whose name ends in " b"', RUST_TOO, () => {
  check(workspace(`${UP}/src/plan b/a`, { 'libs/ui/src/plan b/a.ts': X1 }), 'libs/ui/src/plan b/a.ts', BOTH)
})
