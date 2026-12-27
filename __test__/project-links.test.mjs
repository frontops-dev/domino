// Project links in target config, line endings and BOMs. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEPLOY_DEFAULT_LINKS_LIB_A,
  J,
  affected_after_lib_a_change,
  affected_after_lib_a_change_with_nx_json,
  affected_after_raw_lib_edit,
  affected_in,
  assert_only_widget_consumer_affected,
  barrel_project,
  dirname,
  git_in,
  mkdirp,
  names,
  tempdir,
  write,
} from './helpers.mjs'

test('test_depends_on_projects_link_marks_dependent', () => {
  const affected = affected_after_lib_a_change(
    '{ "deploy": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] } }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

test('test_inputs_projects_link_marks_dependent', () => {
  const affected = affected_after_lib_a_change(
    '{ "test": { "inputs": ["default", { "input": "production", "projects": ["lib-a"] }] } }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

/// Nx's `"project:target"` string sugar in `dependsOn` names a project when the
/// prefix is one. A target that merely contains a colon (`build:prod`) and a
/// `^`-prefixed string (the project's dependencies) name none.
test('test_depends_on_project_target_string_marks_dependent', () => {
  let affected = affected_after_lib_a_change('{ "deploy": { "dependsOn": ["lib-a:build", "build:prod"] } }')
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
  affected = affected_after_lib_a_change(
    '{ "deploy": { "dependsOn": ["^lib-a:build", "build:prod"] }, "test": { "inputs": ["lib-a:x"] } }',
  )
  assert.deepStrictEqual(affected, ['lib-a'])
})

/// `self` and `dependencies` are Nx keywords, not project names: neither links
/// lib-b to lib-a.
test('test_self_and_dependencies_keywords_create_no_link', () => {
  const affected = affected_after_lib_a_change(`{
      "build": { "dependsOn": [{ "projects": "self", "target": "prebuild" }] },
      "test": { "inputs": [{ "input": "production", "projects": "dependencies" }] }
    }`)
  assert.deepStrictEqual(affected, ['lib-a'])
})

/// Target config mixes strings and several object shapes. Unrecognised shapes
/// must be skipped, never fail the project.json (which would drop lib-b from
/// discovery entirely), while the recognised link still applies.
test('test_mixed_shape_target_config_keeps_project_and_link', () => {
  const affected = affected_after_lib_a_change(`{
      "build": {
        "executor": "@nx/js:tsc",
        "inputs": [
          "production",
          "^production",
          { "fileset": "{projectRoot}/**/*.md" },
          { "externalDependencies": ["typescript"] },
          { "runtime": "node -v" },
          { "input": "production", "projects": "lib-a" }
        ],
        "dependsOn": ["^build", { "target": "codegen", "dependencies": true }, 42]
      }
    }`)
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

test('test_target_defaults_link_applies_to_declared_target', () => {
  const affected = affected_after_lib_a_change_with_nx_json(DEPLOY_DEFAULT_LINKS_LIB_A, '{ "deploy": {} }')
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

/// A project's own `dependsOn` replaces the default's, as Nx merges them.
test('test_target_defaults_overridden_by_project_own_field', () => {
  const affected = affected_after_lib_a_change_with_nx_json(
    DEPLOY_DEFAULT_LINKS_LIB_A,
    '{ "deploy": { "dependsOn": ["build"] } }',
  )
  assert.deepStrictEqual(affected, ['lib-a'])
})

/// A default for a target the project does not declare adds nothing.
test('test_target_defaults_ignored_for_undeclared_target', () => {
  const affected = affected_after_lib_a_change_with_nx_json(DEPLOY_DEFAULT_LINKS_LIB_A, '{ "build": {} }')
  assert.deepStrictEqual(affected, ['lib-a'])
})

/// An executor key wins over the target-name key, so the name key's link is
/// not used when the executor key exists.
test('test_target_defaults_executor_key_takes_precedence', () => {
  let affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "@acme/deployer:deploy": { "inputs": ["default"] },
        "deploy": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
      }
    }`,
    '{ "deploy": { "executor": "@acme/deployer:deploy" } }',
  )
  assert.deepStrictEqual(affected, ['lib-a'])
  affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "nx:run-commands": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
      }
    }`,
    '{ "deploy": { "command": "echo deploy" } }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

test('test_target_defaults_glob_key_matches_target_name', () => {
  const affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "e2e-ci--*": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
      }
    }`,
    '{ "e2e-ci--smoke": {} }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

/// Nx matches glob keys with minimatch, so its documented atomized-e2e key
/// `e2e-ci--**/*` and brace sets must work.
test('test_target_defaults_minimatch_style_glob_keys', () => {
  let affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "e2e-ci--**/*": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
      }
    }`,
    '{ "e2e-ci--src/app.cy.ts": {} }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
  affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "{deploy,release}": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
      }
    }`,
    '{ "release": {} }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

/// When every entry of a higher-precedence key carries a `filter`, Nx may fall
/// through to the next key. Filters are not evaluated here, so the lower key's
/// links must still apply rather than be shadowed.
test('test_target_defaults_fully_filtered_key_does_not_shadow_next_key', () => {
  const affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "@acme/deployer:deploy": [{ "filter": { "projects": ["tag:never"] }, "cache": true }],
        "deploy": { "dependsOn": [{ "projects": ["lib-a"], "target": "build" }] }
      }
    }`,
    '{ "deploy": { "executor": "@acme/deployer:deploy" } }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

/// Newer Nx allows an array of entries per key; links from every entry apply.
test('test_target_defaults_array_form', () => {
  const affected = affected_after_lib_a_change_with_nx_json(
    `{
      "targetDefaults": {
        "deploy": [
          { "cache": true },
          { "inputs": [{ "input": "production", "projects": ["lib-a"] }] }
        ]
      }
    }`,
    '{ "deploy": {} }',
  )
  assert.deepStrictEqual(affected, ['lib-a', 'lib-b'])
})

/// A lib file with Windows (CRLF) line endings. Git numbers hunk lines by `\n`,
/// so the changed line must map to the byte offset right after the previous
/// `\n`. Summing `str::lines()` lengths undercounted each line start by a byte
/// per preceding CRLF, so a change to `c` (line 3) resolved to `b`: the app
/// consuming `c` was missed and the app consuming `b` was wrongly marked.
test('test_crlf_lib_change_affects_consumer_of_changed_line_only', () => {
  const tmp = tempdir()
  const root = tmp
  const lib_base = 'export const a = 1;\r\nexport const b = 2;\r\nexport const c = 3;\r\nexport const d = 4;\r\n'
  const files = [
    [
      '.gitattributes',
      `* -text
`,
    ],
    ['libs/lib/src/index.ts', lib_base],
    ['apps/app-b/src/main.ts', "import { b } from '@scope/lib';\r\n\r\nexport const useB = () => b;\r\n"],
    ['apps/app-c/src/main.ts', "import { c } from '@scope/lib';\r\n\r\nexport const useC = () => c;\r\n"],
    ['tsconfig.base.json', '{ "compilerOptions": { "paths": { "@scope/lib": ["libs/lib/src/index.ts"] } } }'],
  ]
  git_in(root, ['init'])
  git_in(root, ['config', 'core.autocrlf', 'false'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  for (const [rel, contents] of files) {
    const path = J(root, rel)
    mkdirp(dirname(path))
    write(path, contents)
  }
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  assert.ok(
    git_in(root, ['show', 'HEAD:libs/lib/src/index.ts']).includes('\r\n'),
    'the committed lib must keep its CRLF line endings',
  )
  git_in(root, ['checkout', '-b', 'feature'])
  write(J(root, 'libs/lib/src/index.ts'), lib_base.replaceAll('export const c = 3;', 'export const c = 30;'))
  git_in(root, ['commit', '-am', 'change c'])
  const affected = affected_in(root, [
    barrel_project('lib', 'libs/lib/src'),
    barrel_project('app-b', 'apps/app-b/src'),
    barrel_project('app-c', 'apps/app-c/src'),
  ])
  assert.ok(affected.includes('app-c'), `app-c consumes the changed \`c\`; got ${JSON.stringify(affected)}`)
  assert.ok(!affected.includes('app-b'), `app-b consumes the unchanged \`b\`; got ${JSON.stringify(affected)}`)
})

/// A UTF-8 BOM before the first declaration. Oxc keeps byte offsets into the
/// original text, so without stripping the BOM line 1 maps to offset 0, which
/// only the `Program` node contains: the changed `widget` resolved to no
/// symbol and its consumer was missed.
test('test_bom_lib_change_on_line_one_affects_consumer', () => {
  const affected = affected_after_raw_lib_edit(
    `﻿export const widget = () => 1;
export const other = () => 2;
`,
    '() => 1;',
    '() => 42;',
  )
  assert_only_widget_consumer_affected(affected)
})

/// A BOM before a hashbang: oxc only recognises `#!` at byte 0, so the file
/// failed to parse and lost all its exports, dropping every consumer.
test('test_bom_hashbang_lib_change_affects_consumer', () => {
  const affected = affected_after_raw_lib_edit(
    `﻿#!/usr/bin/env node
export const widget = () => 1;
export const other = () => 2;
`,
    '() => 1;',
    '() => 42;',
  )
  assert_only_widget_consumer_affected(affected)
})

/// BOM and CRLF line endings together.
test('test_bom_crlf_lib_change_on_line_one_affects_consumer', () => {
  const affected = affected_after_raw_lib_edit(
    '\uFEFFexport const widget = () => 1;\r\nexport const other = () => 2;\r\n',
    '() => 1;',
    '() => 42;',
  )
  assert_only_widget_consumer_affected(affected)
})
