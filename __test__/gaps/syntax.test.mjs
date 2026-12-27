// New syntax cases, in the style of regressions.test.mjs. Each app file uses something from `ui`,
// whose exports all change. `second` imports from the app file. Cases marked TODO_BOTH are ones the
// Rust binary gets wrong as well, so they are `todo`: they do not fail the run.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'

import { DOMINO_BIN, git_in, tempdir, write } from '../helpers.mjs'

function assertAffected(files, change, expected, timeout = 10_000) {
  const root = tempdir()
  const writeAll = (entries) => {
    for (const [path, content] of Object.entries(entries)) write(join(root, path), content)
  }
  git_in(root, ['init', '-q', '-b', 'main'])
  writeAll(files)
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'a'])
  writeAll(change)
  const result = spawnSync(DOMINO_BIN, ['affected', '--base', 'main', '--json'], {
    cwd: root,
    encoding: 'utf8',
    timeout,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.deepStrictEqual(JSON.parse(result.stdout).sort(), expected)
}

const lib = (n) => `export const Events = { Login: ${n} } as const;
export interface Opts { a: ${n} }
export const helper = () => ${n};
export const Widget = () => ${n};
export const \u00dcber = () => ${n};
export const declare = (...a: any[]) => ${n};
`
const LIB_CHANGE = { 'libs/ui/src/index.ts': lib(2) }
const project = (name, sourceRoot) => JSON.stringify({ name, sourceRoot })
const consumer = (name) =>
  name === 'default'
    ? "import probe from '@r/app';\nexport const z = probe;\n"
    : `import { ${name} } from '@r/app';\nexport type Z = typeof ${name};\nexport const z = ${name};\n`

function symbolWorkspace(source, { ext = 'ts', probe } = {}) {
  return {
    'nx.json': '{}',
    'tsconfig.base.json': JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: { '@r/ui': ['libs/ui/src/index.ts'], '@r/app': [`apps/app/src/main.${ext}`] },
      },
    }),
    'libs/ui/project.json': project('ui', 'libs/ui/src'),
    'libs/ui/src/index.ts': lib(1),
    'apps/app/project.json': project('app', 'apps/app/src'),
    [`apps/app/src/main.${ext}`]: source,
    ...(probe && {
      'apps/b/project.json': project('second', 'apps/b/src'),
      'apps/b/src/m.ts': consumer(probe),
    }),
  }
}

const H = "import { helper } from '@r/ui';\n"
const E = "import { Events } from '@r/ui';\n"
const O = "import { Opts } from '@r/ui';\n"
const W = "import { Widget } from '@r/ui';\n"
const TSX = { ext: 'tsx' }
const PROBE = { probe: 'probe' }
const DEFAULT = { probe: 'default' }
const AFTER = 'export const probe = () => helper();\n'

const repeat = (depth, inner, wrap) => {
  let out = inner
  for (let i = 0; i < depth; i++) out = wrap(out, i)
  return out
}

