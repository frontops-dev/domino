// Change tracing: git settings, changed line -> symbol, symbol -> dependents.
//
// Three groups:
//   1. fails on the first preview, fixed in the source since (reading the git diff)
//   2. guards: right today, no other test covers them
//   3. KNOWN: wrong in Rust 2.2.2 and in the rewrite alike. `todo` keeps the suite green while they
//      fail; drop it from a case once it is fixed.
//
// DOMINO_BIN=.../domino NAPI_RS_NATIVE_LIBRARY_PATH=.../domino.linux-x64-gnu.node node --test __test__/gaps/semantics.test.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { DOMINO_BIN, git_in, tempdir, write } from '../helpers.mjs'

const project = (name) => JSON.stringify({ name, sourceRoot: `libs/${name}/src` })
const INDEX = 'libs/lib/src/index.ts'
const XY = 'export const x = 1;\nexport const y = 1;\n'
const XY2 = 'export const x = 2;\nexport const y = 1;\n'
const Y = 'export const y = 1;\n'
const use = (name) => `import { ${name} } from '@a/lib';\nexport const u = ${name};\n`
const BOTH = ['app', 'lib']
const ALL = ['app', 'lib', 'other']

/** `lib` (index.ts is `lib`), `app` (main.ts is `app`) and `other`, which only uses `y`. */
const workspace = (lib, app = use('x'), extra = {}) => ({
  'nx.json': '{}',
  'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@a/lib': [INDEX] } } }),
  'libs/lib/project.json': project('lib'),
  'libs/app/project.json': project('app'),
  'libs/other/project.json': project('other'),
  [INDEX]: lib,
  'libs/app/src/main.ts': app,
  'libs/other/src/main.ts': use('y'),
  ...extra,
})

function commit(files) {
  const root = tempdir()
  git_in(root, ['init', '-q'])
  apply(root, files)
  git_in(root, ['add', '-A'])
  git_in(root, ['commit', '-q', '-m', 'a'])
  return root
}

/** Write each file; null deletes it. */
function apply(root, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) rmSync(join(root, path))
    else write(join(root, path), content)
  }
}

function affected(root, { cwd = root, env = {}, args = ['--base', 'main'] } = {}) {
  const result = spawnSync(DOMINO_BIN, ['affected', ...args, '--json'], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout).sort()
}

function check(files, change, expected, options) {
  const root = commit(files)
  if (typeof change === 'function') change(root)
  else apply(root, change)
  assert.deepStrictEqual(affected(root, options), expected)
}

// ---------------------------------------------------------------------------
// 1. Git settings of the user must not change the result. A miss here is total: [] and exit 0.
// ---------------------------------------------------------------------------

for (const [key, value] of [
  ['color.ui', 'always'], // Rust 2.2.2 got the two color settings right, the rest of this table wrong
  ['color.diff', 'always'],
  ['diff.noprefix', 'true'],
  ['diff.mnemonicPrefix', 'true'],
  ['diff.external', 'true'],
]) {
  test(`git config ${key}=${value}`, () => {
    check(
      workspace(XY),
      (root) => {
        git_in(root, ['config', key, value])
        apply(root, { [INDEX]: XY2 })
      },
      BOTH,
    )
  })
}

test('GIT_EXTERNAL_DIFF in the environment', () => {
  check(workspace(XY), { [INDEX]: XY2 }, BOTH, { env: { GIT_EXTERNAL_DIFF: 'true' } })
})

test('a diff driver command from .gitattributes', () => {
  check(
    workspace(XY, use('x'), { '.gitattributes': '*.ts diff=up\n' }),
    (root) => {
      git_in(root, ['config', 'diff.up.command', 'true'])
      apply(root, { [INDEX]: XY2 })
    },
    BOTH,
  )
})

for (const dir of ['ü', '日本']) {
  test(`changed file in a directory named ${dir}`, () => {
    const file = `libs/lib/src/${dir}/m.ts`
    check(workspace(`export * from './${dir}/m';\n`, use('x'), { [file]: XY }), { [file]: XY2 }, BOTH)
  })
}

