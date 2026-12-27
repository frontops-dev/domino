// Command line behaviour. Ported from the former tests/cli_test.rs.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { DOMINO_BIN, TestBranch, discover_projects, find_affected, read, runCli, tempdir, write } from './helpers.mjs'

const lines = (...body) => `${body.join('\n')}\n`

/** proj1/index.ts with both of the fixture's exports, `proj1` returning `value`. */
const proj1Changed = (value) => `export function proj1() {
  return '${value}';
}

export function unusedFn() {
  return 'unusedFn';
}
`

/** proj1/index.ts with `unusedFn` removed. */
const proj1Only = (value) => lines('export function proj1() {', `  return '${value}';`, '}')

/** A branch with `content` committed to proj1/index.ts. */
function proj1Branch(name, content) {
  const branch = new TestBranch(name)
  branch.make_change('proj1/index.ts', content)
  return branch
}

function succeeded(output) {
  assert.equal(output.status, 0, `Command should succeed. Stderr: ${output.stderr}`)
  return output
}

function parseJson(stdout) {
  try {
    return JSON.parse(stdout)
  } catch (error) {
    assert.fail(`Output should be valid JSON (${error.message}): ${stdout}`)
  }
}

// ---------------------------------------------------------------------------
// JSON output
// ---------------------------------------------------------------------------

test('test_json_output_with_affected_projects', () => {
  const branch = proj1Branch('test-json-affected', proj1Changed('proj1-modified'))
  const output = succeeded(branch.run_domino(['affected', '--base', 'main', '--json']))
  const projects = parseJson(output.stdout)
  assert.ok(Array.isArray(projects), 'JSON output should be an array')
  assert.ok(projects.includes('proj1'), 'Should contain proj1')
  assert.ok(projects.includes('proj3'), 'Should contain proj3 (implicit dep)')
})

// `--cwd .` must trace imports exactly like the default (absolute) cwd. A relative cwd used to
// leave the import index empty, so import-only dependents silently dropped out.
test('test_relative_cwd_matches_default_cwd', () => {
  const branch = proj1Branch('test-relative-cwd', proj1Changed('proj1-modified'))
  const parse = (output) => parseJson(succeeded(output).stdout).sort()

  const default_cwd = parse(branch.run_domino(['affected', '--base', 'main', '--json']))
  const relative_cwd = parse(branch.run_domino(['affected', '--base', 'main', '--json', '--cwd', '.']))

  assert.ok(
    relative_cwd.includes('proj2'),
    `proj2 imports proj1 and must be affected with --cwd . Got: ${relative_cwd}`,
  )
  assert.deepStrictEqual(relative_cwd, default_cwd)
})

test('test_root_tsconfig_strategy_flag', () => {
  const branch = new TestBranch('test-root-tsconfig-strategy')
  const tsconfig = read(join(branch.root, 'tsconfig.base.json'))
  const changed = tsconfig.replace('"baseUrl": ".",', '"baseUrl": ".", "strict": true,')
  assert.notEqual(changed, tsconfig)
  branch.make_change('tsconfig.base.json', changed)

  const affected = (extra) =>
    parseJson(succeeded(branch.run_domino(['affected', '--base', 'main', '--json', ...extra])).stdout)

  // A compiler-option change is not narrowed: the default (aliases) and `all` both affect every
  // project; `none` affects nothing.
  for (const extra of [[], ['--root-tsconfig-strategy', 'all']]) {
    const all = affected(extra)
    assert.ok(
      all.includes('proj1') && all.includes('proj2'),
      `${extra}: a compiler-option change should affect every project, got: ${all}`,
    )
  }
  assert.deepStrictEqual(affected(['--root-tsconfig-strategy', 'none']), [])

  const invalid = branch.run_domino(['affected', '--root-tsconfig-strategy', 'some'])
  assert.notEqual(invalid.status, 0, 'an unknown strategy should be rejected')
})

test('test_json_output_with_no_changes', () => {
  const branch = new TestBranch('test-json-no-changes')
  const output = succeeded(branch.run_domino(['affected', '--base', 'main', '--json']))
  assert.deepStrictEqual(parseJson(output.stdout), [], 'Should be empty array')
})

