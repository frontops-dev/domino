// Changes that only a comparison with the base revision shows: imports, re-exports, removed exports.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import test from 'node:test'

import { git_in, join, runCli, tempdir, write } from './helpers.mjs'

const project = (name) => JSON.stringify({ name, sourceRoot: `libs/${name}/src` })
const json = JSON.stringify

/** `ui` (`@a/ui`), `app` (uses `Button`) and `other` (uses `Card`), plus `files`. */
const workspace = (files) => ({
  'nx.json': '{}',
  'tsconfig.base.json': json({ compilerOptions: { baseUrl: '.', paths: { '@a/ui': ['libs/ui/src/index.ts'] } } }),
  'libs/ui/project.json': project('ui'),
  'libs/app/project.json': project('app'),
  'libs/other/project.json': project('other'),
  'libs/ui/src/index.ts': `export * from './card';\nexport * from './button';\n`,
  'libs/ui/src/button.ts': 'export const Button = 1;\n',
  'libs/ui/src/card.ts': 'export const Card = 1;\n',
  'libs/app/src/main.ts': `import { Button } from '@a/ui';\nexport const app = Button;\n`,
  'libs/other/src/main.ts': `import { Card } from '@a/ui';\nexport const other = Card;\n`,
  ...files,
})

/** Write each file; null deletes it. */
function apply(root, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(root, path))
    else write(join(root, path), content)
  }
}