/** [name, source, options]: `ui`, `app` and, with `probe`, `second` are affected. */
const CASES = [
  // --- new.target.<member>
  [
    'new.target.name in a template literal',
    `${H}export abstract class A {\n  constructor() {\n    if (new.target === A) throw new Error(\`\${new.target.name} is abstract\`);\n  }\n}\n${AFTER}`,
    PROBE,
  ],
  [
    'new.target.name in a template literal, reference in the same body',
    `${H}export class A {\n  constructor() {\n    console.log(\`\${new.target.name}\`);\n    helper();\n  }\n}\n`,
  ],
  [
    'new.target.name as a left operand',
    `${H}export function probe(this: any) {\n  return new.target.name + helper();\n}\n`,
    PROBE,
  ],

  // --- type arguments that end the line, without semicolons
  [
    'instantiation expression before export default',
    `${H}declare const make: any\nexport const ctx = make<string>\nexport default () => helper()\n`,
    DEFAULT,
  ],
  [
    'new without parentheses before export default',
    `${H}const cache = new Set<string>\nexport default function () { return helper() }\n`,
    DEFAULT,
  ],
  [
    'new without parentheses before an import',
    `const cache = new Set<string>\n${H}export const probe = helper()\n`,
    PROBE,
  ],
  [
    'new without parentheses before a renaming export',
    `${H}const p = () => helper()\nconst cache = new Set<string>\nexport { p as probe }\n`,
    PROBE,
  ],
  [
    'new without parentheses before export *',
    "const cache = new Set<string>\nexport * from '@r/ui'\n",
    { probe: 'helper' },
    ['second', 'ui'],
  ],
  [
    'new without parentheses in a class field before a static block',
    `${H}export class A {\n  seen = new Set<string>\n  static { helper() }\n}\n`,
  ],
  [
    'new without parentheses in a class field before a decorator',
    `${H}export class A {\n  seen = new Set<string>\n  @helper() b\n}\n`,
  ],

  // --- class field arrow, no semicolon
  [
    'arrow field without a semicolon before a computed method',
    `${H}declare const k: any\nexport class A {\n  a = () => { }\n  [k]() { return helper() }\n}\n`,
  ],
  [
    'arrow field without a semicolon before a generator',
    `${H}export class A {\n  a = () => { }\n  *g() { yield helper() }\n}\n`,
  ],

  // --- arrow or conditional
  ...['c && (helper)', '!(helper)', 'c ?? (helper)', 'c + (helper)', 'c.d = (helper)', 'c && ({ helper })'].map(
    (branch) => [
      `parenthesised reference inside a true branch: ${branch}`,
      `${H}declare const c: any;\nexport const f = c ? ${branch} : x => x;\n`,
    ],
  ),
  ['parenthesised reference as a true branch', `${H}declare const c: any;\nexport const f = c ? (helper) : x => x;\n`],
  [
    'parenthesised references as nested true branches',
    `${H}declare const c: any;\nexport const f = c ? c ? (c) : (helper) : x => x;\n`,
  ],

  // --- << that opens type arguments
  ['<< in a type alias', `${O}export type probe = Array<<X>(x: X) => Opts>;\n`, PROBE],
  ['<< in a variable annotation', `${O}export let probe: Array<<X>(x: X) => Opts>;\n`, PROBE],
  ['<< in a parameter', `${O}export function probe(a: Array<<X>(x: X) => Opts>): void {}\n`, PROBE],

  // --- decorators, `declare`
  ['decorator with arguments after export default', `${H}declare const dec: any;\nexport default @dec({ a: helper }) class A {}\n`, DEFAULT],
  ['an imported function named declare, called', "import { declare } from '@r/ui';\ndeclare('x');\n"],
  ['an imported function named declare, as a tag', "import { declare } from '@r/ui';\ndeclare`x`;\n"],

  // --- JSX
  [
    'attribute callback whose body has two arrow functions',
    `${H}declare const f: any;\nexport const probe = () => <a b={f(() => { helper(); }, () => f)} />;\n`,
    { ...TSX, ...PROBE },
  ],
  [
    'generic component with a multiline attribute',
    `${W}declare const Table: any;\nexport const probe = () => (\n  <Table<string, number> className="it's\n    flex">\n    <Widget />\n  </Table>\n);\n`,
    { ...TSX, ...PROBE },
  ],
  ['component name that starts with a non-ASCII letter', "import { \u00dcber } from '@r/ui';\nexport const P = () => <\u00dcber />;\n", TSX],
  [
    'attribute name with a digit after the dash, multiline value',
    `${H}export const probe = <a data-2xl="it's\n  flex" title={helper()} />;\n`,
    { ...TSX, ...PROBE },
  ],
  [
    'attribute name with a digit after the dash, trailing backslash',
    `${H}export const probe = <a data-1="C:\\" title={helper()} />;\n`,
    { ...TSX, ...PROBE },
  ],

  // --- computed keys in types
  ...[
    ['optional property', 'interface M { [Events.Login]?: string }'],
    ['readonly property', 'interface M { readonly [Events.Login]: string }'],
    ['method', 'interface M { [Events.Login](): void }'],
    ['getter', 'interface M { get [Events.Login](): string }'],
    ['setter', 'interface M { set [Events.Login](v: string) }'],
    ['type literal in a union', "type M = 'a' | { [Events.Login]?: string }"],
  ].map(([name, declaration]) => [`computed key: ${name}`, `${E}export ${declaration}\n`]),

  // --- abstract new
  ['abstract new in a union', `${O}export type probe = string | (abstract new (o: Opts) => object);\n`, PROBE],
  [
    'abstract new in a conditional type',
    `${O}export type probe<T> = T extends abstract new (...a: infer P) => any ? P : Opts;\n`,
    PROBE,
  ],

  // --- trivia
  [
    'block comment that ends right before the newline before an arrow',
    `${H}export const probe = (\n  x: any /* a */,\n) /* b */ => {\n  return helper();\n};\n`,
    PROBE,
  ],
  ['line comment ended by U+2028', `${H}const a = 1; // it's\u2028${AFTER}`, PROBE],
  ['unicode escape in an identifier inside a template', `${H}const abc = 1;\nconst s = \`\${a\\u0062c} it\`;\n${AFTER}`, PROBE],
  ['unicode escape in an import specifier', "import { \\u0068elper as h } from '@r/ui';\nexport const probe = h();\n", PROBE],
  ['line continuation in a module specifier', "import { helper } from '@r/u\\\ni';\nexport const probe = helper();\n", PROBE],

  // --- nesting deeper than the parser's limit
  ['30 nested callbacks', `${H}declare const f: any;\nf(${repeat(30, 'helper()', (s) => `() => { f(${s}); }`)});\n`],
  ['60 nested if statements', `${H}declare const f: any;\n${repeat(60, 'helper();', (s) => `if (f) { ${s} }`)}\n`],
  [
    '20 nested JSX map calls',
    `${W}declare const f: any;\nexport const probe = () => ${repeat(20, '<Widget />', (s) => `<a>{f.map((x: any) => (${s}))}</a>`)};\n`,
    { ...TSX, ...PROBE },
  ],
]

