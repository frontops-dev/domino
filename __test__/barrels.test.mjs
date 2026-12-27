// Barrel files, re-exports and moved files. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  J,
  SHARED_MID_SCENARIOS,
  TempNxRepo,
  affected_in,
  barrel_project,
  dedup,
  find_affected_with_report,
  git_in,
  names,
  nx_project_files,
  scaffold_repo,
  shared_mid_config,
  shared_mid_projects,
  shared_mid_repo,
  write,
} from './helpers.mjs'

/// Changed files that share downstream consumers skip the nodes an earlier
/// file already traced. Whichever file is traced first claims the shared consumer;
/// the other file must still reach the consumer only it has, and the result
/// must equal tracing each file on its own and with the report enabled.
test('test_changed_files_sharing_consumers_affect_union_of_each_file', () => {
  const tsconfig = `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@scope/core": ["libs/core/src/index.ts"],
      "@scope/mid": ["libs/mid/src/index.ts"]
    }
  }
}
`
  const files = [
    [
      'libs/core/src/a.ts',
      `export const a = () => 'a';
`,
    ],
    [
      'libs/core/src/b.ts',
      `export const b = () => 'b';
`,
    ],
    [
      'libs/core/src/index.ts',
      `export { a } from './a';
export { b } from './b';
`,
    ],
    [
      'libs/mid/src/index.ts',
      `import { a, b } from '@scope/core';

export const mid = () => a() + b();
`,
    ],
    [
      'apps/via-mid/src/main.ts',
      `import { mid } from '@scope/mid';

export const run = () => mid();
`,
    ],
    [
      'apps/b-only/src/main.ts',
      `import { b } from '@scope/core';

export const run = () => b();
`,
    ],
    [
      'apps/a-only/src/main.ts',
      `import { a } from '@scope/core';

export const run = () => a();
`,
    ],
    ['tsconfig.base.json', tsconfig],
  ]
  const projects = () => {
    return [
      barrel_project('core', 'libs/core/src'),
      barrel_project('mid', 'libs/mid/src'),
      barrel_project('via-mid', 'apps/via-mid/src'),
      barrel_project('b-only', 'apps/b-only/src'),
      barrel_project('a-only', 'apps/a-only/src'),
    ]
  }
  const affected_after = (changed) => {
    const [_tmp, root] = scaffold_repo([...files, ...nx_project_files(projects())])
    for (const [rel, contents] of changed) {
      write(J(root, rel), contents)
    }
    git_in(root, ['add', '.'])
    git_in(root, ['commit', '-m', 'change'])
    let affected = affected_in(root, projects())
    affected.sort()
    const config = { cwd: root, base: 'main', projects: projects(), lockfileStrategy: 'none' }
    let with_report = find_affected_with_report(config).affectedProjects
    with_report.sort()
    assert.deepStrictEqual(affected, with_report, `report path diverged for ${JSON.stringify(changed)}`)
    return affected
  }
  const a_change = [
    'libs/core/src/a.ts',
    `export const a = () => 'a2';
`,
  ]
  const b_change = [
    'libs/core/src/b.ts',
    `export const b = () => 'b2';
`,
  ]
  const only_a = affected_after([a_change])
  const only_b = affected_after([b_change])
  const both = affected_after([a_change, b_change])
  assert.deepStrictEqual(only_a, names(['a-only', 'core', 'mid', 'via-mid']))
  assert.deepStrictEqual(only_b, names(['b-only', 'core', 'mid', 'via-mid']))
  let union = only_a.concat(only_b)
  union.sort()
  dedup(union)
  assert.deepStrictEqual(both, union)
})

// Changed files whose traversals meet in the same file through different symbols must each keep
// their own downstream chain (two hops deep), and the result must not depend on the order the
// files are processed in.
test('test_changed_files_reaching_shared_file_via_different_symbols', () => {
  // Default names put `a` first in diff order; the second pair makes `b` sort before `a`.
  for (const [a_file, b_file] of [
    ['a', 'b'],
    ['z-a', 'b'],
  ]) {
    const [_tmp, root] = shared_mid_repo(a_file, b_file, SHARED_MID_SCENARIOS)
    const [only_a, only_b, both] = SHARED_MID_SCENARIOS.map(([branch]) => {
      git_in(root, ['checkout', '-q', branch])
      return affected_in(root, shared_mid_projects()).sort()
    })
    const label = `files (${a_file}, ${b_file})`
    assert.deepStrictEqual(only_a, ['core', 'mid', 'x', 'x2'], label)
    assert.deepStrictEqual(only_b, ['core', 'mid', 'y', 'y2'], label)
    assert.deepStrictEqual(both, ['core', 'mid', 'x', 'x2', 'y', 'y2'], label)
    assert.deepStrictEqual(both, [...new Set([...only_a, ...only_b])].sort(), label)
  }
})