function check(files, change, expected) {
  const root = tempdir()
  git_in(root, ['init', '-q'])
  apply(root, workspace(files))
  git_in(root, ['add', '-A'])
  git_in(root, ['commit', '-q', '-m', 'base'])
  apply(root, change)
  git_in(root, ['add', '-A']) // a rename is only seen between tracked files
  const result = runCli(root, ['affected', '--base', 'main', '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), expected)
}

const CARD = 'libs/ui/src/card.ts'
const INDEX = 'libs/ui/src/index.ts'

// ---------------------------------------------------------------------------
// Private names do not reach users of the same name from another file of the barrel
// ---------------------------------------------------------------------------

test('a new import does not mark users of the export it names', () => {
  check({}, { [CARD]: `import { Button } from './button';\nexport const Card = Button;\n` }, ['other', 'ui'])
})

test('a new import in a file nobody uses marks only its project', () => {
  check(
    { 'libs/other/src/main.ts': 'export const other = 1;\n' },
    { [CARD]: `import { Button } from './button';\nexport const Card = Button;\n` },
    ['ui'],
  )
})

test('an edited private function does not mark users of an export with its name', () => {
  const card = (n) => `function Button() {\n  return ${n};\n}\nexport const Card = Button();\n`
  check({ [CARD]: card(1) }, { [CARD]: card(2) }, ['other', 'ui'])
})

test('a changed import that is exported again reaches its users', () => {
  const button = (from) => `import { Button } from '${from}';\nexport { Button };\n`
  check(
    { 'libs/ui/src/button.ts': button('./one'), 'libs/ui/src/one.ts': 'export const Button = 1;\n', 'libs/ui/src/two.ts': 'export const Button = 2;\n' },
    { 'libs/ui/src/button.ts': button('./two') },
    ['app', 'ui'],
  )
})

test('an export that became private reaches its users', () => {
  check(
    { [CARD]: 'export const Card = 1;\nexport const c = 1;\n' },
    { [CARD]: 'const Card = 1;\nexport const c = 1;\n' },
    ['other', 'ui'],
  )
})

// ---------------------------------------------------------------------------
// Another specifier for the same file is no change
// ---------------------------------------------------------------------------

test('a file extension added to import and re-export specifiers', () => {
  const files = (ext) => ({
    [INDEX]: `export * from './card${ext}';\nexport * from './button${ext}';\n`,
    'libs/ui/src/button.ts': `import { size } from './size${ext}';\nexport const Button = size;\n`,
  })
  check(
    { ...files(''), 'libs/ui/src/size.ts': 'export const size = 1;\n' },
    files('.js'),
    ['ui'],
  )
})

test('a relative import replaced by the path alias of the same file', () => {
  const main = (from) => `import { Button } from '${from}';\nexport const app = Button;\n`
  const user = { 'libs/other/src/main.ts': `import { app } from '../../app/src/main';\nexport const other = app;\n` }
  check(
    { ...user, 'libs/app/src/main.ts': main('../../ui/src/index') },
    { 'libs/app/src/main.ts': main('@a/ui') },
    ['app'],
  )
})

// ---------------------------------------------------------------------------
// The base revision of what is not at the same place, or not an ES export
// ---------------------------------------------------------------------------

test('a removed export * behind export * as reaches users of the namespace', () => {
  check(
    {
      [INDEX]: `export * as api from './api';\n`,
      'libs/ui/src/api.ts': `export * from './card';\nexport * from './button';\n`,
      'libs/app/src/main.ts': `import { api } from '@a/ui';\nexport const app = api.Button;\n`,
      'libs/other/src/main.ts': 'export const other = 1;\n',
    },
    { 'libs/ui/src/api.ts': `export * from './card';\n`, 'libs/ui/src/button.ts': null },
    ['app', 'ui'],
  )
})

test('a removed export * does not reach users of a module that is still exported', () => {
  check(
    {
      [INDEX]: `export * as api from './api';\n`,
      'libs/ui/src/api.ts': `export * from './card';\nexport * from './button';\n`,
      'libs/app/src/main.ts': `import { api } from '@a/ui';\nexport const app = api.Button;\n`,
      'libs/other/src/main.ts': `import * as card from '../../ui/src/card';\nexport const other = card.Card;\n`,
    },
    { 'libs/ui/src/api.ts': `export * from './card';\n`, 'libs/ui/src/button.ts': null },
    ['app', 'ui'],
  )
})

test('an export removed from a renamed file reaches its users', () => {
  // `./card` names both paths. The padding keeps the files similar enough for a rename.
  const padding = Array.from({ length: 20 }, (_, i) => `// shared line ${i}\n`).join('')
  const button = { [INDEX]: `export * from './card';\n`, 'libs/ui/src/button.ts': 'export const unused = 1;\n' }
  check(
    { ...button, [CARD]: `${padding}export const Button = 1;\nexport const Card = 1;\n` },
    { [CARD]: null, 'libs/ui/src/card/index.ts': `${padding}export const Card = 1;\n` },
    ['app', 'ui'],
  )
})

for (const [name, lib] of [
  ['module.exports = { ... } on one line', (n) => `module.exports = { a: ${n} };\n`],
  ['module.exports = { ... } on several lines', (n) => `module.exports = {\n  a: ${n},\n};\n`],
  ['exports.a = ...', (n) => `exports.a = ${n};\n`],
  ['a private function in module.exports', (n) => `const f = () => ${n};\nmodule.exports = { a: f };\n`],
]) {
  test(`changed CommonJS export: ${name}`, () => {
    check(
      {
        'libs/ui/src/cjs.js': lib(1),
        'libs/app/src/main.ts': `const { a } = require('../../ui/src/cjs');\nexport const app = a;\n`,
      },
      { 'libs/ui/src/cjs.js': lib(2) },
      ['app', 'ui'],
    )
  })
}

test('a changed CommonJS export does not mark users of another one', () => {
  const lib = (n) => `module.exports = {\n  a: ${n},\n  b: 1,\n};\n`
  check(
    {
      'libs/ui/src/cjs.js': lib(1),
      'libs/app/src/main.ts': `const { a } = require('../../ui/src/cjs');\nexport const app = a;\n`,
      'libs/other/src/main.ts': `const { b } = require('../../ui/src/cjs');\nexport const other = b;\n`,
    },
    { 'libs/ui/src/cjs.js': lib(2) },
    ['app', 'ui'],
  )
})

// ---------------------------------------------------------------------------
// A moved file is the same module
// ---------------------------------------------------------------------------

// Keeps an edited file similar enough for git to see a rename
const PADDING = Array.from({ length: 20 }, (_, i) => `// shared line ${i}\n`).join('')
const SIZE = `${PADDING}export const size = 1;\n`
const button = (from) => `import { size } from '${from}';\nexport const Button = size;\n`

test('a moved file and its updated import', () => {
  check(
    { 'libs/ui/src/button.ts': button('./size'), 'libs/ui/src/size.ts': SIZE },
    {
      'libs/ui/src/button.ts': button('./parts/size'),
      'libs/ui/src/size.ts': null,
      'libs/ui/src/parts/size.ts': SIZE,
    },
    ['ui'],
  )
})

test('a moved file whose first line is an export', () => {
  const size = 'export const size = 1;\n'
  check(
    { 'libs/ui/src/button.ts': button('./size'), 'libs/ui/src/size.ts': size },
    { 'libs/ui/src/button.ts': button('./parts/size'), 'libs/ui/src/size.ts': null, 'libs/ui/src/parts/size.ts': size },
    ['ui'],
  )
})

for (const [name, barrel] of [
  ['export *', (dir) => `export * from './card';\nexport * from '${dir}/button';\n`],
  ['export { ... } from', (dir) => `export { Card } from './card';\nexport { Button } from '${dir}/button';\n`],
]) {
  test(`a moved file and its updated ${name}`, () => {
    const file = `${PADDING}export const Button = 1;\n`
    check(
      { [INDEX]: barrel('.'), 'libs/ui/src/button.ts': file },
      { [INDEX]: barrel('./parts'), 'libs/ui/src/button.ts': null, 'libs/ui/src/parts/button.ts': file },
      ['ui'],
    )
  })
}

test('a moved file whose import used the path alias', () => {
  const main = (path) => `import { app } from '${path}';\nexport const other = app;\n`
  const app = `${PADDING}export const app = 1;\n`
  const alias = (extra) => json({ compilerOptions: { baseUrl: '.', paths: { '@a/app/*': ['libs/app/src/*'], ...extra } } })
  check(
    {
      'tsconfig.base.json': alias({ '@a/ui': [INDEX] }),
      'libs/app/src/main.ts': app,
      'libs/other/src/main.ts': main('@a/app/main'),
      'libs/ui/src/card.ts': `import { other } from '../../other/src/main';\nexport const Card = other;\n`,
    },
    {
      'libs/app/src/main.ts': null,
      'libs/app/src/pages/main.ts': app,
      'libs/other/src/main.ts': main('@a/app/pages/main'),
    },
    ['app', 'other'],
  )
})

test('a moved importer with rewritten relative imports', () => {
  const file = (from) => `${PADDING}${button(from)}`
  check(
    { 'libs/ui/src/button.ts': file('./size'), 'libs/ui/src/size.ts': SIZE },
    {
      [INDEX]: `export * from './card';\nexport * from './parts/button';\n`,
      'libs/ui/src/button.ts': null,
      'libs/ui/src/parts/button.ts': file('../size'),
    },
    ['ui'],
  )
})

test('a moved file with one edited export marks the users of that export', () => {
  const file = (n) => `${PADDING}export const Button = ${n};\nexport const Card = 1;\n`
  check(
    { [INDEX]: `export * from './button';\n`, [CARD]: 'export const unused = 1;\n', 'libs/ui/src/button.ts': file(1) },
    {
      [INDEX]: `export * from './parts/button';\n`,
      'libs/ui/src/button.ts': null,
      'libs/ui/src/parts/button.ts': file(2),
    },
    ['app', 'ui'],
  )
})

test('an import that names another file than the moved one is a change', () => {
  check(
    { 'libs/ui/src/button.ts': button('./size'), 'libs/ui/src/size.ts': SIZE, 'libs/ui/src/wide.ts': 'export const size = 9;\n' },
    { 'libs/ui/src/button.ts': button('./wide'), 'libs/ui/src/size.ts': null, 'libs/ui/src/parts/size.ts': SIZE },
    ['app', 'ui'],
  )
})

// ---------------------------------------------------------------------------
// What a specifier named at the base revision
// ---------------------------------------------------------------------------

test('a file deleted in favour of the index of the directory with its name', () => {
  check(
    {
      'libs/ui/src/button.ts': button('./size'),
      'libs/ui/src/size.ts': 'export const size = 1;\n',
      'libs/ui/src/size/index.ts': 'export const size = 2;\n',
    },
    { 'libs/ui/src/button.ts': button('./size/index'), 'libs/ui/src/size.ts': null },
    ['app', 'ui'],
  )
})

test('a new file next to the directory with its name', () => {
  check(
    { 'libs/ui/src/button.ts': button('./size'), 'libs/ui/src/size/index.ts': 'export const size = 1;\n' },
    { 'libs/ui/src/button.ts': button('./size.js'), 'libs/ui/src/size.ts': 'export const size = 2;\n' },
    ['app', 'ui'],
  )
})

test('a file moved next to another file with the name that it imports', () => {
  const card = `${PADDING}import { size } from './size';\nexport const Card = size;\n`
  const barrel = (dir) => `export * from './${dir}/card';\nexport * from './button';\n`
  check(
    {
      [INDEX]: barrel('a'),
      [CARD]: 'export const unused = 1;\n',
      'libs/ui/src/a/card.ts': card,
      'libs/ui/src/a/size.ts': 'export const size = 1;\n',
      'libs/ui/src/b/size.ts': 'export const size = "a different file";\nexport const more = 1;\n',
    },
    {
      [INDEX]: barrel('b'),
      'libs/ui/src/a/card.ts': null,
      'libs/ui/src/a/size.ts': null,
      'libs/ui/src/b/card.ts': card,
    },
    ['other', 'ui'],
  )
})

test('an alias that is repointed while its importer switches to a relative path', () => {
  const tsconfig = (theme) =>
    json({ compilerOptions: { baseUrl: '.', paths: { '@a/ui': [INDEX], '@a/theme': [`libs/ui/src/${theme}.ts`] } } })
  const card = (from) => `import { color } from '${from}';\nexport const Card = color;\n`
  check(
    {
      'tsconfig.base.json': tsconfig('light'),
      [CARD]: card('@a/theme'),
      'libs/ui/src/light.ts': 'export const color = 1;\n',
      'libs/ui/src/dark.ts': 'export const color = 2;\n',
    },
    { 'tsconfig.base.json': tsconfig('dark'), [CARD]: card('./dark') },
    ['other', 'ui'],
  )
})

// ---------------------------------------------------------------------------
// Names that are not private, and names that are not declared
// ---------------------------------------------------------------------------

for (const [name, changed] of [
  ['edited', 'interface Card {\n  a: 2;\n}\n'],
  ['removed', ''],
]) {
  test(`a declaration without export ${name} in a .d.ts file`, () => {
    const types = (card) => `${card}export interface Bar {\n  b: 1;\n}\n`
    check(
      {
        [INDEX]: `export * from './types';\nexport * from './button';\n`,
        [CARD]: 'export const unused = 1;\n',
        'libs/ui/src/types.d.ts': types('interface Card {\n  a: 1;\n}\n'),
        'libs/other/src/main.ts': `import type { Card } from '@a/ui';\nexport const other: Card | null = null;\n`,
      },
      { 'libs/ui/src/types.d.ts': types(changed) },
      ['other', 'ui'],
    )
  })
}

test('a changed assignment to a global does not mark what else uses the global', () => {
  const card = (title) => `document.title = '${title}';\nexport const Card = () => document.body;\n`
  check({ [CARD]: card('a') }, { [CARD]: card('b') }, ['ui'])
})

// ---------------------------------------------------------------------------
// Ways to write the name of a module that is loaded at run time
// ---------------------------------------------------------------------------

for (const [name, load] of [
  ['require() with a template', 'const { a } = require(`../../ui/src/cjs`);'],
  ['require() with a trailing comma', `const { a } = require(\n  '../../ui/src/cjs',\n);`],
  ['import() with a template', 'const { a } = await import(`../../ui/src/cjs`);'],
  ['import() with a trailing comma', `const { a } = await import(\n  '../../ui/src/cjs',\n);`],
  ['import() with options', `const { a } = await import('../../ui/src/cjs', { with: {} });`],
]) {
  test(name, () => {
    check(
      { 'libs/ui/src/cjs.js': 'exports.a = 1;\n', 'libs/app/src/main.ts': `${load}\nexport const app = a;\n` },
      { 'libs/ui/src/cjs.js': 'exports.a = 2;\n' },
      ['app', 'ui'],
    )
  })
}
