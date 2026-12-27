// Lockfile changes, tsconfig excludes and large diffs. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  J,
  TestBranch,
  dedup,
  find_affected,
  git_in,
  isEmpty,
  lockfile_projects,
  mkdirp,
  range,
  setup_lockfile_test_repo,
  tempdir,
  write,
} from './helpers.mjs'

test('test_lockfile_direct_strategy_detects_importing_project', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  // Create feature branch and bump lib-a version in lockfile
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": {
      "dependencies": { "lib-a": "^1.0.0" }
    },
    "node_modules/lib-a": {
      "version": "2.0.0",
      "dependencies": { "lib-nested": "^1.0.0" }
    },
    "node_modules/lib-nested": {
      "version": "1.0.0"
    }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'direct' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('proj-a'), `proj-a should be affected (imports lib-a). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    !affected.includes('proj-c'),
    `proj-c should NOT be affected (no lib-a dependency). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_lockfile_full_strategy_traces_reference_chain', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": {
      "dependencies": { "lib-a": "^1.0.0" }
    },
    "node_modules/lib-a": {
      "version": "2.0.0",
      "dependencies": { "lib-nested": "^1.0.0" }
    },
    "node_modules/lib-nested": {
      "version": "1.0.0"
    }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'full' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('proj-a'), `proj-a should be affected (imports lib-a). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('proj-b'),
    `proj-b should be affected (imports from proj-a which uses lib-a). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(!affected.includes('proj-c'), `proj-c should NOT be affected. Got: ${JSON.stringify(affected)}`)
})

test('test_lockfile_none_strategy_ignores_lockfile_changes', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": {
      "dependencies": { "lib-a": "^1.0.0" }
    },
    "node_modules/lib-a": {
      "version": "2.0.0",
      "dependencies": { "lib-nested": "^1.0.0" }
    },
    "node_modules/lib-nested": {
      "version": "1.0.0"
    }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'none' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(
    isEmpty(affected),
    `No projects should be affected with LockfileStrategy::None. Got: ${JSON.stringify(affected)}`,
  )
})

test('test_lockfile_transitive_dep_change_resolves_to_direct', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  git_in(root, ['checkout', '-b', 'feature'])
  // Only bump the nested dep (lib-nested), not lib-a itself
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": {
      "dependencies": { "lib-a": "^1.0.0" }
    },
    "node_modules/lib-a": {
      "version": "1.0.0",
      "dependencies": { "lib-nested": "^1.0.0" }
    },
    "node_modules/lib-nested": {
      "version": "2.0.0"
    }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-nested'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'direct' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(
    affected.includes('proj-a'),
    `proj-a should be affected (transitive dep lib-nested changed -> resolves to lib-a). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_lockfile_no_change_zero_impact', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  git_in(root, ['checkout', '-b', 'feature'])
  // Only change a source file, not the lockfile
  write(
    J(root, 'proj-c/src/index.ts'),
    `export function standalone() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify proj-c'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'direct' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('proj-c'), `proj-c should be affected (source changed). Got: ${JSON.stringify(affected)}`)
  assert.deepStrictEqual(affected.length, 1, `Only proj-c should be affected. Got: ${JSON.stringify(affected)}`)
})

/// Verifies that files excluded by a project's tsconfig (e.g. `*.stories.tsx`)
/// do NOT cause that project to be marked as affected, even when a transitive
/// type dependency chain reaches the excluded file.
///
/// Layout:
///   shared-types/src/types.ts   — exports `SharedType` (changed)
///   shared-types/src/index.ts   — barrel re-export
///   ui-widgets/src/Grid.tsx     — normal source (no import from shared-types)
///   ui-widgets/src/Grid.stories.tsx — stories file that imports SharedType
///   ui-widgets/tsconfig.lib.json    — excludes **/*.stories.tsx
///
/// Without tsconfig-exclude filtering, domino would mark ui-widgets as affected
/// because Grid.stories.tsx imports SharedType. With the fix, the stories file
/// is excluded from project ownership, so ui-widgets is not affected.
test('test_tsconfig_exclude_prevents_false_positive_via_stories', () => {
  const tmp = tempdir()
  const root = tmp
  // -- scaffold monorepo --
  const shared_src = J(root, 'shared-types/src')
  const widgets_src = J(root, 'ui-widgets/src')
  const widgets_dir = J(root, 'ui-widgets')
  mkdirp(shared_src)
  mkdirp(widgets_src)
  write(
    J(shared_src, 'types.ts'),
    `export interface SharedType {
  name: string;
}
`,
  )
  write(
    J(shared_src, 'index.ts'),
    `export { SharedType } from './types';
`,
  )
  write(
    J(widgets_src, 'Grid.tsx'),
    `export function Grid() {
  return null;
}
`,
  )
  // stories file imports SharedType — this is the only link from ui-widgets to shared-types
  write(
    J(widgets_src, 'Grid.stories.tsx'),
    `import type { SharedType } from '../../shared-types/src';

export const mockData: SharedType = { name: 'test' };
`,
  )
  // tsconfig that excludes stories
  write(
    J(widgets_dir, 'tsconfig.lib.json'),
    `{
  "compilerOptions": { "strict": true },
  "include": ["src/**/*.ts", "src/**/*.tsx"],
  "exclude": [
    "**/*.spec.ts",
    "**/*.spec.tsx",
    "**/*.stories.ts",
    "**/*.stories.tsx"
  ]
}`,
  )
  // -- init git --
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // -- feature branch: change SharedType --
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(shared_src, 'types.ts'),
    `export interface SharedType {
  name: string;
  description?: string;
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add description field'])
  // -- run with tsconfig exclude --
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'shared-types',
        root: 'shared-types/src',
        sourceRoot: 'shared-types/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'ui-widgets',
        root: 'ui-widgets/src',
        sourceRoot: 'ui-widgets/src',
        tsConfig: J(widgets_dir, 'tsconfig.lib.json'),
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
    ],
    lockfileStrategy: 'none',
  }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(
    affected.includes('shared-types'),
    `shared-types should be affected (directly changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('ui-widgets'),
    `ui-widgets should NOT be affected (only link is via excluded stories file). Got: ${JSON.stringify(affected)}`,
  )
})

