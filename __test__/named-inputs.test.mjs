// Nx namedInputs, file ownership and --head. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  J,
  TempNxRepo,
  TestBranch,
  discover_projects,
  find_affected,
  git_in,
  mkdirp,
  tempdir,
  write,
} from './helpers.mjs'

test('test_named_inputs_global_invalidation', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": ["{projectRoot}/**/*", "sharedGlobals"],
        "sharedGlobals": ["{workspaceRoot}/babel.config.json"]
      }
    }`)
  // Change babel.config.json (a global input)
  repo.change_and_commit('babel.config.json', '{"presets": ["@babel/preset-env"]}')
  const affected = repo.get_affected()
  // ALL projects should be affected
  assert.ok(
    affected.includes('lib-a'),
    `lib-a should be affected by global invalidation. Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('lib-b'),
    `lib-b should be affected by global invalidation. Got: ${JSON.stringify(affected)}`,
  )
})

test('test_named_inputs_negation_pattern', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": [
          "{projectRoot}/**/*",
          "!{projectRoot}/**/*.figma.tsx"
        ]
      }
    }`)
  // Change a .figma.tsx file (should be negated)
  repo.change_and_commit(
    'libs/lib-a/src/Button.figma.tsx',
    `export const FigmaButton = () => {};
`,
  )
  const affected = repo.get_affected()
  // lib-a should NOT be affected (the only changed file matches a negation pattern)
  assert.ok(
    !affected.includes('lib-a'),
    `lib-a should NOT be affected (only .figma.tsx changed, which is negated). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_named_inputs_negation_does_not_affect_normal_files', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": [
          "{projectRoot}/**/*",
          "!{projectRoot}/**/*.figma.tsx"
        ]
      }
    }`)
  // Change a normal .ts file (should NOT be negated)
  repo.change_and_commit(
    'libs/lib-a/src/index.ts',
    `export const a = 42;
`,
  )
  const affected = repo.get_affected()
  // lib-a SHOULD be affected (normal .ts file changed)
  assert.ok(
    affected.includes('lib-a'),
    `lib-a should be affected (normal .ts file changed). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_named_inputs_recursive_resolution', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": ["{projectRoot}/**/*", "sharedGlobals"],
        "sharedGlobals": ["{workspaceRoot}/babel.config.json", "ciInputs"],
        "ciInputs": ["{workspaceRoot}/ci/utils.sh"]
      }
    }`)
  // Create and change a deeply-nested global input
  repo.change_and_commit(
    'ci/utils.sh',
    `#!/bin/bash
echo 'updated'
`,
  )
  const affected = repo.get_affected()
  // ALL projects should be affected (ci/utils.sh is resolved through the chain)
  assert.ok(
    affected.includes('lib-a'),
    `lib-a should be affected by recursive global invalidation. Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('lib-b'),
    `lib-b should be affected by recursive global invalidation. Got: ${JSON.stringify(affected)}`,
  )
})

test('test_named_inputs_no_config_fallback', () => {
  // nx.json without namedInputs — should behave as before
  const repo = new TempNxRepo('{"npmScope": "myorg"}')
  // Change a normal file
  repo.change_and_commit(
    'libs/lib-a/src/index.ts',
    `export const a = 99;
`,
  )
  const affected = repo.get_affected()
  // Only lib-a should be affected (normal behavior)
  assert.ok(affected.includes('lib-a'), `lib-a should be affected. Got: ${JSON.stringify(affected)}`)
  assert.ok(
    !affected.includes('lib-b'),
    `lib-b should NOT be affected (no cross-file reference). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_named_inputs_glob_wildcard_pattern', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": ["{projectRoot}/**/*", "sharedGlobals"],
        "sharedGlobals": ["{workspaceRoot}/patches/*"]
      }
    }`)
  // Create a patch file
  repo.change_and_commit(
    'patches/some-dep.patch',
    `--- a/file
+++ b/file
`,
  )
  const affected = repo.get_affected()
  // ALL projects should be affected
  assert.ok(affected.includes('lib-a'), `lib-a should be affected by patches/* glob. Got: ${JSON.stringify(affected)}`)
  assert.ok(affected.includes('lib-b'), `lib-b should be affected by patches/* glob. Got: ${JSON.stringify(affected)}`)
})