test('changed asset with a non-ASCII name', () => {
  check(
    workspace(`import t from './tü.html';\nexport const x = t;\nexport const y = 1;\n`, use('x'), {
      'libs/lib/src/tü.html': '<a/>',
    }),
    { 'libs/lib/src/tü.html': '<b/>' },
    BOTH,
  )
})

// Rust 2.2.2 was wrong in all of these too. The second argument is what caused it.
const fixed = (name, _cause, files, change, expected) => test(name, () => check(files, change, expected))

fixed(
  'generated file marked -diff in .gitattributes',
  'git reports it as binary; needs git diff --text',
  workspace(XY, use('x'), { '.gitattributes': '*.ts -diff\n' }),
  { [INDEX]: XY2 },
  BOTH,
)

fixed(
  'textconv driver from .gitattributes',
  'needs git diff --no-textconv',
  workspace(XY, use('x'), { '.gitattributes': '*.ts diff=up\n' }),
  (root) => {
    git_in(root, ['config', 'diff.up.textconv', 'wc -l <'])
    apply(root, { [INDEX]: XY2 })
  },
  BOTH,
)

fixed(
  'diff.interHunkContext marks unchanged neighbours',
  'needs git diff --inter-hunk-context=0',
  workspace('export const x = 1;\nexport const y = 1;\nexport const z = 1;\n'),
  (root) => {
    git_in(root, ['config', 'diff.interHunkContext', '10'])
    apply(root, { [INDEX]: 'export const x = 2;\nexport const y = 1;\nexport const z = 2;\n' })
  },
  BOTH,
)

fixed(
  'changed file in a directory whose name ends in " b"',
  'the path is read from the ambiguous "diff --git" line',
  workspace(`export * from './plan b/m';\n`, use('x'), { 'libs/lib/src/plan b/m.ts': XY }),
  { 'libs/lib/src/plan b/m.ts': XY2 },
  BOTH,
)

fixed('empty file added', 'a diff without hunks is dropped', workspace(XY), (root) => {
  apply(root, { 'libs/lib/src/empty.ts': '' })
  git_in(root, ['add', '-A'])
}, ['lib'])

fixed('source file with a NUL byte', 'git reports it as binary', workspace(`${XY}export const n = '\0';\n`), {
  [INDEX]: `${XY2}export const n = '\0';\n`,
}, BOTH)

fixed('changed source file in Latin-1', 'read as strict UTF-8', workspace(Buffer.from(`${XY}// \xe9\n`, 'latin1')), {
  [INDEX]: Buffer.from(`${XY2}// \xe9\n`, 'latin1'),
}, BOTH)

fixed('dependent source file in Latin-1', 'read as strict UTF-8', workspace(XY, Buffer.from(`${use('x')}// \xe9\n`, 'latin1')), {
  [INDEX]: XY2,
}, BOTH)

// ---------------------------------------------------------------------------
// 2. Guards
// ---------------------------------------------------------------------------

for (const [key, value] of [
  ['diff.renames', 'copies'],
  ['diff.renames', 'false'],
  ['diff.context', '5'],
  ['diff.srcPrefix', 'x/'],
  ['diff.dstPrefix', 'y/'],
  ['diff.wsErrorHighlight', 'all'],
  ['diff.colorMoved', 'zebra'],
  ['diff.wordRegex', '.'],
  ['diff.relative', 'false'],
]) {
  test(`git config ${key}=${value} (guard)`, () => {
    check(
      workspace(XY),
      (root) => {
        git_in(root, ['config', key, value])
        apply(root, { [INDEX]: XY2 })
      },
      BOTH,
    )
  })
}

