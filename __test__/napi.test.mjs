import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'

import dominoDefault, { discoverProjects, findAffected } from '../index.js'

const require = createRequire(import.meta.url)

test('sync functions exported in both ESM and CommonJS', () => {
  assert.equal(typeof findAffected, 'function')
  assert.equal(typeof discoverProjects, 'function')
  assert.equal(typeof dominoDefault.findAffected, 'function')
  assert.equal(typeof dominoDefault.discoverProjects, 'function')
  const cjs = require('../index.js')
  assert.equal(typeof cjs.findAffected, 'function')
  assert.equal(typeof cjs.discoverProjects, 'function')
})

test('discoverProjects exposes project links declared in target config', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'domino-config-deps-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(join(root, 'nx.json'), '{}')
  mkdirSync(join(root, 'libs/api'), { recursive: true })
  writeFileSync(join(root, 'libs/api/project.json'), JSON.stringify({ name: 'api' }))
  mkdirSync(join(root, 'apps/web'), { recursive: true })
  writeFileSync(
    join(root, 'apps/web/project.json'),
    JSON.stringify({
      name: 'web',
      targets: { deploy: { dependsOn: [{ projects: ['api'], target: 'build' }] } },
    }),
  )

  const web = discoverProjects(root).find((p) => p.name === 'web')
  assert.ok(web)
  assert.deepEqual(web.configDependencies, ['api'])
  assert.equal(web.root, 'apps/web')
  assert.equal(web.sourceRoot, 'apps/web')
  assert.deepEqual(web.targets, ['deploy'])
})

const hasGit = spawnSync('git', ['--version']).status === 0

test('findAffected applies the root tsconfig strategy', { skip: !hasGit }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'domino-root-tsconfig-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })

  writeFileSync(join(root, 'nx.json'), '{}')
  for (const name of ['lib-a', 'lib-b']) {
    mkdirSync(join(root, 'libs', name, 'src'), { recursive: true })
    writeFileSync(join(root, 'libs', name, 'project.json'), JSON.stringify({ name, sourceRoot: `libs/${name}/src` }))
    writeFileSync(join(root, 'libs', name, 'src/index.ts'), 'export const value = 1\n')
  }
  writeFileSync(join(root, 'libs/lib-b/src/index.ts'), "import { value } from '@acme/a'\nexport const b = value\n")
  writeFileSync(join(root, 'tsconfig.base.json'), '{ "compilerOptions": { "paths": {} } }')
  git('init', '-q', '-b', 'main')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init')
  git('add', '.')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'base')
  git('checkout', '-q', '-b', 'feature')
  writeFileSync(
    join(root, 'tsconfig.base.json'),
    '{ "compilerOptions": { "paths": { "@acme/a": ["libs/lib-a/src/index.ts"] } } }',
  )
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-am', 'alias')

  const options = { cwd: root, base: 'main', projects: discoverProjects(root), lockfileStrategy: 'none' }

  assert.deepEqual(findAffected(options).affectedProjects, ['lib-b'])
  assert.deepEqual(findAffected({ ...options, rootTsconfigStrategy: 'all' }).affectedProjects.sort(), [
    'lib-a',
    'lib-b',
  ])
  assert.deepEqual(findAffected({ ...options, rootTsconfigStrategy: 'none' }).affectedProjects, [])
  assert.throws(() => findAffected({ ...options, rootTsconfigStrategy: 'some' }), {
    message: /Invalid root tsconfig strategy/,
  })
})

test('findAffected traces imports when cwd is relative and root is omitted on NapiProject', { skip: !hasGit }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'domino-relative-cwd-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })

  writeFileSync(join(root, 'nx.json'), '{}')
  writeFileSync(
    join(root, 'tsconfig.base.json'),
    '{ "compilerOptions": { "paths": { "@acme/lib": ["libs/lib/src/index.ts"] } } }',
  )
  mkdirSync(join(root, 'libs/lib/src'), { recursive: true })
  writeFileSync(join(root, 'libs/lib/project.json'), JSON.stringify({ name: 'lib', sourceRoot: 'libs/lib/src' }))
  writeFileSync(join(root, 'libs/lib/src/index.ts'), 'export const widget = () => 1\n')
  mkdirSync(join(root, 'apps/app/src'), { recursive: true })
  writeFileSync(join(root, 'apps/app/project.json'), JSON.stringify({ name: 'app', sourceRoot: 'apps/app/src' }))
  writeFileSync(
    join(root, 'apps/app/src/main.ts'),
    "import { widget } from '@acme/lib'\nexport const run = () => widget()\n",
  )
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'base')
  git('checkout', '-q', '-b', 'feature')
  writeFileSync(join(root, 'libs/lib/src/index.ts'), 'export const widget = () => 2\n')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-am', 'change widget')

  const cwd = relative(process.cwd(), root)
  const projects = discoverProjects(cwd)
  assert.deepEqual(projects.map((p) => p.name).sort(), ['app', 'lib'])
  assert.deepEqual(findAffected({ cwd, base: 'main', projects, lockfileStrategy: 'none' }).affectedProjects.sort(), [
    'app',
    'lib',
  ])

  // Hand-built NapiProject omitting optional `root` and `configDependencies` must also work
  const handBuilt = [
    { name: 'lib', sourceRoot: 'libs/lib/src', implicitDependencies: [], targets: [] },
    { name: 'app', sourceRoot: 'apps/app/src', implicitDependencies: [], targets: [] },
  ]
  assert.deepEqual(
    findAffected({ cwd, base: 'main', projects: handBuilt, lockfileStrategy: 'none' }).affectedProjects.sort(),
    ['app', 'lib'],
  )
})

