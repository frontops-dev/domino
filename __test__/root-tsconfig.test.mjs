// Root tsconfig strategies. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  A_INDEX,
  A_OTHER,
  B_INDEX,
  B_OTHER,
  J,
  TempNxRepo,
  USES_ACME_A,
  affected_by_retargeting_through,
  affected_with_root_tsconfig_strategy,
  alias_consumer_repo,
  alias_consumer_tsconfig,
  alias_repo,
  alias_strategy_report,
  alias_tsconfig,
  all_alias_repo_projects,
  commit_files_on_main,
  commit_on_main,
  discover_projects,
  find_affected,
  find_affected_with_report,
  git_in,
  isEmpty,
  names,
  range,
  scaffold_lib_app_repo,
  write,
} from './helpers.mjs'

/// The workspace-root tsconfig drives path-alias resolution for every project,
/// so with the `all` strategy changing it affects all of them, even with no
/// namedInputs configured.
test('test_root_tsconfig_change_affects_all_projects', () => {
  const repo = new TempNxRepo('{}')
  commit_on_main(repo, 'tsconfig.base.json', '{ "compilerOptions": { "paths": {} } }')
  repo.change_and_commit(
    'tsconfig.base.json',
    '{ "compilerOptions": { "paths": { "@acme/a": ["libs/lib-a/src/index.ts"] } } }',
  )
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'all'), ['lib-a', 'lib-b'])
})

/// Only the workspace-root tsconfig is global. A project's own tsconfig.json is
/// an ordinary file that marks just the project that owns it.
test('test_nested_tsconfig_change_affects_only_owning_project', () => {
  const repo = new TempNxRepo('{}')
  commit_on_main(repo, 'libs/lib-a/tsconfig.json', '{ "compilerOptions": { "strict": false } }')
  repo.change_and_commit('libs/lib-a/tsconfig.json', '{ "compilerOptions": { "strict": true } }')
  assert.deepStrictEqual(repo.get_affected(), ['lib-a'])
})

/// With the `all` strategy a root tsconfig change must reach every project in a
/// generic (non-Nx, non-Turbo) workspace too, where no namedInputs /
/// globalDependencies config exists. The trigger short-circuits before
/// resolution runs, so this checks the trigger fires outside the tool-config
/// path, not alias resolution itself (that is
/// `test_tsconfig_path_alias_differs_from_project_name`).
test('test_root_tsconfig_change_in_generic_workspace_affects_all', () => {
  let [_tmp, root, config] = scaffold_lib_app_repo(`export const widget = () => 1;
`)
  config.rootTsconfigStrategy = 'all'
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'tsconfig.base.json'),
    `{
  "compilerOptions": {
    "paths": {
      "@scope/lib": ["libs/lib/src/index.ts"],
      "@scope/lib/*": ["libs/lib/src/*"]
    }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add wildcard alias'])
  let affected = find_affected(config).affectedProjects
  affected.sort()
  assert.deepStrictEqual(affected, ['app', 'lib'])
})

/// The `aliases` strategy in a generic workspace, where the project name
/// (`lib`) differs from the alias its importer uses (`@scope/lib`): re-targeting
/// the alias affects the importer only.
test('test_root_tsconfig_aliases_in_generic_workspace', () => {
  let [_tmp, root, config] = scaffold_lib_app_repo(`export const widget = () => 1;
`)
  write(
    J(root, 'libs/lib/src/v2.ts'),
    `export const widget = () => 2;
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add v2'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'tsconfig.base.json'),
    `{
  "compilerOptions": {
    "paths": {
      "@scope/lib": ["libs/lib/src/v2.ts"]
    }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'point the alias at v2'])
  const affected = find_affected(config).affectedProjects
  assert.deepStrictEqual(affected, ['app'])
})

/// When sharedGlobals already lists the root tsconfig, the report must carry a
/// single trigger for it (attributed to sharedGlobals), not a second
/// root-tsconfig one.
test('test_root_tsconfig_in_shared_globals_reports_one_trigger', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": ["{projectRoot}/**/*", "sharedGlobals"],
        "sharedGlobals": ["{workspaceRoot}/tsconfig.base.json"]
      }
    }`)
  commit_on_main(repo, 'tsconfig.base.json', '{ "compilerOptions": {} }')
  repo.change_and_commit('tsconfig.base.json', '{ "compilerOptions": { "strict": true } }')
  const config = { cwd: repo.root, base: 'main', projects: discover_projects(repo.root), lockfileStrategy: 'none' }
  const report = find_affected_with_report(config).report
  assert.deepStrictEqual(
    report.global_triggers.length,
    1,
    `expected one trigger, got: ${JSON.stringify(report.global_triggers)}`,
  )
  assert.deepStrictEqual(report.global_triggers[0].named_input, 'sharedGlobals')
})