test('test_json_output_no_extra_logs', () => {
  const branch = proj1Branch('test-json-clean', proj1Only('proj1-clean-test'))
  const { stdout, stderr } = branch.run_domino(['affected', '--base', 'main', '--json'])

  assert.ok(stdout.trim().startsWith('['), `Stdout should start with JSON array, got: ${stdout}`)
  parseJson(stdout.trim())
  assert.ok(
    !stderr.includes('WARN') && !stderr.includes('Source root does not exist'),
    `Stderr should not contain warnings in JSON mode. Stderr: ${stderr}`,
  )
})

// ---------------------------------------------------------------------------
// CI mode
// ---------------------------------------------------------------------------

test('test_ci_mode_suppresses_logs', () => {
  const branch = proj1Branch('test-ci-logs', proj1Only('proj1-ci-test'))
  const { stderr } = succeeded(branch.run_domino(['affected', '--base', 'main', '--ci']))
  assert.doesNotMatch(stderr, /INFO|WARN|DEBUG/, 'CI mode should suppress INFO/WARN/DEBUG logs')
})

test('test_ci_mode_with_json', () => {
  const branch = new TestBranch('test-ci-json')
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2-ci-json';
}
`,
  )
  const { stdout, stderr } = succeeded(branch.run_domino(['affected', '--base', 'main', '--ci', '--json']))
  parseJson(stdout.trim())
  assert.doesNotMatch(stderr, /INFO|WARN/, 'CI+JSON mode should have clean output')
})

// ---------------------------------------------------------------------------
// Profile mode
// ---------------------------------------------------------------------------
// The Rust message starts with an emoji; only the wording is required here.

test('test_profile_flag_enables_profiling', () => {
  const branch = proj1Branch('test-profile-flag', proj1Only('proj1-profile-test'))
  const { stderr } = succeeded(branch.run_domino(['affected', '--base', 'main', '--profile']))

  assert.ok(stderr.includes('Performance profiling enabled'), `Stderr: ${stderr}`)
  assert.ok(
    stderr.includes('PERFORMANCE PROFILING REPORT') || stderr.includes('Module Resolution'),
    `Should show profiling report. Stderr: ${stderr}`,
  )
})

test('test_profile_env_var_enables_profiling', () => {
  const branch = proj1Branch('test-profile-env', proj1Only('proj1-env-profile'))
  const { stderr } = succeeded(
    branch.run_domino_with_env(['affected', '--base', 'main'], {
      DOMINO_PROFILE: '1',
    }),
  )
  assert.ok(stderr.includes('Performance profiling enabled'), `Stderr: ${stderr}`)
})

test('test_profile_report_structure', () => {
  const branch = proj1Branch('test-profile-structure', proj1Only('proj1-structure-test'))
  const { stderr } = branch.run_domino(['affected', '--base', 'main', '--profile'])

  assert.match(stderr, /Module Resolution|Resolution:/, 'Profile report should contain resolution statistics')
  assert.match(stderr, /Reference Finding|Reference/, 'Profile report should contain reference finding statistics')
  assert.match(stderr, /TIME BREAKDOWN|Time spent/, 'Profile report should contain time breakdown')
})

// ---------------------------------------------------------------------------
// Standard output
// ---------------------------------------------------------------------------

test('test_standard_output_format', () => {
  const branch = proj1Branch('test-std-output', proj1Only('proj1-output-test'))
  const { stdout } = succeeded(branch.run_domino(['affected', '--base', 'main']))

  assert.ok(stdout.includes('Affected projects:'), `Stdout: ${stdout}`)
  assert.ok(stdout.includes('•'), `Should show bullet points. Stdout: ${stdout}`)
  assert.ok(stdout.includes('Total:') && stdout.includes('affected project'), `Stdout: ${stdout}`)
})

test('test_standard_output_no_changes', () => {
  const branch = new TestBranch('test-std-no-changes')
  const { stdout } = succeeded(branch.run_domino(['affected', '--base', 'main']))
  assert.ok(stdout.includes('No affected projects'), `Stdout: ${stdout}`)
})

// ---------------------------------------------------------------------------
// --all
// ---------------------------------------------------------------------------

test('test_all_flag_lists_all_projects', () => {
  const branch = new TestBranch('test-all-flag')
  const { stdout } = succeeded(branch.run_domino(['affected', '--base', 'main', '--all']))

  assert.ok(stdout.includes('All projects:'), `Stdout: ${stdout}`)
  assert.ok(stdout.includes('proj1'), 'Should list proj1')
  assert.ok(stdout.includes('proj2'), 'Should list proj2')
  assert.ok(stdout.includes('proj3'), 'Should list proj3')
  assert.ok(stdout.includes('Total:') && stdout.includes('3 projects'), `Stdout: ${stdout}`)
})

test('test_all_flag_with_json', () => {
  const branch = new TestBranch('test-all-json')
  const output = succeeded(branch.run_domino(['affected', '--base', 'main', '--all', '--json']))
  const projects = parseJson(output.stdout)

  assert.equal(projects.length, 3, 'Should list all 3 projects')
  assert.ok(projects.includes('proj1'))
  assert.ok(projects.includes('proj2'))
  assert.ok(projects.includes('proj3'))
})

// ---------------------------------------------------------------------------
// Debug mode, errors and combined flags
// ---------------------------------------------------------------------------

test('test_debug_flag_shows_debug_logs', () => {
  const branch = proj1Branch('test-debug-flag', proj1Only('proj1-debug'))
  // Run without RUST_LOG=off to allow debug logs through
  const { stdout, stderr } = succeeded(branch.run_domino_with_env(['affected', '--base', 'main', '--debug'], {}))
  assert.ok(stdout.length > 0 || stderr.length > 0, 'Debug mode should produce some output')
})

test('test_invalid_base_branch', () => {
  const branch = new TestBranch('test-invalid-base')
  const output = branch.run_domino(['affected', '--base', 'nonexistent-branch-xyz'])
  assert.notEqual(output.status, 0, 'Should fail with invalid base branch')
  assert.notEqual(output.stderr, '', 'Should show error message')
})

// --ts-config was a dead option and has been removed: it must be rejected as unknown.
test('test_ts_config_flag_removed', () => {
  const branch = new TestBranch('test-ts-config-removed')
  const output = branch.run_domino(['affected', '--base', 'main', '--ts-config', 'foo.json'])
  assert.notEqual(output.status, 0, '--ts-config should be rejected as an unknown argument')
  assert.match(output.stderr, /unexpected argument|unrecognized/)
})

test('test_debug_and_profile_combined', () => {
  const branch = proj1Branch('test-debug-profile', proj1Only('proj1-combined'))
  const { stderr } = succeeded(branch.run_domino(['affected', '--base', 'main', '--debug', '--profile']))
  assert.ok(stderr.includes('Performance profiling enabled'), 'Should enable profiling')
  assert.notEqual(stderr, '', 'Should show debug output')
})

// ---------------------------------------------------------------------------
// Command line parsing
// ---------------------------------------------------------------------------

test('usage errors exit with 2 and keep stdout empty', () => {
  const branch = new TestBranch('test-usage-errors')
  for (const args of [
    ['--base', '--json'],
    ['--base', 'main', '--json', '--json'],
    ['--base', 'main', '--debug', '-d'],
    ['--base', 'main', '-b', 'main'],
    ['--base', 'main', '--lockfile-strategy', 'none', '--lockfile-strategy=full'],
    ['--base', 'main', '--cwd', ''],
    ['--base', 'main', '--report='],
    ['--base', 'main', '--json=true'],
    ['--base', 'main', 'extra'],
  ]) {
    const { status, stdout, stderr } = branch.run_domino(['affected', ...args])
    assert.equal(status, 2, `${args}: ${stdout}${stderr}`)
    assert.equal(stdout, '', `${args}`)
    assert.match(stderr, /^error: /, `${args}`)
  }
})

test('base can be given as --base=, -b, -b= and -b with the value attached', () => {
  const branch = proj1Branch('test-base-spellings', proj1Changed('proj1-spelling'))
  for (const base of [['--base=main'], ['-b', 'main'], ['-b=main'], ['-bmain']]) {
    const { stdout } = succeeded(branch.run_domino(['affected', '--json', ...base]))
    assert.ok(parseJson(stdout).includes('proj1'), `${base}: ${stdout}`)
  }
})

// Rust 2.2.2 passed them on: git wrote the file and domino printed [] with exit code 0.
test('refs that look like git options are rejected and never reach git', () => {
  const { root } = proj1Branch('test-option-injection', proj1Changed('proj1-injection'))
  const out = join(root, 'injected')
  for (const args of [[`--base=--output=${out}`], ['--base=main', `--head=--output=${out}`]]) {
    const { status, stdout } = runCli(root, ['affected', '--json', ...args])
    assert.notEqual(status, 0, `${args}: ${stdout}`)
  }
  assert.throws(() =>
    find_affected({
      cwd: root,
      base: `--output=${out}`,
      projects: discover_projects(root),
    }),
  )
  assert.ok(!existsSync(out) && !existsSync(`${out}..HEAD`))
})

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

// Rust 2.2.2 logged to stdout.
test('stdout stays pure JSON with every logging option on', () => {
  const { root } = proj1Branch('test-pure-json', proj1Changed('proj1-pure'))
  const env = { DOMINO_PROFILE: '1', RUST_LOG: 'debug', GIT_TRACE: '1' }
  for (const args of [
    ['--debug'],
    ['--profile'],
    ['--ci', '--debug', '--profile'],
    ['--report', join(tempdir(), 'r.html')],
  ]) {
    const { stdout } = succeeded(runCli(root, ['affected', '--base', 'main', '--json', ...args], env))
    assert.ok(parseJson(stdout).includes('proj1'), `${args}`)
  }
})

test('lost output is not a success', { skip: !existsSync('/dev/full') }, () => {
  const { root } = proj1Branch('test-lost-output', proj1Changed('proj1-lost'))
  for (const args of ['affected --base main --json', 'affected --base main', 'affected --all']) {
    const result = spawnSync('sh', ['-c', `"$0" ${args} > /dev/full`, DOMINO_BIN], { cwd: root, encoding: 'utf8' })
    assert.notEqual(result.status, 0, args)
  }
})

// Rust 2.2.2 printed nothing at all, which breaks JSON.parse.
test('--json without any project prints an empty array and warns on stderr', () => {
  for (const args of [[], ['--all']]) {
    const { stdout, stderr } = succeeded(runCli(tempdir(), ['affected', '--json', ...args]))
    assert.deepStrictEqual(parseJson(stdout), [])
    assert.match(stderr, /No projects found/)
  }
})

test('an unreadable root package.json is an error, not an empty result', () => {
  const root = tempdir()
  write(join(root, 'package.json'), '{"name": "root", "workspaces": [')
  for (const args of [[], ['--all'], ['--json'], ['--json', '--all']]) {
    const { status, stdout, stderr } = runCli(root, ['affected', ...args])
    assert.notEqual(status, 0, `${args}`)
    assert.equal(stdout, '')
    assert.match(stderr, /Failed to parse package\.json/)
  }
})

test('report escapes project names', () => {
  const name = '</script><script>alert(1)</script><img src=x> & "q" \\ \u2028'
  const branch = new TestBranch('test-report-escaping')
  const project = JSON.stringify({
    name,
    sourceRoot: 'evil',
    implicitDependencies: ['proj1'],
  })
  write(join(branch.root, 'evil/project.json'), project)
  branch.make_change('proj1/index.ts', proj1Changed('proj1-escaping'))
  const report = join(tempdir(), 'report é.html')
  const { stdout } = succeeded(branch.run_domino(['affected', '--base', 'main', '--json', '--report', report]))
  assert.ok(parseJson(stdout).includes(name))

  const html = read(report)
  const markup = html.replace(/<script\b.*?<\/script>/gs, '')
  assert.ok(!markup.includes('alert(1)</script>') && !markup.includes('<img src=x>'))
  const meta = parseJson(html.match(/id="domino-meta">(.*?)<\/script>/s)[1])
  const { causes } = meta.projects.find((p) => p.name === name)
  assert.ok(
    causes.some((c) => c.type === 'implicit_dependency' && c.depends_on === 'proj1'),
    JSON.stringify(causes),
  )
})
