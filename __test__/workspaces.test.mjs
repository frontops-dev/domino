// Deletions, workspace roots, manifests in global inputs and Turborepo. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import { sep } from 'node:path'
import test from 'node:test'

import {
  J,
  discover_projects,
  find_affected,
  git_in,
  join,
  lockfile_projects,
  mkdirp,
  names,
  range,
  scaffold_lib_app_repo,
  setup_lockfile_test_repo,
  setup_turbo_repo,
  symlinkSync,
  tempdir,
  turbo_config_for,
  turbo_projects,
  write,
} from './helpers.mjs'

/// Regression for #74: deleting an *entire* exported symbol (a pure `+Z,0`
/// deletion hunk) must still mark its dependents affected. The removed lines no
/// longer exist in the working tree, so recovery re-parses the base revision at
/// the old-side line range to recover the deleted symbol, then traces the
/// current import graph — where `app` still imports it — to `app`.
///
/// This is the case the earlier new-side "anchor" heuristic could not solve:
/// with the whole declaration gone, the anchor line resolves to whatever symbol
/// now occupies it (or nothing), so `app` was silently dropped.
test('test_deletion_of_whole_exported_symbol_affects_dependents', () => {
  let [_tmp, root, config] = scaffold_lib_app_repo(`export const widget = () => 1;

export const obsolete = () => 2;
`)
  // Delete the entire `widget` symbol that `app` imports. `git diff --unified=0`
  // emits `@@ -1 +0,0 @@` — a pure deletion with no new-side line.
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'libs/lib/src/index.ts'),
    `export const obsolete = () => 2;
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'delete widget'])
  const affected = find_affected(config).affectedProjects
  assert.ok(affected.includes('lib'), `lib should be affected (its file changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('app'),
    `app should be affected: it imports \`widget\`, which was deleted. Got: ${JSON.stringify(affected)}`,
  )
})

/// A workspace root that is not in canonical form (relative, containing `..`,
/// or reached through a symlink) must give the same result as the canonical
/// one. `oxc_resolver` returns realpaths, and the import index made them
/// workspace-relative with `strip_prefix(cwd)`, so a non-canonical `cwd`
/// silently dropped every resolved import and only directly-changed projects
/// were reported.
test('test_non_canonical_cwd_still_traces_imports', () => {
  let [_tmp, root, config] = scaffold_lib_app_repo(`export const widget = () => 1;
`)
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'libs/lib/src/index.ts'),
    `export const widget = () => 2;
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'change widget'])
  // Same directory as `root`, but spelled so that a realpath does not start
  // with it textually.
  config.cwd = `${root}${sep}apps${sep}..`
  let affected = find_affected(config).affectedProjects
  affected.sort()
  assert.deepStrictEqual(
    affected,
    ['app', 'lib'],
    'app imports `widget` and must be affected even with a non-canonical cwd',
  )
})

/// A workspace root reached through a symlink (a symlinked checkout, or macOS
/// `/var` → `/private/var`) must trace imports too: the resolver returns
/// realpaths, which do not start with the symlinked spelling.
test('test_symlinked_cwd_still_traces_imports', { skip: process.platform === 'win32' }, () => {
  let [_tmp, root, config] = scaffold_lib_app_repo(`export const widget = () => 1;
`)
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'libs/lib/src/index.ts'),
    `export const widget = () => 2;
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'change widget'])
  const link_dir = tempdir()
  const link = J(link_dir, 'workspace-link')
  symlinkSync(root, link)
  config.cwd = link
  let affected = find_affected(config).affectedProjects
  affected.sort()
  assert.deepStrictEqual(affected, ['app', 'lib'], 'app imports `widget` and must be affected when cwd is a symlink')
})