/// Re-targeting an alias affects the files that import it, whatever the form
/// (import, require, `export *`, named re-export), and what uses them. It does
/// not affect lib-a, whose code did not change, nor lib-d, which uses only a
/// symbol of lib-b that does not touch the alias.
test('test_root_tsconfig_aliases_changed_target', () => {
  const repo = alias_repo()
  repo.change_and_commit('tsconfig.base.json', alias_tsconfig(A_OTHER, '', ''))
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(USES_ACME_A))
})

/// A workspace-root project with no sourceRoot owns every path, so it is
/// affected through the changed `tsconfig.base.json` it owns; its root is not
/// scanned, and its top-level config mentioning the alias changes nothing.
/// Nested projects are judged by their own roots: lib-y, whose non-analyzed
/// config mentions the alias, is affected; lib-x, which never mentions it, is
/// not.
test('test_root_tsconfig_aliases_workspace_root_project', () => {
  const tsconfig = (target) => {
    return `{ "compilerOptions": { "paths": { "@acme/a": ["${target}"] } } }`
  }
  const repo = new TempNxRepo('{}')
  const base = tsconfig(A_INDEX)
  // JSON configs, which the analyzer does not parse, so only the scan sees them.
  const mention = '{ "moduleNameMapper": { "@acme/a": "<rootDir>/libs/lib-a/src/index.ts" } }'
  commit_files_on_main(repo, [
    ['project.json', '{ "name": "workspace" }'],
    ['tsconfig.base.json', base],
    ['jest.config.json', mention],
    [
      A_OTHER,
      `export const a = 2;
`,
    ],
    ['libs/lib-x/project.json', '{ "name": "lib-x", "sourceRoot": "libs/lib-x/src" }'],
    [
      'libs/lib-x/src/index.ts',
      `export const x = 1;
`,
    ],
    ['libs/lib-x/jest.config.json', '{ "preset": "jest" }'],
    ['libs/lib-y/project.json', '{ "name": "lib-y", "sourceRoot": "libs/lib-y/src" }'],
    [
      'libs/lib-y/src/index.ts',
      `export const y = 1;
`,
    ],
    ['libs/lib-y/jest.config.json', mention],
  ])
  repo.change_and_commit('tsconfig.base.json', tsconfig(A_OTHER))
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(['lib-y', 'workspace']))
})