// With a report, a multi-file diff records exactly the causes the single-file diffs record
// between them.
test('test_report_causes_multi_file_equal_union_of_single_file_reports', () => {
  const [_tmp, root] = shared_mid_repo('a', 'b', SHARED_MID_SCENARIOS)
  // A sorted set of [project, cause] pairs, with stable key order.
  const causes_on = (branch) => {
    git_in(root, ['checkout', '-q', branch])
    const { report } = find_affected_with_report(shared_mid_config(root))
    return new Set(
      report.projects.flatMap((p) =>
        p.causes.map((c) => JSON.stringify([p.name, Object.fromEntries(Object.entries(c).sort())])),
      ),
    )
  }

  const only_a = causes_on('only-a')
  const only_b = causes_on('only-b')
  const both = causes_on('both')

  assert.deepStrictEqual([...both].sort(), [...new Set([...only_a, ...only_b])].sort())

  const has_imported = (project, symbol) =>
    [...both].some((entry) => {
      const [p, c] = JSON.parse(entry)
      return p === project && c.type === 'imported_symbol' && c.symbol === symbol
    })
  assert.ok(has_imported('y', 'midB'), `y via midB missing: ${[...both]}`)
  assert.ok(has_imported('y2', 'yVal'), `y2 via y missing: ${[...both]}`)
  assert.ok(has_imported('x', 'midA'), `x via midA missing: ${[...both]}`)
  assert.ok(has_imported('x2', 'xVal'), `x2 via x missing: ${[...both]}`)
})

/// (a) Single-hop barrel: symbol changed in utils.ts, re-exported through
/// `libs/my-lib/src/index.ts`, consumed from the barrel by another project.
test('test_barrel_named_reexport_affects_consumer', () => {
  const tsconfig = `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@scope/my-lib": ["libs/my-lib/src/index.ts"]
    }
  }
}
`
  const [_tmp, root] = scaffold_repo([
    [
      'libs/my-lib/src/utils.ts',
      `export function helper() {
  return 'original';
}
`,
    ],
    [
      'libs/my-lib/src/index.ts',
      `export { helper } from './utils';
`,
    ],
    [
      'apps/my-app/src/main.ts',
      `import { helper } from '@scope/my-lib';

export function run() {
  return helper();
}
`,
    ],
    ['tsconfig.base.json', tsconfig],
  ])
  write(
    J(root, 'libs/my-lib/src/utils.ts'),
    `export function helper() {
  return 'changed';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'change helper'])
  const affected = affected_in(root, [
    barrel_project('my-lib', 'libs/my-lib/src'),
    barrel_project('my-app', 'apps/my-app/src'),
  ])
  assert.ok(affected.includes('my-lib'), `my-lib should be affected (file changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('my-app'),
    `my-app should be affected: it imports 'helper' from the barrel that re-exports it from utils.ts. Got: ${JSON.stringify(affected)}`,
  )
})

/// (b) Multi-hop chain: barrel of barrels
/// utils.ts -> inner/index.ts -> index.ts -> consumer
test('test_barrel_of_barrels_multi_hop_reexport', () => {
  const tsconfig = `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@scope/my-lib": ["libs/my-lib/src/index.ts"]
    }
  }
}
`
  const [_tmp, root] = scaffold_repo([
    [
      'libs/my-lib/src/inner/utils.ts',
      `export function helper() {
  return 'original';
}
`,
    ],
    [
      'libs/my-lib/src/inner/index.ts',
      `export { helper } from './utils';
`,
    ],
    [
      'libs/my-lib/src/index.ts',
      `export { helper } from './inner';
`,
    ],
    [
      'apps/my-app/src/main.ts',
      `import { helper } from '@scope/my-lib';

export function run() {
  return helper();
}
`,
    ],
    ['tsconfig.base.json', tsconfig],
  ])
  write(
    J(root, 'libs/my-lib/src/inner/utils.ts'),
    `export function helper() {
  return 'changed';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'change helper'])
  const affected = affected_in(root, [
    barrel_project('my-lib', 'libs/my-lib/src'),
    barrel_project('my-app', 'apps/my-app/src'),
  ])
  assert.ok(
    affected.includes('my-app'),
    `my-app should be affected through a two-hop barrel chain (utils.ts -> inner/index.ts -> index.ts). Got: ${JSON.stringify(affected)}`,
  )
})

/// (c) Wildcard re-export: `export * from './utils'`
test('test_wildcard_reexport_affects_consumer', () => {
  const tsconfig = `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@scope/my-lib": ["libs/my-lib/src/index.ts"]
    }
  }
}
`
  const [_tmp, root] = scaffold_repo([
    [
      'libs/my-lib/src/utils.ts',
      `export function helper() {
  return 'original';
}
`,
    ],
    [
      'libs/my-lib/src/index.ts',
      `export * from './utils';
`,
    ],
    [
      'apps/my-app/src/main.ts',
      `import { helper } from '@scope/my-lib';

export function run() {
  return helper();
}
`,
    ],
    ['tsconfig.base.json', tsconfig],
  ])
  write(
    J(root, 'libs/my-lib/src/utils.ts'),
    `export function helper() {
  return 'changed';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'change helper'])
  const affected = affected_in(root, [
    barrel_project('my-lib', 'libs/my-lib/src'),
    barrel_project('my-app', 'apps/my-app/src'),
  ])
  assert.ok(
    affected.includes('my-app'),
    `my-app should be affected through a wildcard re-export barrel. Got: ${JSON.stringify(affected)}`,
  )
})