for (const dir of ['mono', 'my repo', '[m]', 'a/b']) {
  test(`workspace in the subfolder "${dir}" of the git repository`, () => {
    const files = Object.fromEntries(Object.entries(workspace(XY)).map(([k, v]) => [`${dir}/${k}`, v]))
    const root = commit({ ...files, 'outside.ts': '1\n' })
    const cwd = join(root, dir)
    apply(root, { 'outside.ts': '2\n' })
    assert.deepStrictEqual(affected(root, { cwd }), [], 'a change outside the workspace')
    // A pure deletion reads the base revision, whose paths are relative to the repository root
    apply(root, { [`${dir}/${INDEX}`]: 'export const y = 1;\n' })
    assert.deepStrictEqual(affected(root, { cwd }), BOTH)
  })
}

test('committed on the branch, then reverted in the working tree', () => {
  check(
    workspace(XY),
    (root) => {
      git_in(root, ['checkout', '-q', '-b', 'f'])
      apply(root, { [INDEX]: XY2 })
      git_in(root, ['commit', '-q', '-am', 'b'])
      apply(root, { [INDEX]: XY })
    },
    [],
  )
})

test('detached head after merging main: only the branch side counts', () => {
  check(
    workspace(XY),
    (root) => {
      git_in(root, ['checkout', '-q', '-b', 'f'])
      apply(root, { [INDEX]: XY2 })
      git_in(root, ['commit', '-q', '-am', 'b'])
      git_in(root, ['checkout', '-q', 'main'])
      apply(root, { 'libs/other/src/z.ts': 'export const z = 1;\n' })
      git_in(root, ['add', '-A'])
      git_in(root, ['commit', '-q', '-m', 'c'])
      git_in(root, ['checkout', '-q', 'f'])
      git_in(root, ['merge', '-q', 'main', '-m', 'm'])
      git_in(root, ['checkout', '-q', '--detach'])
    },
    BOTH,
  )
})

test('no merge base: compares with the base itself', () => {
  check(
    workspace(XY),
    (root) => {
      git_in(root, ['checkout', '-q', '--orphan', 'f'])
      apply(root, { [INDEX]: XY2 })
      git_in(root, ['add', '-A'])
      git_in(root, ['commit', '-q', '-m', 'b'])
    },
    BOTH,
  )
})

test('shallow clone and linked worktree', () => {
  const origin = commit(workspace(XY))
  git_in(origin, ['checkout', '-q', '-b', 'f'])
  apply(origin, { [INDEX]: XY2 })
  git_in(origin, ['commit', '-q', '-am', 'b'])
  const clone = join(tempdir(), 'clone')
  git_in(origin, ['clone', '-q', '--depth', '1', '--no-single-branch', `file://${origin}`, clone])
  assert.deepStrictEqual(affected(clone, { args: ['--base', 'origin/main'] }), BOTH)

  git_in(origin, ['checkout', '-q', 'main'])
  const worktree = join(tempdir(), 'worktree')
  git_in(origin, ['worktree', 'add', '-q', worktree, 'f'])
  assert.deepStrictEqual(affected(worktree), BOTH)
})

test('unresolved merge conflict in the changed file', () => {
  // Rust 2.2.2 gave up on the unparsable file and missed `app`.
  check(
    workspace(XY),
    { [INDEX]: '<<<<<<< HEAD\nexport const x = 2;\n=======\nexport const x = 3;\n>>>>>>> f\nexport const y = 1;\n' },
    BOTH,
  )
})

test('mode-only change affects nothing', { skip: process.platform === 'win32' }, () => {
  check(workspace(XY), (root) => chmodSync(join(root, INDEX), 0o755), [])
})

for (const text of [
  '@@ -14 +14 @@',
  'diff --git a/q b/q',
  'rename to foo.ts',
  'Binary files a and b differ',
  '++ b/foo',
  'a\r@@ -14 +14 @@',
]) {
  test(`file content that looks like diff syntax: ${JSON.stringify(text)}`, () => {
    const before = 'export const x = `\n`;\nexport const y = 1;\n'
    const after = `export const x = \`\n${text}\n\`;\nexport const y = 1;\n`
    check(workspace(before), { [INDEX]: after }, BOTH)
    check(workspace(after), { [INDEX]: before }, BOTH)
  })
}

