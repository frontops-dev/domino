// A file belongs to the deepest project whose root contains it, as in Nx.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assert_affected, commit_files, apply_files, find_affected_with_report, project_json } from './helpers.mjs'

const X1 = 'export const x = 1;\n'
const X2 = 'export const x = 2;\n'

/** `inner` has its root inside the root of `outer`, but outside the sourceRoot of `outer`. */
const NESTED = {
  'nx.json': '{}',
  'tsconfig.base.json': JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@r/inner': ['libs/outer/inner/src/index.ts'], '@r/lib': ['libs/lib/src/index.ts'] } },
  }),
  'libs/outer/project.json': project_json('outer'),
  'libs/outer/src/index.ts': 'export const o = 1;\n',
  'libs/outer/inner/project.json': project_json('inner', 'libs/outer/inner/src'),
  'libs/outer/inner/src/index.ts': X1,
  'libs/lib/project.json': project_json('lib'),
  'libs/lib/src/index.ts': X1,
}
const INNER = 'libs/outer/inner/src/index.ts'

// [name, extra files, change, expected]
const CASES = [
  // The bug
  ['source file of the inner project', {}, { [INNER]: X2 }, ['inner']],
  ['config file of the inner project', {}, { 'libs/outer/inner/jest.config.js': 'module.exports = {};\n' }, ['inner']],
  ['asset of the inner project', { 'libs/outer/inner/src/a.css': 'a{}\n' }, { 'libs/outer/inner/src/a.css': 'b{}\n' }, ['inner']],
  ['deleted file of the inner project', { 'libs/outer/inner/src/gone.ts': X1 }, { 'libs/outer/inner/src/gone.ts': null }, ['inner']],
  [
    'the inner project uses a changed library',
    { 'libs/outer/inner/src/use.ts': "import { x } from '@r/lib';\nexport const y = x;\n" },
    { 'libs/lib/src/index.ts': X2 },
    ['inner', 'lib'],
  ],
  [
    'a file its own project excludes does not fall through to the outer project',
    {
      'libs/outer/inner/project.json': project_json('inner', 'libs/outer/inner/src', { projectType: 'library' }),
      'libs/outer/inner/tsconfig.lib.json': '{ "exclude": ["**/*.spec.ts"] }',
      'libs/outer/inner/src/use.spec.ts': "import { x } from '@r/lib';\nexport const y = x;\n",
    },
    { 'libs/lib/src/index.ts': X2 },
    ['lib'],
  ],
  [
    'outer project whose sourceRoot is its root',
    { 'libs/outer/project.json': project_json('outer', 'libs/outer') },
    { [INNER]: X2 },
    ['inner'],
  ],
  [
    'inner project whose sourceRoot is its root',
    { 'libs/outer/inner/project.json': project_json('inner', 'libs/outer/inner') },
    { [INNER]: X2 },
    ['inner'],
  ],
  [
    'inner project below the sourceRoot of the outer one',
    { 'libs/outer/src/deep/project.json': project_json('deep', 'libs/outer/src/deep/src'), 'libs/outer/src/deep/src/index.ts': X1 },
    { 'libs/outer/src/deep/src/index.ts': X2 },
    ['deep'],
  ],
  [
    'three levels: only the deepest',
    { 'libs/outer/inner/leaf/project.json': project_json('leaf', 'libs/outer/inner/leaf/src'), 'libs/outer/inner/leaf/src/index.ts': X1 },
    { 'libs/outer/inner/leaf/src/index.ts': X2 },
    ['leaf'],
  ],
  [
    'workspace-root project without a sourceRoot',
    { 'project.json': JSON.stringify({ name: 'workspace' }) },
    { 'libs/lib/src/index.ts': X2 },
    ['lib'],
  ],

  // Must keep working: the outer project is still found when it really depends on the inner one
  ['source file of the outer project', {}, { 'libs/outer/src/index.ts': 'export const o = 2;\n' }, ['outer']],
  ['config file of the outer project', {}, { 'libs/outer/jest.config.js': 'module.exports = {};\n' }, ['outer']],
  [
    'outer imports inner through an alias',
    { 'libs/outer/src/use.ts': "import { x } from '@r/inner';\nexport const y = x;\n" },
    { [INNER]: X2 },
    ['inner', 'outer'],
  ],
  [
    'outer imports inner through a relative path',
    { 'libs/outer/src/use.ts': "import { x } from '../inner/src/index';\nexport const y = x;\n" },
    { [INNER]: X2 },
    ['inner', 'outer'],
  ],
  [
    'outer loads inner with a dynamic import',
    { 'libs/outer/src/use.ts': "export const load = () => import('@r/inner').then((m) => m.x);\n" },
    { [INNER]: X2 },
    ['inner', 'outer'],
  ],
  [
    'outer declares inner as an implicit dependency',
    { 'libs/outer/project.json': project_json('outer', undefined, { implicitDependencies: ['inner'] }) },
    { [INNER]: X2 },
    ['inner', 'outer'],
  ],
  [
    'inner imports outer',
    { 'libs/outer/inner/src/use.ts': "import { o } from '../../src/index';\nexport const y = o;\n" },
    { 'libs/outer/src/index.ts': 'export const o = 2;\n' },
    ['inner', 'outer'],
  ],
  [
    'a sibling whose name starts the same is not nested',
    { 'libs/outer-extra/project.json': project_json('outer-extra'), 'libs/outer-extra/src/index.ts': X1 },
    { 'libs/outer-extra/src/index.ts': X2 },
    ['outer-extra'],
  ],
  [
    'projects that share a sourceRoot all own its files',
    { 'tools/twin/project.json': project_json('twin', 'libs/lib/src') },
    { 'libs/lib/src/index.ts': X2 },
    ['lib', 'twin'],
  ],
  [
    'a sourceRoot deeper than the deepest root does not take the file from that root',
    { 'tools/gen/project.json': project_json('gen', 'libs/lib/src/gen'), 'libs/lib/src/gen/g.ts': X1 },
    { 'libs/lib/src/gen/g.ts': X2 },
    ['gen', 'lib'],
  ],
  [
    'a file moved from inner to outer affects both',
    { 'libs/outer/inner/src/moved.ts': X1 },
    { 'libs/outer/inner/src/moved.ts': null, 'libs/outer/src/moved.ts': X1 },
    ['inner', 'outer'],
  ],
  [
    'workspace-root project still owns top-level files',
    { 'project.json': JSON.stringify({ name: 'workspace' }) },
    { 'main.ts': X1 },
    ['workspace'],
  ],
]
for (const [name, extra, change, expected] of CASES) {
  test(name, () => assert_affected({ ...NESTED, ...extra }, change, expected, { stage: true }))
}