/// Complement to the above: when a non-excluded file in ui-widgets imports
/// from shared-types, ui-widgets IS correctly marked as affected.
test('test_tsconfig_exclude_does_not_suppress_real_dependencies', () => {
  const tmp = tempdir()
  const root = tmp
  const shared_src = J(root, 'shared-types/src')
  const widgets_src = J(root, 'ui-widgets/src')
  const widgets_dir = J(root, 'ui-widgets')
  mkdirp(shared_src)
  mkdirp(widgets_src)
  write(
    J(shared_src, 'types.ts'),
    `export interface SharedType {
  name: string;
}
`,
  )
  write(
    J(shared_src, 'index.ts'),
    `export { SharedType } from './types';
`,
  )
  // Production source file that imports SharedType
  write(
    J(widgets_src, 'Grid.tsx'),
    `import type { SharedType } from '../../shared-types/src';

export function Grid(props: SharedType) {
  return null;
}
`,
  )
  // stories file also imports it (but excluded)
  write(
    J(widgets_src, 'Grid.stories.tsx'),
    `import type { SharedType } from '../../shared-types/src';

export const mockData: SharedType = { name: 'test' };
`,
  )
  write(
    J(widgets_dir, 'tsconfig.lib.json'),
    `{
  "exclude": ["**/*.spec.ts", "**/*.spec.tsx", "**/*.stories.ts", "**/*.stories.tsx"]
}`,
  )
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(shared_src, 'types.ts'),
    `export interface SharedType {
  name: string;
  description?: string;
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add description field'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'shared-types',
        root: 'shared-types/src',
        sourceRoot: 'shared-types/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'ui-widgets',
        root: 'ui-widgets/src',
        sourceRoot: 'ui-widgets/src',
        tsConfig: J(widgets_dir, 'tsconfig.lib.json'),
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
    ],
    lockfileStrategy: 'none',
  }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('shared-types'), `shared-types should be affected. Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('ui-widgets'),
    `ui-widgets SHOULD be affected (Grid.tsx imports SharedType and is not excluded). Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test for #47: many changed lines inside a single exported object
/// should produce the same affected result as a one-line change to that object.
/// Before the fix, each changed line restarted the full reference graph traversal
/// with a fresh visited set, causing exponential time on large single-export diffs.
test('test_large_single_export_deduplication', () => {
  const branch = new TestBranch('test-large-single-export-dedup')
  // Create a file in proj1 with a large exported object (many lines, one symbol)
  let large_object = `export const bigConfig: Record<string, string> = {
`
  for (const i of range(0, 200)) {
    large_object += `  key${i}: 'value${i}',
`
  }
  large_object += `};
`
  branch.make_change('proj1/big-config.ts', large_object)
  // proj2 imports this symbol
  branch.make_change(
    'proj2/consumer.ts',
    `import { bigConfig } from '@monorepo/proj1/big-config';
export const count = Object.keys(bigConfig).length;
`,
  )
  // Commit the baseline
  // Now make a large change: add 100 more entries to the same exported object
  let updated_object = `export const bigConfig: Record<string, string> = {
`
  for (const i of range(0, 300)) {
    updated_object += `  key${i}: 'value${i}',
`
  }
  updated_object += `};
`
  branch.make_change('proj1/big-config.ts', updated_object)
  const affected = branch.get_affected()
  // proj1 is directly affected (owns the file)
  assert.ok(
    affected.includes('proj1'),
    `proj1 should be affected (owns the changed file). Got: ${JSON.stringify(affected)}`,
  )
  // proj2 should be affected (imports bigConfig)
  assert.ok(
    affected.includes('proj2'),
    `proj2 should be affected (imports bigConfig from proj1). Got: ${JSON.stringify(affected)}`,
  )
  // proj3 should be affected (implicit dependency on proj1)
  assert.ok(
    affected.includes('proj3'),
    `proj3 should be affected (implicit dep on proj1). Got: ${JSON.stringify(affected)}`,
  )
})