/// Deleting a *member* of an exported symbol (a property removed from an object)
/// is also a pure `+Z,0` deletion. Recovery resolves the enclosing symbol
/// (`widget`) from the base revision so `app`, which imports `widget`, is
/// affected.
test('test_deletion_of_member_affects_dependents_via_enclosing_symbol', () => {
  let [_tmp, root, config] = scaffold_lib_app_repo(`export const widget = {
  alpha: 1,
  beta: 2,
  gamma: 3,
};
`)
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'libs/lib/src/index.ts'),
    `export const widget = {
  alpha: 1,
  gamma: 3,
};
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'delete beta'])
  const affected = find_affected(config).affectedProjects
  assert.ok(affected.includes('lib'), `lib should be affected (its file changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('app'),
    `app should be affected: \`beta\` was removed from \`widget\`, which app imports. Got: ${JSON.stringify(affected)}`,
  )
})

/// A lockfile/manifest listed in `sharedGlobals` must NOT globally invalidate:
/// dependency-manifest changes flow through the lockfile analyzer instead, so
/// only the importing project is affected. Regression guard for the change that
/// exempts dependency manifests from `sharedGlobals` global invalidation.
test('test_dependency_manifest_in_shared_globals_does_not_globally_invalidate', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  // The exact config that would otherwise short-circuit every lockfile bump to
  // "all projects": lockfile + package.json listed in sharedGlobals.
  write(
    J(root, 'nx.json'),
    `{
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "sharedGlobals": [
      "{workspaceRoot}/package.json",
      "{workspaceRoot}/package-lock.json"
    ]
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add nx.json with lockfile in sharedGlobals'])
  // Bump lib-a in the lockfile on a feature branch (lockfile is the only change).
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": { "dependencies": { "lib-a": "^1.0.0" } },
    "node_modules/lib-a": { "version": "2.0.0", "dependencies": { "lib-nested": "^1.0.0" } },
    "node_modules/lib-nested": { "version": "1.0.0" }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'direct' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('proj-a'), `proj-a imports lib-a and must be affected. Got: ${JSON.stringify(affected)}`)
  assert.ok(
    !affected.includes('proj-c'),
    `proj-c has no lib-a dependency and must NOT be affected — a lockfile listed in sharedGlobals must not globally invalidate. Got: ${JSON.stringify(affected)}`,
  )
})

/// The manifest exemption must be narrow: a *non-manifest* file in
/// `sharedGlobals` (e.g. .nvmrc) still globally invalidates every project.
test('test_non_manifest_shared_global_still_globally_invalidates', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  write(
    J(root, '.nvmrc'),
    `20
`,
  )
  write(
    J(root, 'nx.json'),
    `{
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "sharedGlobals": ["{workspaceRoot}/.nvmrc"]
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add nx.json + .nvmrc'])
  // Change the non-manifest global file on a feature branch.
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, '.nvmrc'),
    `22
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump node version'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'direct' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  for (const proj of ['proj-a', 'proj-b', 'proj-c']) {
    assert.ok(
      affected.includes(proj),
      `${proj} must be affected: a non-manifest sharedGlobals change globally invalidates. Got: ${JSON.stringify(affected)}`,
    )
  }
})

/// A `package.json` change with NO corresponding lockfile change has nothing for
/// the lockfile analyzer to resolve, so it must stay a global trigger (safe
/// fallback) rather than silently under-including. Only `package.json` + lockfile
/// together (a real dependency update) is exempted.
test('test_manifest_only_change_without_lockfile_still_globally_invalidates', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  write(
    J(root, 'nx.json'),
    `{
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "sharedGlobals": [
      "{workspaceRoot}/package.json",
      "{workspaceRoot}/package-lock.json"
    ]
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add nx.json with manifest in sharedGlobals'])
  // Edit package.json (bump lib-a range) WITHOUT touching the lockfile.
  git_in(root, ['checkout', '-b', 'feature'])
  write(J(root, 'package.json'), '{"dependencies": {"lib-a": "^2.0.0"}}')
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a range (no install)'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'direct' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  for (const proj of ['proj-a', 'proj-b', 'proj-c']) {
    assert.ok(
      affected.includes(proj),
      `${proj} must be affected: a package.json change with no lockfile update has nothing to analyze, so it must globally invalidate. Got: ${JSON.stringify(affected)}`,
    )
  }
})