for (const [name, source, options = {}, expected] of CASES) {
  test(name, () =>
    assertAffected(symbolWorkspace(source, options), LIB_CHANGE, expected ?? (options.probe ? ['app', 'second', 'ui'] : ['app', 'ui'])))
}

// ---------------------------------------------------------------------------
// The changed line is inside the app's own file: `app` and its consumer are affected
// ---------------------------------------------------------------------------

const changed = (source, probe = 'probe') => [
  symbolWorkspace(source.replace('OLD', '1'), { probe }),
  { 'apps/app/src/main.ts': source.replace('OLD', '2') },
  ['app', 'second'],
]
const OWN = [
  ['line after new without parentheses', 'export const other = new Set<Date>\nexport const probe = OLD\n'],
  ['default export after new without parentheses', 'const s = new Set<Date>\nexport default {\n  a: OLD\n}\n', 'default'],
  ['decorator arguments after export default', 'declare const dec: any;\nexport default @dec({\n  a: OLD,\n})\nclass A {}\n', 'default'],
  ['field after a generator that follows an arrow field', 'class P {\n  a = () => {}\n  *g() {\n    return 1\n  }\n  z = OLD\n}\nexport { P as probe }\n'],
  ['using declaration', 'declare const f: any;\nusing p = f(OLD);\nexport const probe = () => p;\n'],
]
for (const [name, ...args] of OWN) test(`changed line: ${name}`, () => assertAffected(...changed(...args)))

// ---------------------------------------------------------------------------
// Wrong in the Rust binary too
// ---------------------------------------------------------------------------

const TODO_BOTH = { todo: 'the Rust binary misses this too' }
const BOTH_WRONG = [
  ['destructured export', `${H}export const { probe } = helper() as any;\n`],
  ['renaming destructured export', `${H}export const { a: probe } = helper() as any;\n`],
  ['array destructured export', `${H}export const [probe] = helper() as any;\n`],
  ['local destructuring used by an export', `${H}const { p } = helper() as any;\nexport const probe = () => p;\n`],
  ['second declarator', `${H}export const a = 1, probe = helper();\n`],
  ['assignment after the declaration', `${H}export let probe: any;\nprobe = helper();\n`],
  ['exported namespace', `${H}export namespace probe {\n  export const a = helper();\n}\n`],
  ['import alias of a namespace member', `import * as n from '@r/ui';\nexport import probe = n.helper;\n`],
  ['namespace import used whole', `import * as n from '@r/ui';\nexport const probe = Object.keys(n);\n`],
  ['namespace import with a computed member', `import * as n from '@r/ui';\nexport const probe = n['helper'];\n`],
  ['namespace import in a type assertion', `import * as n from '@r/ui';\nexport const probe = (n as any).helper;\n`],
  ['namespace import re-exported', `import * as n from '@r/ui';\nexport { n as probe };\n`],
  ['import type', `export type probe = import('@r/ui').Opts;\n`],
  ['typeof import type', `export type probe = typeof import('@r/ui');\n`],
]
for (const [name, source] of BOTH_WRONG) {
  test(`both: ${name}`, TODO_BOTH, () => assertAffected(symbolWorkspace(source, PROBE), LIB_CHANGE, ['app', 'second', 'ui']))
}
const BOTH_WRONG_OWN = [
  ['destructured export', 'declare const f: any;\nexport const { probe } = f({\n  a: OLD,\n});\n'],
  ['two exports on one line', 'export const a = 1; export const probe = OLD;\n'],
  ['type alias, first line after =', 'type P =\n  | OLD\n  | 5;\nexport type { P as probe };\n'],
  ['one-line type alias exported later', 'type P = OLD;\nexport interface probe { a: P }\n'],
  ['signature line of a function exported later', 'function p(a = OLD) {\n  return a;\n}\nexport { p as probe };\n'],
  ['heritage line of a class exported later', 'declare const f: any;\nclass P extends f(OLD) {\n  a = 1;\n}\nexport { P as probe };\n'],
  ['namespace member', 'export namespace probe {\n  export const a = OLD;\n}\n'],
]
for (const [name, source] of BOTH_WRONG_OWN) {
  test(`both, changed line: ${name}`, TODO_BOTH, () => assertAffected(...changed(source)))
}