// Every inner line of every kind of declaration belongs to `x`, whatever happens to it.
const DECLARATIONS = {
  function: 'export function x(\n  a: number,\n) {\n  const t = a;\n\n  return t;\n}',
  overloads: 'export function x(a: string): string;\nexport function x(a: number): number;\nexport function x(a: any) {\n  return a;\n}',
  arrow: 'export const x = (\n  a: number,\n) => {\n  return a;\n};',
  object: 'export const x = {\n  a: 1,\n  b: {\n    c: 2,\n  },\n  get e() {\n    return 2;\n  },\n} as const;',
  class: 'export class x<T> extends Object\n  implements Q {\n  static a = 1;\n  #p = 2;\n\n  constructor(\n    private z: number,\n  ) {\n    super();\n  }\n\n  static {\n    x.a = 2;\n  }\n\n  async m<U>(u: U) {\n    return u;\n  }\n}',
  'abstract class': 'export abstract class x {\n  abstract a: number;\n  abstract m(): void;\n}',
  interface: 'export interface x<T = string>\n  extends Object {\n  a: T;\n  b?: {\n    c: number;\n  };\n  m(\n    p: number,\n  ): void;\n}',
  'union type': "export type x =\n  | 'a'\n  | 'b'\n  | { k: 1 };",
  'conditional type': "export type x<T> = T extends string\n  ? 'a'\n  : T extends infer U\n    ? U\n    : never;",
  'mapped type': 'export type x<T> = {\n  readonly [K in keyof T]?:\n    T[K];\n};',
  enum: "export enum x {\n  A = 'a',\n  B = 'b',\n}",
  'merged interface and class': 'export interface x {\n  a: number;\n}\nexport class x {\n  b = 1;\n}',
  'interface declared twice': 'export interface x {\n  a: number;\n}\nexport interface x {\n  b: number;\n}',
  'exported after': 'const inner = {\n  a: 1,\n  b: 2,\n};\nexport { inner as x };',
  IIFE: 'export const x = (() => {\n  const t = 1;\n  return t;\n})();',
}

for (const [name, source] of Object.entries(DECLARATIONS)) {
  test(`each line of a declaration: ${name}`, () => {
    const lines = source.split('\n')
    const app = `import { x } from '@a/lib';\nexport type U = typeof x;\nexport const u = x as any;\n`
    const wrap = (body) => `export const y = 1;\n${body.join('\n')}\n`
    const root = commit(workspace(wrap(lines), app))
    lines.forEach((line, i) => {
      const edited = [...lines]
      edited[i] = `${line} // edited`
      apply(root, { [INDEX]: wrap(edited) })
      assert.deepStrictEqual(affected(root), BOTH, `edit line ${i + 1}: ${line}`)
      if (i === 0 || /^export (interface|class) x \{$/.test(line)) return // a line above the declaration is outside it
      if (/^export (function|\{)/.test(line)) return
      const inserted = [...lines.slice(0, i), '  // inserted', ...lines.slice(i)]
      apply(root, { [INDEX]: wrap(inserted) })
      assert.deepStrictEqual(affected(root), BOTH, `insert before line ${i + 1}: ${line}`)
    })
  })
}

/** Small deterministic random numbers, so a failing seed can be replayed. */
function random(seed) {
  let state = seed * 2654435761 + 1
  const next = () => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) | 0
    return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32
  }
  return { chance: (p) => next() < p, int: (n) => Math.floor(next() * n), pick: (a) => a[Math.floor(next() * a.length)] }
}

/**
 * A random workspace whose affected projects are known by construction: modules (import cycles
 * included) export symbols built from imported and local ones, behind a chain of `export *` barrels.
 */