/// Under `LockfileStrategy::None` there is no lockfile analysis (Step 5c), so a
/// lockfile listed in `sharedGlobals` must fall back to global invalidation
/// rather than being silently exempted (which would drop all -> 0). The manifest
/// exemption only applies when analysis is enabled to process the change.
test('test_lockfile_in_shared_globals_with_none_strategy_still_globally_invalidates', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  write(
    J(root, 'nx.json'),
    `{
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "sharedGlobals": [
      "{workspaceRoot}/package.json",
      "{workspaceRoot}/package-lock.json"
    ]
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add nx.json with lockfile in sharedGlobals'])
  // Bump lib-a in the lockfile on a feature branch (lockfile is the only change).
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": { "dependencies": { "lib-a": "^1.0.0" } },
    "node_modules/lib-a": { "version": "2.0.0", "dependencies": { "lib-nested": "^1.0.0" } },
    "node_modules/lib-nested": { "version": "1.0.0" }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  const config = { cwd: root, base: 'main', projects: lockfile_projects(), lockfileStrategy: 'none' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  for (const proj of ['proj-a', 'proj-b', 'proj-c']) {
    assert.ok(
      affected.includes(proj),
      `${proj} must be affected: with strategy=none there is no lockfile analysis, so a lockfile in sharedGlobals must globally invalidate, not drop to 0. Got: ${JSON.stringify(affected)}`,
    )
  }
})

/// Integration test: generic npm/yarn/pnpm-workspaces repo (root package.json with
/// "workspaces", NO nx.json/turbo.json/rush.json) must resolve affected projects using
/// projects discovered via `workspace::discover_projects` (which delegates to
/// `workspaces::get_projects` for this workspace type).
///
/// Regression test for a bug where `parse_package_json` returned ABSOLUTE root/source_root
/// paths (unlike nx.rs/rush.rs, which always strip the cwd prefix), while `ProjectIndex`
/// matches projects against git's workspace-RELATIVE changed-file paths via prefix
/// matching. The mismatch meant a normal source change matched NO project root, so
/// generic-workspace (and therefore Turborepo, which delegates discovery to
/// workspaces.rs) repos always reported ZERO affected projects.
test('test_generic_workspaces_relative_roots_resolve_affected_projects', () => {
  const tmp = tempdir()
  const root = tmp
  // -- scaffold a generic npm-workspaces monorepo (no nx.json/turbo.json/rush.json) --
  write(
    J(root, 'package.json'),
    `{
  "name": "root",
  "private": true,
  "workspaces": ["packages/*"]
}`,
  )
  const proj_a_src = J(root, 'packages/proj-a/src')
  const proj_b_src = J(root, 'packages/proj-b/src')
  const proj_c_src = J(root, 'packages/proj-c/src')
  mkdirp(proj_a_src)
  mkdirp(proj_b_src)
  mkdirp(proj_c_src)
  write(J(root, 'packages/proj-a/package.json'), '{ "name": "@test/proj-a", "version": "1.0.0" }')
  write(
    J(root, 'packages/proj-b/package.json'),
    '{ "name": "@test/proj-b", "version": "1.0.0", "dependencies": { "@test/proj-a": "1.0.0" } }',
  )
  write(J(root, 'packages/proj-c/package.json'), '{ "name": "@test/proj-c", "version": "1.0.0" }')
  write(
    J(proj_a_src, 'index.ts'),
    `export function helperA() {
  return 'original';
}
`,
  )
  write(
    J(proj_b_src, 'index.ts'),
    `import { helperA } from '@test/proj-a';

export function run() {
  return helperA();
}
`,
  )
  write(
    J(proj_c_src, 'index.ts'),
    `export function helperC() {
  return 'unrelated';
}
`,
  )
  // -- init git repo & baseline commit -----------------------------------
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // -- create feature branch with a change to a used export in proj-a -----
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(proj_a_src, 'index.ts'),
    `export function helperA() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify helperA'])
  // -- discover projects exactly as the CLI does --------------------------
  const projects = discover_projects(root)
  assert.deepStrictEqual(
    projects.length,
    3,
    `expected 3 discovered workspace projects, got: ${JSON.stringify(projects)}`,
  )
  // -- run find_affected ---------------------------------------------------
  const config = { cwd: root, base: 'main', projects, lockfileStrategy: 'none' }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(
    affected.includes('@test/proj-a'),
    `@test/proj-a should be affected (file was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('@test/proj-b'),
    `@test/proj-b should be affected (imports the changed, used export from @test/proj-a). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('@test/proj-c'),
    `@test/proj-c is unrelated and should NOT be affected. Got: ${JSON.stringify(affected)}`,
  )
})