test('argument validation and error handling throw clean JS errors', () => {
  assert.throws(() => discoverProjects(), TypeError)
  assert.throws(() => discoverProjects(123), TypeError)
  assert.throws(() => discoverProjects('/nonexistent/domino/workspace/path'), /cannot resolve workspace root/)
  assert.throws(() => findAffected(), TypeError)
  assert.throws(() => findAffected('not-an-object'), TypeError)
  assert.throws(() => findAffected({ cwd: '.', base: 'main', projects: [], lockfileStrategy: 'bogus' }), {
    message: /Invalid lockfile strategy/,
  })
})

// JSON would drop a function or a symbol and turn NaN into null, so without a check each of
// these would count as omitted: a mistyped `head`, for one, would compare the working tree.
test('findAffected rejects mistyped fields instead of treating them as omitted', () => {
  const project = { name: 'a', sourceRoot: 'a', implicitDependencies: [], targets: [] }
  // A cwd that does not exist: a value that got past the check fails with another error.
  const options = { cwd: '/nonexistent/domino/workspace/path', base: 'main', projects: [project] }
  const withProject = (fields) => ({ ...options, projects: [{ ...project, ...fields }] })
  const never = { function: () => 'HEAD', symbol: Symbol('HEAD'), bigint: 1n, NaN: NaN, Infinity: Infinity }
  const rejects = (input, message, label) =>
    assert.throws(() => findAffected(input), { name: 'TypeError', message }, label)

  for (const [kind, value] of Object.entries({ ...never, toJSON: { toJSON: () => undefined } })) {
    for (const field of ['cwd', 'base', 'head', 'lockfileStrategy', 'rootTsconfigStrategy']) {
      rejects({ ...options, [field]: value }, `Expected string for field '${field}'`, `${field}: ${kind}`)
    }
    rejects({ ...options, enableProfiling: value }, "Expected boolean for option 'enableProfiling'", kind)
    rejects({ ...options, projects: value }, "Option 'projects' must be an array", kind)
    for (const field of ['name', 'root', 'sourceRoot', 'tsConfig']) {
      rejects(withProject({ [field]: value }), `Expected string for field '${field}'`, `${field}: ${kind}`)
    }
    for (const field of ['implicitDependencies', 'configDependencies', 'targets']) {
      rejects(withProject({ [field]: value }), `Expected array for field '${field}'`, `${field}: ${kind}`)
      rejects(withProject({ [field]: ['b', value] }), `Expected string element in '${field}'`, `${field}[]: ${kind}`)
    }
  }
  for (const [kind, value] of Object.entries({ ...never, null: null, undefined })) {
    rejects({ ...options, projects: [value] }, "Expected object element in 'projects'", `projects[]: ${kind}`)
  }
})

test('findAffected accepts null and undefined for optional fields', { skip: !hasGit }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'domino-optional-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })
  const identity = ['-c', 'user.email=t@example.com', '-c', 'user.name=t']

  mkdirSync(join(root, 'a'))
  writeFileSync(join(root, 'nx.json'), '{}')
  writeFileSync(join(root, 'a/index.ts'), 'export const a = 1\n')
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git(...identity, 'commit', '-q', '-m', 'base')
  writeFileSync(join(root, 'a/index.ts'), 'export const a = 2\n')

  for (const none of [null, undefined]) {
    const project = { name: 'a', sourceRoot: 'a', implicitDependencies: [], targets: [] }
    const options = {
      cwd: root,
      base: 'main',
      head: none,
      projects: [{ ...project, root: none, tsConfig: none, configDependencies: none }],
      enableProfiling: none,
      lockfileStrategy: none,
      rootTsconfigStrategy: none,
    }
    assert.deepEqual(findAffected(options).affectedProjects, ['a'])
  }
})