/// A workspace-root project with sourceRoot `src` owns no top-level file, so
/// it is affected only through a file under `src` mentioning the alias: here
/// `src/App.vue`, which the analyzer does not parse. lib-x, nested under
/// `src` without mentioning the alias, stays unaffected; lib-y, whose config
/// mentions it, is affected.
test('test_root_tsconfig_aliases_workspace_root_project_with_source_root', () => {
  const tsconfig = (target) => {
    return `{ "compilerOptions": { "paths": { "@acme/a": ["${target}"] } } }`
  }
  const repo = new TempNxRepo('{}')
  const base = tsconfig(A_INDEX)
  const mention = '{ "moduleNameMapper": { "@acme/a": "<rootDir>/libs/lib-a/src/index.ts" } }'
  commit_files_on_main(repo, [
    ['project.json', '{ "name": "workspace", "sourceRoot": "src" }'],
    ['tsconfig.base.json', base],
    [
      A_OTHER,
      `export const a = 2;
`,
    ],
    [
      'src/main.ts',
      `export const main = 1;
`,
    ],
    [
      'src/App.vue',
      `<script setup lang="ts">
import { a } from '@acme/a';
</script>
`,
    ],
    ['src/libs/lib-x/project.json', '{ "name": "lib-x", "sourceRoot": "src/libs/lib-x/src" }'],
    [
      'src/libs/lib-x/src/index.ts',
      `export const x = 1;
`,
    ],
    ['src/libs/lib-x/jest.config.json', '{ "preset": "jest" }'],
    ['libs/lib-y/project.json', '{ "name": "lib-y", "sourceRoot": "libs/lib-y/src" }'],
    [
      'libs/lib-y/src/index.ts',
      `export const y = 1;
`,
    ],
    ['libs/lib-y/jest.config.json', mention],
  ])
  repo.change_and_commit('tsconfig.base.json', tsconfig(A_OTHER))
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(['lib-y', 'workspace']))
})

/// Aliases is the default strategy.
test('test_root_tsconfig_aliases_is_the_default', () => {
  const repo = alias_repo()
  repo.change_and_commit('tsconfig.base.json', alias_tsconfig(A_OTHER, '', ''))
  let affected = repo.get_affected()
  affected.sort()
  assert.deepStrictEqual(affected, names(USES_ACME_A))
})

/// A removed alias still re-routes the imports that use it, even though they
/// no longer resolve at head.
test('test_root_tsconfig_aliases_removed_alias', () => {
  const repo = alias_repo()
  const without_a = alias_tsconfig(A_INDEX, '', '').replaceAll(
    `      "@acme/a": ["libs/lib-a/src/index.ts"],
`,
    '',
  )
  assert.ok(!without_a.includes('"@acme/a":'))
  repo.change_and_commit('tsconfig.base.json', without_a)
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(USES_ACME_A))
})

/// An added alias re-routes imports that already used its name.
test('test_root_tsconfig_aliases_added_alias', () => {
  const repo = alias_repo()
  repo.change_and_commit(
    'tsconfig.base.json',
    alias_tsconfig(
      A_INDEX,
      `,
      "@acme/new": ["libs/lib-a/src/index.ts"]`,
      '',
    ),
  )
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(['lib-k']))
})

/// A `prefix/*` alias matches every specifier under the prefix, including a
/// side-effect import.
test('test_root_tsconfig_aliases_wildcard_alias', () => {
  const repo = alias_repo()
  const tsconfig = alias_tsconfig(A_INDEX, '', '').replaceAll(
    '"@acme/a/*": ["libs/lib-a/src/*"]',
    '"@acme/a/*": ["libs/lib-a/src/other/*"]',
  )
  repo.change_and_commit('tsconfig.base.json', tsconfig)
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(['lib-e']))
})

/// A file that reaches a changed alias through `require()`, a side-effect
/// import or `import()` has no imported binding to follow, so every export of
/// it is traced. A structured import in the same file does not hide another
/// use of the same alias. A file whose only use is a structured import stays
/// precise.
test('test_root_tsconfig_aliases_traces_exports_of_unstructured_users', () => {
  const repo = alias_consumer_repo()
  repo.change_and_commit('tsconfig.base.json', alias_consumer_tsconfig(A_OTHER, B_INDEX))
  assert.deepStrictEqual(
    affected_with_root_tsconfig_strategy(repo, 'aliases'),
    names([
      'lib-dyn',
      'lib-dyn-user',
      'lib-mixed',
      'lib-mixed-user',
      'lib-req',
      'lib-req-user',
      'lib-same',
      'lib-same-user',
      'lib-side',
      'lib-side-user',
      'lib-struct',
    ]),
  )
})