// A Turborepo workspace (turbo.json + root package.json `workspaces`) is detected as such, and
// its projects come from the root package.json globs. Turborepo v2 also accepts `turbo.jsonc`.
//
// Rust asserted `is_turbo_workspace`, which has no JavaScript API. Detection is observed here
// through its effect: only a detected Turbo workspace honours `globalDependencies`.
test('test_turbo_workspace_detected_and_projects_discovered', () => {
  for (const filename of ['turbo.json', 'turbo.jsonc']) {
    const [_tmp, root] = setup_turbo_repo(filename, '{"globalDependencies": [".env"], "tasks": {"build": {}}}')
    const found = discover_projects(root)
      .map((p) => p.name)
      .sort()
    assert.deepStrictEqual(
      found,
      ['@repo/app', '@repo/tools', '@repo/ui'],
      'Turbo project discovery delegates to the root package.json workspaces globs',
    )

    git_in(root, ['checkout', '-q', '-b', 'feature'])
    write(join(root, '.env'), 'API_URL=https://other.test\n')
    git_in(root, ['commit', '-q', '-am', 'change env'])
    const affected = find_affected(turbo_config_for(root, discover_projects(root), 'main')).affectedProjects
    assert.deepStrictEqual(
      [...affected].sort(),
      ['@repo/app', '@repo/tools', '@repo/ui'],
      `${filename} at the workspace root must be detected as a Turbo workspace`,
    )
  }
})

/// Detection precedence: a repo with both nx.json and turbo.json is an Nx
/// workspace — projects come from project.json, not from package.json names.
test('test_nx_detection_wins_over_turbo', () => {
  const [_tmp, root] = setup_turbo_repo('turbo.json', '{"tasks": {"build": {}}}')
  write(J(root, 'nx.json'), '{}')
  write(J(root, 'packages/ui/project.json'), '{"name": "ui-lib", "sourceRoot": "packages/ui/src"}')
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'add nx.json'])
  const names = discover_projects(root).map((p) => p.name)
  assert.deepStrictEqual(
    names,
    ['ui-lib'],
    'Nx must win the detection race: only the Nx project.json project is discovered',
  )
})