function randomGraph(seed) {
  const r = random(seed)
  const projects = Array.from({ length: 3 + r.int(4) }, (_, i) => `p${i}`)
  const modules = projects.flatMap((name) =>
    Array.from({ length: 1 + r.int(3) }, (_, i) => ({
      name,
      id: `m${i}`,
      file: `libs/${name}/src/m${i}.ts`,
      symbols: Array.from({ length: 1 + r.int(3) }, (_, s) => `s${s}`),
    })),
  )
  const files = { 'nx.json': '{}' }
  const paths = {}
  for (const name of projects) {
    files[`libs/${name}/project.json`] = project(name)
    paths[`@w/${name}`] = [`libs/${name}/src/index.ts`]
    let barrel = modules
      .filter((m) => m.name === name)
      .flatMap((m) =>
        m.symbols.map((s) =>
          r.chance(0.3)
            ? `import { ${s} as ${m.id}_${s} } from './${m.id}';\nexport { ${m.id}_${s} };\n`
            : `export { ${s} as ${m.id}_${s} } from './${m.id}';\n`,
        ),
      )
      .join('')
    for (let i = r.int(4); i > 0; i--) {
      files[`libs/${name}/src/b${i}.ts`] = barrel
      barrel = `export * from './b${i}';\n`
    }
    files[`libs/${name}/src/index.ts`] = barrel
  }
  files['tsconfig.base.json'] = JSON.stringify({ compilerOptions: { baseUrl: '.', paths } })

  const users = new Map() // symbol key -> keys of the symbols built from it
  const lines = new Map() // symbol key -> index of a line in its body
  for (const m of modules) {
    const key = (s, file = m.file) => `${file}#${s}`
    const source = []
    const names = new Map() // expression -> key
    for (let i = r.int(4); i > 0; i--) {
      const from = r.pick(modules)
      if (from === m) continue
      const s = r.pick(from.symbols)
      const [path, exported] = from.name === m.name ? [`./${from.id}`, s] : [`@w/${from.name}`, `${from.id}_${s}`]
      const namespace = r.chance(0.3)
      source.push(namespace ? `import * as i${i} from '${path}';` : `import { ${exported} as i${i} } from '${path}';`)
      names.set(namespace ? `i${i}.${exported}` : `i${i}`, key(s, from.file))
    }
    const all = [...(r.chance(0.5) ? ['helper'] : []), ...m.symbols]
    for (const s of all) names.set(s, key(s))
    for (const s of all) {
      const used = [...names].filter(([, k]) => k !== key(s) && r.chance(0.3))
      for (const [, k] of used) users.set(k, [...(users.get(k) ?? []), key(s)])
      const list = `[${used.map(([expression]) => expression).join(', ')}]`
      const prefix = s === 'helper' ? '' : 'export '
      lines.set(key(s), source.length + 1)
      source.push(
        ...r
          .pick([
            `const ${s} = () => {\n  return ${list};\n};`,
            `function ${s}() {\n  return ${list};\n}`,
            `class ${s} {\n  m = () => ${list};\n}`,
          ])
          .split('\n')
          .map((line, i) => (i === 0 ? prefix + line : line)),
      )
    }
    files[m.file] = `${source.join('\n')}\n`
  }

  const change = {}
  const reached = new Set()
  for (let i = r.pick([1, 1, 2, 4]); i > 0; i--) reached.add(r.pick([...lines.keys()]))
  for (const key of reached) {
    const file = key.split('#')[0]
    const text = (change[file] ?? files[file]).split('\n')
    text[lines.get(key)] += ' // edited'
    change[file] = text.join('\n')
  }
  for (const key of reached) for (const user of users.get(key) ?? []) reached.add(user)
  return { files, change, expected: [...new Set([...reached].map((key) => key.split('/')[1]))].sort() }
}

test('random dependency graphs with a known answer', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const { files, change, expected } = randomGraph(seed)
    const root = commit(files)
    apply(root, change)
    assert.deepStrictEqual(affected(root), expected, `seed ${seed}`)
  }
})