test('test_named_inputs_negation_with_root_differs_from_source_root', () => {
  // lib-a has sourceRoot = "libs/lib-a/src" but project root = "libs/lib-a"
  // Negation patterns should match against project root, not sourceRoot
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": [
          "{projectRoot}/**/*",
          "!{projectRoot}/**/*.figma.tsx"
        ]
      }
    }`)
  // Change a .figma.tsx file INSIDE sourceRoot — the negation pattern
  // ({projectRoot}/**/*.figma.tsx) should still exclude it since it's matched
  // relative to project root (libs/lib-a), not sourceRoot (libs/lib-a/src).
  repo.change_and_commit(
    'libs/lib-a/src/Button.figma.tsx',
    `export const FigmaButton = () => {};
`,
  )
  const affected = repo.get_affected()
  // lib-a should NOT be affected — negation pattern excludes .figma.tsx files
  assert.ok(
    !affected.includes('lib-a'),
    `lib-a should NOT be affected (.figma.tsx matched by negation pattern against project root). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_global_invalidation_html_report_contains_banner_and_metadata', () => {
  // End-to-end check: a real global-invalidation run produces an HTML
  // report that (1) opens with a self-explaining banner, (2) emits a
  // structured JSON metadata block, (3) tags the cause pill with the new
  // `cause-type global` class — not the misleading `direct` class.
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": ["{projectRoot}/**/*", "sharedGlobals"],
        "sharedGlobals": ["{workspaceRoot}/babel.config.json"]
      }
    }`)
  repo.change_and_commit('babel.config.json', '{"presets": []}')
  const html = repo.get_html_report()
  assert.ok(html.includes('Global invalidation detected'), 'banner heading missing')
  assert.ok(html.includes('<section class="global-banner"'), 'banner element missing')
  assert.ok(html.includes('<script type="application/json" id="domino-meta">'), 'structured metadata block missing')
  assert.ok(
    html.includes('"namedInput":"sharedGlobals"'),
    'metadata should attribute the trigger to its sharedGlobals namedInput',
  )
  // The per-project pill must use the new `global` class, not `direct` —
  // this is the regression guard for the original UX bug.
  assert.ok(
    html.includes('<span class="cause-type global">Global Invalidation</span>'),
    'Global Invalidation pill must use the new `cause-type global` class',
  )
})

test('test_non_global_run_does_not_emit_new_global_markers', () => {
  // Additive guarantee: a normal (non-global) run must look identical to
  // today's report — no banner element, no `cause-type global` pill, no
  // collapsed group at the bottom.
  const repo = new TempNxRepo('{}')
  repo.change_and_commit(
    'libs/lib-a/src/index.ts',
    `export const a = 99;
`,
  )
  const html = repo.get_html_report()
  assert.ok(!html.includes('Global invalidation detected'))
  assert.ok(!html.includes('<section class="global-banner"'))
  assert.ok(!html.includes('<span class="cause-type global">'))
  assert.ok(!html.includes('<details class="global-only-group"'))
})

test('test_source_file_outside_sourceroot_affects_owning_project', () => {
  // lib-a has sourceRoot = "libs/lib-a/src" but project root = "libs/lib-a".
  // A source-typed config file (jest.config.js) at project root lives OUTSIDE
  // sourceRoot, so the semantic analyzer never parses it. It must still mark
  // its owning project as affected via the root fallback — otherwise changes
  // to project-level config files would be silently ignored.
  const repo = new TempNxRepo('{}')
  repo.change_and_commit(
    'libs/lib-a/jest.config.js',
    `module.exports = { workerIdleMemoryLimit: '2048MB' };
`,
  )
  let affected = repo.get_affected()
  affected.sort()
  // Exact match — guards against the root-fallback over-attributing. lib-b
  // owns nothing at this path and must not appear; a workspace-root project
  // (if one existed) must not appear either.
  assert.deepStrictEqual(affected, ['lib-a'], 'Only lib-a should be affected by its own jest.config.js')
})

test('test_workspace_root_project_not_over_attributed', () => {
  // Nx workspaces commonly have a root-level project (e.g. the workspace itself
  // registered with `root: ""` when loaded via strip_prefix(cwd)). Without the
  // root==""/"." guard in ProjectIndex::new(), its root would prefix-match every
  // path in the repo and a change to any nested project's config file would
  // incorrectly cascade to the workspace project.
  const tmp = tempdir()
  const root = tmp
  git_in(root, ['init', '-q'])
  git_in(root, ['config', 'user.email', 'test@example.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  write(J(root, 'nx.json'), '{}')
  // Workspace-root project (root == cwd)
  write(J(root, 'project.json'), '{ "name": "workspace", "sourceRoot": "src" }')
  mkdirp(J(root, 'src'))
  write(
    J(root, 'src/main.ts'),
    `export const a = 1;