/// A change to a file matched by turbo.json `globalDependencies` invalidates
/// every project — the Turborepo equivalent of Nx `sharedGlobals`.
test('test_turbo_global_dependencies_change_affects_all_projects', () => {
  const [_tmp, root] = setup_turbo_repo(
    'turbo.json',
    `{
  "$schema": "https://turbo.build/schema.json",
  "globalDependencies": [".env", "config/*.json"],
  "tasks": {
    "build": { "dependsOn": ["^build"] }
  }
}`,
  )
  git_in(root, ['checkout', '-q', '-b', 'feature'])
  write(
    J(root, '.env'),
    `API_URL=https://other.test
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'change env'])
  const projects = discover_projects(root)
  const config = turbo_config_for(root, projects, 'main')
  const affected = find_affected(config).affectedProjects
  for (const proj of ['@repo/app', '@repo/tools', '@repo/ui']) {
    assert.ok(
      affected.includes(proj),
      `${proj} must be affected: .env is listed in turbo.json globalDependencies. Got: ${JSON.stringify(affected)}`,
    )
  }
})

/// A `turbo.jsonc` (Turborepo v2) with comments must be parsed, and a v1
/// `pipeline` layout must not break `globalDependencies` handling.
test('test_turbo_jsonc_with_comments_and_v1_pipeline_global_dependencies', () => {
  const [_tmp, root] = setup_turbo_repo(
    'turbo.jsonc',
    `{
  // Turborepo v1 task layout, JSONC comments, trailing comma below.
  "globalDependencies": [".env"],
  "pipeline": {
    "build": { "dependsOn": ["^build"] },
  }
}`,
  )
  git_in(root, ['checkout', '-q', '-b', 'feature'])
  write(
    J(root, '.env'),
    `API_URL=https://other.test
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'change env'])
  const projects = discover_projects(root)
  const config = turbo_config_for(root, projects, 'main')
  const affected = find_affected(config).affectedProjects
  for (const proj of ['@repo/app', '@repo/tools', '@repo/ui']) {
    assert.ok(
      affected.includes(proj),
      `${proj} must be affected: .env is a globalDependency in turbo.jsonc. Got: ${JSON.stringify(affected)}`,
    )
  }
})

/// A change NOT matched by `globalDependencies` must fall through to normal
/// semantic tracing: only the changed project and its dependents are affected.
test('test_turbo_non_global_change_does_not_globally_invalidate', () => {
  const [_tmp, root] = setup_turbo_repo(
    'turbo.json',
    `{
  "globalDependencies": [".env"],
  "tasks": { "build": {} }
}`,
  )
  git_in(root, ['checkout', '-q', '-b', 'feature'])
  write(
    J(root, 'packages/ui/src/index.ts'),
    `export function helper() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'modify helper'])
  const config = turbo_config_for(root, turbo_projects(), 'main')
  const affected = find_affected(config).affectedProjects
  assert.ok(affected.includes('@repo/ui'), `@repo/ui was changed directly. Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('@repo/app'),
    `@repo/app imports helper() from @repo/ui. Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('@repo/tools'),
    `@repo/tools is unrelated and must NOT be affected — a non-global change must not trigger global invalidation. Got: ${JSON.stringify(affected)}`,
  )
})

/// Nx wins over Turbo for global-invalidation config too: with both nx.json
/// (namedInputs) and turbo.json (globalDependencies) present, only the Nx
/// patterns apply, matching the project-discovery precedence.
test('test_nx_named_inputs_win_over_turbo_global_dependencies', () => {
  const [_tmp, root] = setup_turbo_repo(
    'turbo.json',
    `{
  "globalDependencies": [".env"],
  "tasks": { "build": {} }
}`,
  )
  // nx.json declares a *different* global file, and Nx projects mirror the
  // package.json workspaces so the affected sets are comparable.
  write(
    J(root, 'nx.json'),
    `{
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "sharedGlobals"],
    "sharedGlobals": ["{workspaceRoot}/.nvmrc"]
  }
}`,
  )
  for (const pkg of ['ui', 'app', 'tools']) {
    write(J(root, `packages/${pkg}/project.json`), `{"name": "${pkg}", "sourceRoot": "packages/${pkg}/src"}`)
  }
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'add nx.json'])
  git_in(root, ['checkout', '-q', '-b', 'feature'])
  write(
    J(root, '.env'),
    `API_URL=https://other.test
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'change env'])
  const projects = discover_projects(root)
  const config = turbo_config_for(root, projects, 'main')
  const affected = find_affected(config).affectedProjects
  assert.ok(
    !affected.includes('tools'),
    `tools must NOT be affected: nx.json takes precedence and does not list .env in sharedGlobals, so turbo.json globalDependencies must be ignored. Got: ${JSON.stringify(affected)}`,
  )
  // Positive control: this test would pass vacuously if the Nx global-invalidation
  // path were silently broken (e.g. always resolving to `None`), since an empty
  // global-trigger set also means "tools" isn't affected. Prove the Nx path is
  // actually wired up by changing a file the Nx `sharedGlobals` DOES list
  // (`.nvmrc`) and confirming it DOES globally invalidate every project.
  write(
    J(root, '.nvmrc'),
    `20
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-q', '-m', 'bump node version'])
  const projects_after_nvmrc = discover_projects(root)
  const config_after_nvmrc = turbo_config_for(root, projects_after_nvmrc, 'main')
  const affected_after_nvmrc = find_affected(config_after_nvmrc).affectedProjects
  for (const project of ['ui', 'app', 'tools']) {
    assert.ok(
      affected_after_nvmrc.includes(project),
      `${project} MUST be affected: \`.nvmrc\` matches nx.json's sharedGlobals pattern, so the Nx global-invalidation path must mark every project affected. Got: ${JSON.stringify(affected_after_nvmrc)}`,
    )
  }
})