// A negated `{projectRoot}` input is relative to the project the file belongs to, not to one around it.
const negated = (pattern) => JSON.stringify({ namedInputs: { default: ['{projectRoot}/**/*', pattern] } })
const WORKSPACE = { 'project.json': JSON.stringify({ name: 'workspace' }) }
for (const [name, extra, change, expected] of [
  ['of the outer project keeps the inner project', { 'nx.json': negated('!{projectRoot}/inner/**') }, { [INNER]: X2 }, ['inner']],
  [
    'of a workspace-root project keeps the projects in it',
    { ...WORKSPACE, 'nx.json': negated('!{projectRoot}/libs/**') },
    { 'libs/lib/src/index.ts': X2 },
    ['lib'],
  ],
  ['of the inner project drops its file', { 'nx.json': negated('!{projectRoot}/src/**') }, { [INNER]: X2 }, []],
  [
    'of the outer project drops its own file',
    { 'nx.json': negated('!{projectRoot}/e2e/**') },
    { 'libs/outer/e2e/a.ts': X1 },
    [],
  ],
  [
    'of a workspace-root project drops a top-level file',
    { ...WORKSPACE, 'nx.json': negated('!{projectRoot}/*.ts') },
    { 'main.ts': X1 },
    [],
  ],
]) {
  test(`negated input ${name}`, () => assert_affected({ ...NESTED, ...extra }, change, expected, { stage: true }))
}

// domino does not trace side-effect imports yet (#103). The nested case used to pass only because
// every change in `inner` also selected `outer`.
for (const [name, specifier, changed, expected] of [
  ['side-effect import of a nested project', '@r/inner', INNER, ['inner', 'outer']],
  ['side-effect import of a project elsewhere', '@r/lib', 'libs/lib/src/index.ts', ['lib', 'outer']],
]) {
  test(name, { todo: '#103' }, () =>
    assert_affected(
      { ...NESTED, 'libs/outer/src/use.ts': `import '${specifier}';\n` },
      { [changed]: 'globalThis.a = 2;\n' },
      expected,
    ),
  )
}

test('nested npm workspaces without Nx', () =>
  assert_affected(
    {
      'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*', 'packages/*/plugins/*'] }),
      'packages/a/package.json': JSON.stringify({ name: 'a' }),
      'packages/a/index.ts': X1,
      'packages/a/plugins/p/package.json': JSON.stringify({ name: 'p' }),
      'packages/a/plugins/p/index.ts': X1,
    },
    { 'packages/a/plugins/p/index.ts': X2 },
    ['p'],
  ))

test('the report names only the inner project as the source', () => {
  const root = commit_files({ ...NESTED, 'libs/outer/src/use.ts': "import { x } from '@r/inner';\nexport const y = x;\n" })
  apply_files(root, { [INNER]: X2 })
  const projects = ['inner', 'lib', 'outer'].map((name) => ({ name }))
  const { report } = find_affected_with_report({ cwd: root, base: 'main', projects })
  const outer = report.projects.find((p) => p.name === 'outer')
  assert.ok(outer, 'outer imports inner, so it is affected')
  assert.deepStrictEqual(
    outer.causes.map((c) => [c.type, c.source_project]),
    [['imported_symbol', 'inner']],
  )
})