/// A structured import of one changed alias does not stand in for a `require`
/// of another changed alias in the same file.
test('test_root_tsconfig_aliases_traces_exports_of_mixed_users', () => {
  let repo = alias_consumer_repo()
  repo.change_and_commit('tsconfig.base.json', alias_consumer_tsconfig(A_INDEX, B_OTHER))
  assert.deepStrictEqual(
    affected_with_root_tsconfig_strategy(repo, 'aliases'),
    names(['lib-mixed']),
    "only @acme/b changed: lib-mixed's structured import is traced precisely",
  )
  repo = alias_consumer_repo()
  repo.change_and_commit('tsconfig.base.json', alias_consumer_tsconfig(A_OTHER, B_OTHER))
  const affected = affected_with_root_tsconfig_strategy(repo, 'aliases')
  assert.ok(affected.includes('lib-mixed-user'), `affected: ${JSON.stringify(affected)}`)
})

/// Comments and trailing commas (valid tsconfig) still narrow.
test('test_root_tsconfig_aliases_jsonc', () => {
  const repo = alias_repo()
  const jsonc = alias_tsconfig(
    A_OTHER,
    '',
    `
    // where sources live`,
  ).replaceAll('"libs/lib-m/src/index.ts"]', '"libs/lib-m/src/index.ts"],')
  repo.change_and_commit('tsconfig.base.json', jsonc)
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'aliases'), names(USES_ACME_A))
})

/// Anything besides `paths` changing can affect every project, so it falls back
/// to all of them: another compiler option, `baseUrl`, or an alias key with a
/// `*` this matching does not model.
test('test_root_tsconfig_aliases_falls_back_to_all', () => {
  const cases = [
    [
      'strict',
      alias_tsconfig(
        A_OTHER,
        '',
        `
    "strict": true,`,
      ),
    ],
    ['baseUrl', alias_tsconfig(A_INDEX, '', '').replaceAll('"baseUrl": "."', '"baseUrl": "libs"')],
    [
      'mid-* key',
      alias_tsconfig(
        A_INDEX,
        `,
      "@acme/*-utils": ["libs/lib-a/src/*"]`,
        '',
      ),
    ],
    ['unparseable', '{ not json'],
  ]
  for (const [case_, tsconfig] of cases) {
    const repo = alias_repo()
    repo.change_and_commit('tsconfig.base.json', tsconfig)
    assert.deepStrictEqual(
      affected_with_root_tsconfig_strategy(repo, 'aliases'),
      all_alias_repo_projects(),
      `case: ${case_}`,
    )
  }
})

/// With an explicit head, a root tsconfig that did not exist at the base cannot
/// be diffed, so it affects every project.
test('test_root_tsconfig_aliases_missing_at_base_falls_back_to_all', () => {
  const repo = new TempNxRepo('{}')
  repo.change_and_commit(
    'tsconfig.base.json',
    '{ "compilerOptions": { "paths": { "@acme/a": ["libs/lib-a/src/index.ts"] } } }',
  )
  const config = {
    cwd: repo.root,
    base: 'main',
    head: 'test-branch',
    projects: discover_projects(repo.root),
    lockfileStrategy: 'none',
    rootTsconfigStrategy: 'aliases',
  }
  let affected = find_affected(config).affectedProjects
  affected.sort()
  assert.deepStrictEqual(affected, names(['lib-a', 'lib-b']))
})

/// `all` affects every project and `none` affects nothing, for the same change.
test('test_root_tsconfig_all_and_none_strategies', () => {
  const repo = alias_repo()
  repo.change_and_commit('tsconfig.base.json', alias_tsconfig(A_OTHER, '', ''))
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'all'), all_alias_repo_projects())
  assert.deepStrictEqual(affected_with_root_tsconfig_strategy(repo, 'none'), [])
})