/// (d) Negative case: a project importing a DIFFERENT symbol from the same
/// barrel must NOT be affected.
test('test_barrel_consumer_of_other_symbol_not_affected', () => {
  const tsconfig = `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@scope/my-lib": ["libs/my-lib/src/index.ts"]
    }
  }
}
`
  const [_tmp, root] = scaffold_repo([
    [
      'libs/my-lib/src/utils.ts',
      `export function helper() {
  return 'original';
}
`,
    ],
    [
      'libs/my-lib/src/other.ts',
      `export function other() {
  return 'other';
}
`,
    ],
    [
      'libs/my-lib/src/index.ts',
      `export { helper } from './utils';
export { other } from './other';
`,
    ],
    [
      'apps/consumer-helper/src/main.ts',
      `import { helper } from '@scope/my-lib';

export function run() {
  return helper();
}
`,
    ],
    [
      'apps/consumer-other/src/main.ts',
      `import { other } from '@scope/my-lib';

export function run() {
  return other();
}
`,
    ],
    ['tsconfig.base.json', tsconfig],
  ])
  write(
    J(root, 'libs/my-lib/src/utils.ts'),
    `export function helper() {
  return 'changed';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'change helper'])
  const affected = affected_in(root, [
    barrel_project('my-lib', 'libs/my-lib/src'),
    barrel_project('consumer-helper', 'apps/consumer-helper/src'),
    barrel_project('consumer-other', 'apps/consumer-other/src'),
  ])
  assert.ok(
    affected.includes('consumer-helper'),
    `consumer-helper imports the changed symbol and must be affected. Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('consumer-other'),
    `consumer-other imports a DIFFERENT symbol from the same barrel and must NOT be affected. Got: ${JSON.stringify(affected)}`,
  )
})

/// A file moved from one project to another must mark BOTH projects: the one
/// it moved into (new path) and the one it moved out of (old path). The old
/// owner's consumers lost the symbol, so treating the move as "one changed file
/// at the new path" silently drops the source project.
test('test_file_moved_between_projects_marks_both', () => {
  const repo = new TempNxRepo('{}')
  const root = repo.root
  // The file must exist on `main` so the diff sees a move, not an addition.
  const util = `export function formatLabel(value: string) {
  const trimmed = value.trim();
  const upper = trimmed.toUpperCase();
  return \`[\${upper}]\`;
}

export function formatCount(n: number) {
  return \`\${n} items\`;
}
`
  git_in(root, ['checkout', '-q', 'main'])
  write(J(root, 'libs/lib-a/src/util.ts'), util)
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'add util to lib-a'])
  git_in(root, ['checkout', '-q', 'test-branch'])
  git_in(root, ['merge', '-q', '--ff-only', 'main'])
  git_in(root, ['mv', 'libs/lib-a/src/util.ts', 'libs/lib-b/src/util.ts'])
  git_in(root, ['commit', '-q', '-m', 'move util to lib-b'])
  // Guard: git must pair this as a rename. If it were reported as delete + add,
  // lib-a would be marked through the deletion path and this test would pass
  // without exercising rename handling at all.
  const status = git_in(root, ['diff', '--name-status', 'main'])
  assert.ok(status.startsWith('R'), `expected git to report a rename, got: ${status}`)
  const affected = repo.get_affected()
  assert.ok(affected.includes('lib-b'), `lib-b (moved into) must be affected. Got: ${JSON.stringify(affected)}`)
  assert.ok(affected.includes('lib-a'), `lib-a (moved out of) must be affected. Got: ${JSON.stringify(affected)}`)
})