test('a barrel chain and a dependency chain of 3000 files', () => {
  for (const [first, link, last] of [
    [XY, (i) => `export * from './b${i - 1}';\n`, (n) => `export * from './b${n}';\n`],
    [
      'export const v0 = 1;\n',
      (i) => `import { v${i - 1} } from './b${i - 1}';\nexport const v${i} = () => v${i - 1};\n`,
      (n) => `export { v${n} as x } from './b${n}';\n`,
    ],
  ]) {
    const files = { 'libs/lib/src/b0.ts': first }
    for (let i = 1; i < 3000; i++) files[`libs/lib/src/b${i}.ts`] = link(i)
    check(workspace(last(2999), use('x'), files), { 'libs/lib/src/b0.ts': first.replace('= 1', '= 2') }, BOTH)
  }
})

// ---------------------------------------------------------------------------
// 3. KNOWN: missed by Rust 2.2.2 too
// ---------------------------------------------------------------------------

const known = (name, reason, files, change, expected, options) =>
  test(name, { todo: reason }, () => check(files, change, expected, options))


{
  // At column 0 only the wrapper of an unexported declaration is hit, which yields no symbol.
  const reason = 'the first line of an unexported declaration maps to no symbol'
  for (const [name, before, after] of [
    ['one-line function', 'function helper() { return 1; }\n', 'function helper() { return 2; }\n'],
    ['function signature', 'function helper(a = 1) {\n  return a;\n}\n', 'function helper(a = 2) {\n  return a;\n}\n'],
    ['class heritage', 'class helper extends A {\n  m() {}\n}\n', 'class helper extends B {\n  m() {}\n}\n'],
  ]) {
    known(
      `edit the first line of a private ${name}`,
      reason,
      workspace(`${before}export const x = () => helper;\n${Y}`),
      { [INDEX]: `${after}export const x = () => helper;\n${Y}` },
      BOTH,
    )
  }
  known(
    'edit a one-line private type',
    reason,
    workspace(`type Kind = 'a';\nexport interface x { kind: Kind }\n${Y}`, "import type { x } from '@a/lib';\nexport type U = x;\n"),
    { [INDEX]: `type Kind = 'b';\nexport interface x { kind: Kind }\n${Y}` },
    BOTH,
  )
  known(
    'edit the signature of a function exported below',
    reason,
    workspace(`function x(a = 1) {\n  return a;\n}\nexport { x };\n${Y}`),
    { [INDEX]: `function x(a = 2) {\n  return a;\n}\nexport { x };\n${Y}` },
    BOTH,
  )
}

for (const [name, before, after] of [
  ['destructured export', 'export const { x } = make(1);\n', 'export const { x } = make(2);\n'],
  ['second declarator', 'export const w = 1,\n  x = 1;\n', 'export const w = 1,\n  x = 2;\n'],
  ['namespace body', 'export namespace x {\n  export const a = 1;\n}\n', 'export namespace x {\n  export const a = 2;\n}\n'],
  ['indented export', '  export const x = 1;\n', '  export const x = 2;\n'],
  ['assignment to an export', 'export function x() {}\nx.title = 1;\n', 'export function x() {}\nx.title = 2;\n'],
]) {
  known(`changed line maps to no or another symbol: ${name}`, 'not mapped', workspace(before + Y), { [INDEX]: after + Y }, BOTH)
}

{
  const reason = 'a hunk that also adds lines ignores the lines it removes'
  const change = (after) => ({ [INDEX]: after })
  known('export renamed', reason, workspace(XY), change('export const z = 1;\nexport const y = 1;\n'), BOTH)
  known('export deleted next to an edited one', reason, workspace(XY), change('export const y = 2;\n'), ALL)
  known(
    'specifier removed from a one-line export list',
    reason,
    workspace('const x = 1, y = 1;\nexport { x, y };\n'),
    change('const x = 1, y = 1;\nexport { y };\n'),
    ['app', 'lib', 'other'],
  )
}