// The report names the alias and the file that uses it, and records no global trigger.
test('test_root_tsconfig_aliases_report', () => {
  const repo = alias_repo()
  repo.change_and_commit('tsconfig.base.json', alias_tsconfig(A_OTHER, '', ''))

  const report = alias_strategy_report(repo)

  assert.ok(isEmpty(report.global_triggers))
  const lib_b = report.projects.find((p) => p.name === 'lib-b')
  assert.ok(lib_b, 'lib-b should be affected')
  assert.ok(
    lib_b.causes.some(
      (cause) =>
        cause.type === 'tsconfig_path_alias' &&
        cause.alias === '@acme/a' &&
        cause.importing_files.join() === 'libs/lib-b/src/index.ts' &&
        cause.file_count === 1,
    ),
    `causes: ${JSON.stringify(lib_b.causes)}`,
  )
})

// Many files of one project using the same changed alias give one report entry for that project
// and alias; a second alias gets its own entry.
test('test_root_tsconfig_aliases_report_one_entry_per_project_and_alias', () => {
  const MAX_PATH_ALIAS_FILES_LISTED = 5
  const repo = new TempNxRepo('{}')
  const tsconfig = (a_target, z_target) =>
    `{ "compilerOptions": { "baseUrl": ".", "paths": { "@acme/a": ["${a_target}"], "@acme/z": ["${z_target}"] } } }`
  const base = tsconfig(A_INDEX, 'libs/lib-a/src/z.ts')
  const users = range(0, 8).map((i) => [
    `libs/lib-b/src/user-${i}.ts`,
    `import { a } from '@acme/a';\n\nexport const user${i} = a;\n`,
  ])
  commit_files_on_main(repo, [
    ...users,
    ['tsconfig.base.json', base],
    [A_OTHER, 'export const a = 2;\nexport const z = 2;\n'],
    ['libs/lib-a/src/z.ts', 'export const z = 1;\n'],
    ['libs/lib-b/src/z-user.ts', "import { z } from '@acme/z';\n\nexport const zUser = z;\n"],
  ])
  repo.change_and_commit('tsconfig.base.json', tsconfig(A_OTHER, A_OTHER))

  const report = alias_strategy_report(repo)
  const lib_b = report.projects.find((p) => p.name === 'lib-b')
  assert.ok(lib_b, 'lib-b should be affected')
  const entries_for = (wanted) =>
    lib_b.causes.filter((cause) => cause.type === 'tsconfig_path_alias' && cause.alias === wanted)

  assert.deepStrictEqual(entries_for('@acme/a'), [
    {
      type: 'tsconfig_path_alias',
      alias: '@acme/a',
      importing_files: range(0, MAX_PATH_ALIAS_FILES_LISTED).map((i) => `libs/lib-b/src/user-${i}.ts`),
      file_count: 8,
    },
  ])
  assert.deepStrictEqual(entries_for('@acme/z'), [
    { type: 'tsconfig_path_alias', alias: '@acme/z', importing_files: ['libs/lib-b/src/z-user.ts'], file_count: 1 },
  ])
})

// A project using several changed aliases lists their causes sorted by alias, so the report and
// JSON output are stable from run to run.
test('test_root_tsconfig_aliases_report_orders_causes_by_alias', () => {
  const aliases = ['@acme/q', '@acme/c', '@acme/x', '@acme/a', '@acme/m', '@acme/f']
  const tsconfig = (target) => {
    const paths = aliases.map((alias) => `"${alias}": ["${target}"]`)
    return `{ "compilerOptions": { "baseUrl": ".", "paths": { ${paths.join(', ')} } } }`
  }
  const users = aliases.map((alias, i) => [
    `libs/lib-b/src/user-${i}.ts`,
    `import { a } from '${alias}';\n\nexport const user${i} = a;\n`,
  ])
  const repo = new TempNxRepo('{}')
  const base = tsconfig(A_INDEX)
  commit_files_on_main(repo, [...users, ['tsconfig.base.json', base], [A_OTHER, 'export const a = 2;\n']])
  repo.change_and_commit('tsconfig.base.json', tsconfig(A_OTHER))

  const report = alias_strategy_report(repo)
  const lib_b = report.projects.find((p) => p.name === 'lib-b')
  assert.ok(lib_b, 'lib-b should be affected')
  const listed = lib_b.causes.filter((c) => c.type === 'tsconfig_path_alias').map((c) => c.alias)
  assert.deepStrictEqual(listed, [...aliases].sort())
})