/// Consistency with the Nx dependency-manifest exemption (see
/// `test_dependency_manifest_in_shared_globals_does_not_globally_invalidate`):
/// a lockfile listed in turbo.json `globalDependencies` must NOT globally
/// invalidate when lockfile analysis is enabled — the lockfile analyzer computes
/// the real affected set instead.
test('test_turbo_dependency_manifest_in_global_dependencies_does_not_globally_invalidate', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  write(
    J(root, 'turbo.json'),
    `{
  "globalDependencies": ["package.json", "package-lock.json"],
  "tasks": { "build": {} }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add turbo.json with lockfile globalDependencies'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": { "dependencies": { "lib-a": "^1.0.0" } },
    "node_modules/lib-a": { "version": "2.0.0", "dependencies": { "lib-nested": "^1.0.0" } },
    "node_modules/lib-nested": { "version": "1.0.0" }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  let config = turbo_config_for(root, lockfile_projects(), 'main')
  config.lockfileStrategy = 'direct'
  const affected = find_affected(config).affectedProjects
  assert.ok(affected.includes('proj-a'), `proj-a imports lib-a and must be affected. Got: ${JSON.stringify(affected)}`)
  assert.ok(
    !affected.includes('proj-c'),
    `proj-c has no lib-a dependency and must NOT be affected — a lockfile listed in turbo.json globalDependencies must not globally invalidate. Got: ${JSON.stringify(affected)}`,
  )
})

/// The manifest exemption is gated on lockfile analysis actually running, for
/// Turbo exactly as for Nx: under `LockfileStrategy::None` a lockfile listed in
/// `globalDependencies` stays a global trigger (conservative fallback) instead
/// of silently dropping all -> 0.
test('test_turbo_lockfile_in_global_dependencies_with_none_strategy_still_globally_invalidates', () => {
  const [_tmp, root] = setup_lockfile_test_repo()
  write(
    J(root, 'turbo.json'),
    `{
  "globalDependencies": ["package.json", "package-lock.json"],
  "tasks": { "build": {} }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'add turbo.json with lockfile globalDependencies'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(root, 'package-lock.json'),
    `{
  "lockfileVersion": 3,
  "packages": {
    "": { "dependencies": { "lib-a": "^1.0.0" } },
    "node_modules/lib-a": { "version": "2.0.0", "dependencies": { "lib-nested": "^1.0.0" } },
    "node_modules/lib-nested": { "version": "1.0.0" }
  }
}`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'bump lib-a'])
  const config = turbo_config_for(root, lockfile_projects(), 'main')
  const affected = find_affected(config).affectedProjects
  for (const proj of ['proj-a', 'proj-b', 'proj-c']) {
    assert.ok(
      affected.includes(proj),
      `${proj} must be affected: with strategy=none there is no lockfile analysis, so a lockfile in turbo.json globalDependencies must globally invalidate. Got: ${JSON.stringify(affected)}`,
    )
  }
})