`,
  )
  // Nested project with sourceRoot != root
  mkdirp(J(root, 'libs/lib-a/src'))
  write(J(root, 'libs/lib-a/project.json'), '{ "name": "lib-a", "sourceRoot": "libs/lib-a/src" }')
  write(
    J(root, 'libs/lib-a/src/index.ts'),
    `export const b = 2;
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'init'])
  git_in(root, ['checkout', '-q', '-b', 'test-branch'])
  // Change a config file inside lib-a's root but outside lib-a's sourceRoot.
  write(
    J(root, 'libs/lib-a/jest.config.js'),
    `module.exports = {};
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'change jest config'])
  const projects = discover_projects(root)
  const config = { cwd: root, base: 'main', projects, lockfileStrategy: 'none' }
  let affected = find_affected(config).affectedProjects
  affected.sort()
  assert.deepStrictEqual(
    affected,
    ['lib-a'],
    'Only lib-a should be affected — workspace-root project must not match via root fallback',
  )
})

test('test_spec_file_change_affects_owning_project', () => {
  // lib-a has sourceRoot = "libs/lib-a/src" and its tsconfig.lib.json
  // excludes *.spec.ts. A direct change to a spec file must still mark
  // lib-a as affected — tsconfig excludes define compilation scope, not
  // project ownership.
  const tmp = tempdir()
  const root = tmp
  git_in(root, ['init', '-q'])
  git_in(root, ['config', 'user.email', 'test@example.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  write(J(root, 'nx.json'), '{}')
  mkdirp(J(root, 'libs/lib-a/src'))
  write(J(root, 'libs/lib-a/project.json'), '{ "name": "lib-a", "sourceRoot": "libs/lib-a/src" }')
  write(J(root, 'libs/lib-a/tsconfig.lib.json'), '{ "exclude": ["**/*.spec.ts", "**/*.stories.tsx"] }')
  write(
    J(root, 'libs/lib-a/src/index.ts'),
    `export const a = 1;
`,
  )
  write(
    J(root, 'libs/lib-a/src/utils.spec.ts'),
    `import { a } from './index';
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'init'])
  git_in(root, ['checkout', '-q', '-b', 'test-branch'])
  // Change the spec file
  write(
    J(root, 'libs/lib-a/src/utils.spec.ts'),
    `import { a } from './index';
// changed
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'change spec'])
  const projects = discover_projects(root)
  const config = { cwd: root, base: 'main', projects, lockfileStrategy: 'none' }
  const affected = find_affected(config).affectedProjects
  assert.deepStrictEqual(
    affected,
    ['lib-a'],
    'lib-a should be affected even though the changed spec file is tsconfig-excluded',
  )
})

test('test_head_flag_commit_to_commit_diff', () => {
  const branch = new TestBranch('test-head-flag')
  // Make a change on the branch
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'modified-for-head-test';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  )
  // Get the branch tip commit SHA
  const head_sha = branch.git('rev-parse', 'HEAD')
  const main_sha = branch.git('rev-parse', 'main')
  // Use explicit head to compare commits directly
  const config = {
    cwd: branch.root,
    base: main_sha,
    head: head_sha,
    projects: [
      {
        name: 'proj1',
        root: 'proj1',
        sourceRoot: 'proj1',
        tsConfig: 'proj1/tsconfig.json',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj2',
        root: 'proj2',
        sourceRoot: 'proj2',
        tsConfig: 'proj2/tsconfig.json',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj3',
        root: 'proj3',
        sourceRoot: 'proj3',
        tsConfig: 'proj3/tsconfig.json',
        implicitDependencies: ['proj1'],
        configDependencies: [],
        targets: [],
      },
    ],
    lockfileStrategy: 'none',
  }
  const affected = find_affected(config).affectedProjects
  assert.ok(affected.includes('proj1'), `proj1 should be affected (directly changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('proj2'),
    `proj2 should be affected (imports from proj1). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('proj3'),
    `proj3 should be affected (implicit dep on proj1). Got: ${JSON.stringify(affected)}`,
  )
})