{
  const reason = 'a changed import or export * line maps to no symbol'
  const parts = { 'libs/lib/src/a.ts': XY, 'libs/lib/src/b.ts': XY2 }
  known(
    'import path changed',
    reason,
    workspace(`import { x as v } from './a';\nexport const x = v;\n${Y}`, use('x'), parts),
    { [INDEX]: `import { x as v } from './b';\nexport const x = v;\n${Y}` },
    BOTH,
  )
  known('export * path changed', reason, workspace("export * from './a';\n", use('x'), parts), { [INDEX]: "export * from './b';\n" }, ALL)
  known('export * removed', reason, workspace(`export * from './a';\n${Y}`, use('x'), parts), { [INDEX]: Y }, BOTH)
  known(
    'path of a multi-line re-export changed',
    reason,
    workspace("export {\n  x,\n  y,\n} from './a';\n", use('x'), parts),
    { [INDEX]: "export {\n  x,\n  y,\n} from './b';\n" },
    ALL,
  )
  known(
    'file deleted together with its export * line',
    'symbols of a deleted file are not traced',
    workspace(`export * from './a';\n${Y}`, use('x'), { 'libs/lib/src/a.ts': 'export const x = 1;\n' }),
    { 'libs/lib/src/a.ts': null, [INDEX]: Y },
    BOTH,
  )
}

for (const [name, source] of [
  ['destructured', "import * as L from '@a/lib';\nconst { x } = L;\nexport const u = x;\n"],
  ['with a string key', "import * as L from '@a/lib';\nexport const u = L['x'];\n"],
  ['spread', "import * as L from '@a/lib';\nexport const u = { ...L };\n"],
  ['import() destructured', "export const f = async () => {\n  const { x } = await import('@a/lib');\n  return x;\n};\n"],
  ['import().then member', "export const routes = [{ load: () => import('@a/lib').then((m) => m.x) }];\n"],
  ['import() member', "export const f = async () => {\n  const m = await import('@a/lib');\n  return m.x;\n};\n"],
  ['require() destructured', "const { x } = require('@a/lib');\nexport const u = x;\n"],
  ['import type query', "export type U = import('@a/lib').x;\n"],
]) {
  known(`namespace use: ${name}`, 'only L.x on a static namespace import is traced', workspace(XY, source), { [INDEX]: XY2 }, BOTH)
}

for (const [name, barrel] of [
  ['export * as', "export * as ns from './a';\n"],
  ['import * as, then export', "import * as ns from './a';\nexport { ns };\n"],
]) {
  known(
    `namespace re-export: ${name}`,
    'namespace re-exports are not traced',
    workspace(barrel + Y, "import { ns } from '@a/lib';\nexport const u = ns.x;\n", { 'libs/lib/src/a.ts': 'export const x = 1;\n' }),
    { 'libs/lib/src/a.ts': 'export const x = 2;\n' },
    BOTH,
  )
}

known(
  'default function used by name in its own file',
  'only "default" is traced, not the local name',
  workspace(`export default function make() {\n  return 1;\n}\nexport const x = () => make();\n${Y}`),
  { [INDEX]: `export default function make() {\n  return 2;\n}\nexport const x = () => make();\n${Y}` },
  BOTH,
)

known(
  'Angular templateUrl of a component used by another project',
  'an asset named by a string marks the owner but is not traced further',
  workspace(`@Component({ templateUrl: './t.html' })\nexport class x {}\n${Y}`, use('x'), { 'libs/lib/src/t.html': '<a/>' }),
  { 'libs/lib/src/t.html': '<b/>' },
  BOTH,
)

known(
  'second binding of a changed JSON import',
  'only the first binding of the import is traced',
  workspace(`import t, { a } from './t.json';\nexport const x = a;\nexport const w = t;\n${Y}`, use('x'), {
    'libs/lib/src/t.json': '{"a":1}',
  }),
  { 'libs/lib/src/t.json': '{"a":2}' },
  BOTH,
)

known(
  'changed file in a directory with a double quote in its name',
  'git escapes the quote and the path is not unescaped',
  workspace(`export * from './a"b/m';\n`, use('x'), { 'libs/lib/src/a"b/m.ts': XY }),
  { 'libs/lib/src/a"b/m.ts': XY2 },
  BOTH,
)