/// An imported binding of a changed alias is traced like a changed symbol:
/// through the private code that uses it, even when an export also uses it
/// directly, and through a re-export of the binding itself. An export that
/// does not touch it stays unaffected.
test('test_root_tsconfig_aliases_traces_the_imported_binding', () => {
  const cases = [
    [
      'helper beside a direct use',
      `import { a } from '@acme/a';

const helper = () => a;

export const direct = a;

export const viaHelper = helper();

export const other = 1;
`,
      [
        ['lib-direct', 'direct'],
        ['lib-helper', 'viaHelper'],
        ['lib-other', 'other'],
      ],
      ['lib-direct', 'lib-helper', 'lib-x'],
    ],
    [
      'helper only',
      `import { a } from '@acme/a';

const helper = () => a;

export const viaHelper = helper();

export const other = 1;
`,
      [
        ['lib-helper', 'viaHelper'],
        ['lib-other', 'other'],
      ],
      ['lib-helper', 'lib-x'],
    ],
    [
      'binding re-exported',
      `import { a } from '@acme/a';

export { a };

export const other = 1;
`,
      [
        ['lib-binding', 'a'],
        ['lib-other', 'other'],
      ],
      ['lib-binding', 'lib-x'],
    ],
  ]
  for (const [case_, source, consumers, expected] of cases) {
    assert.deepStrictEqual(affected_by_retargeting_through(source, consumers), names(expected), `case: ${case_}`)
  }
})

/// A file that re-exports a changed alias is traced through the re-exported
/// names only: a consumer of an unrelated export of the same file stays
/// unaffected. Under `export *` that holds because the file's own export
/// shadows any name the star would pass through.
test('test_root_tsconfig_aliases_re_exports_stay_precise', () => {
  const cases = [
    [
      'named re-export',
      `export { a } from '@acme/a';

export const other = 1;
`,
    ],
    [
      'export *',
      `export * from '@acme/a';

export const other = 1;
`,
    ],
  ]
  for (const [case_, source] of cases) {
    assert.deepStrictEqual(
      affected_by_retargeting_through(source, [
        ['lib-forwarded', 'a'],
        ['lib-other', 'other'],
      ]),
      names(['lib-forwarded', 'lib-x']),
      `case: ${case_}`,
    )
  }
})

/// `export {} from` a changed alias names nothing, so like a side-effect
/// import it has no binding to follow and every export of the file is traced.
test('test_root_tsconfig_aliases_empty_re_export_traces_every_export', () => {
  assert.deepStrictEqual(
    affected_by_retargeting_through(
      `export {} from '@acme/a';

export const other = 1;
`,
      [['lib-user', 'other']],
    ),
    names(['lib-user', 'lib-x']),
  )
})

/// A namedInput that lists the root tsconfig is the user's own declaration and
/// invalidates globally whatever the strategy.
test('test_root_tsconfig_strategy_keeps_declared_named_input', () => {
  const repo = new TempNxRepo(`{
      "namedInputs": {
        "default": ["{projectRoot}/**/*", "sharedGlobals"],
        "sharedGlobals": ["{workspaceRoot}/tsconfig.base.json"]
      }
    }`)
  commit_on_main(repo, 'tsconfig.base.json', '{ "compilerOptions": { "paths": {} } }')
  repo.change_and_commit(
    'tsconfig.base.json',
    '{ "compilerOptions": { "paths": { "@acme/a": ["libs/lib-a/src/index.ts"] } } }',
  )
  for (const strategy of ['aliases', 'none']) {
    assert.deepStrictEqual(
      affected_with_root_tsconfig_strategy(repo, strategy),
      names(['lib-a', 'lib-b']),
      `strategy: ${strategy}`,
    )
  }
})
