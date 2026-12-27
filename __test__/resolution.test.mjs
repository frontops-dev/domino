// Module resolution across projects. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { J, find_affected, git_in, mkdirp, names, tempdir, write } from './helpers.mjs'

/// Integration test: `.js`-extension imports resolve to `.ts`/`.tsx` files.
///
/// Creates a self-contained temp monorepo where `app` imports from `lib` using
/// `.js` extensions (the common ESM-in-TypeScript pattern). Verifies that when
/// a function in `lib` is changed, `app` is correctly detected as affected.
test('test_js_to_ts_extension_resolution', () => {
  const tmp = tempdir()
  // Canonicalize to resolve symlinks (e.g. /var -> /private/var on macOS),
  // ensuring path consistency with the resolver's canonicalized output.
  const root = tmp
  // -- scaffold monorepo ------------------------------------------------
  // lib/src/utils.ts  — the source file
  // app/src/index.ts  — imports from lib using .js extensions
  const lib_src = J(root, 'lib/src')
  const app_src = J(root, 'app/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  write(
    J(lib_src, 'utils.ts'),
    `export function helper() {
  return 'original';
}
`,
  )
  write(
    J(lib_src, 'Component.tsx'),
    `export const Component = () => null;
`,
  )
  // app imports with .js extensions (ESM convention)
  write(
    J(app_src, 'index.ts'),
    `import { helper } from '../../lib/src/utils.js';
import { Component } from '../../lib/src/Component.js';

export function main() {
  helper();
  return Component;
}
`,
  )
  // minimal package.json files so the resolver doesn't complain
  write(J(root, 'lib/package.json'), '{"name": "@test/lib", "version": "0.0.0"}')
  write(J(root, 'app/package.json'), '{"name": "@test/app", "version": "0.0.0"}')
  // -- init git repo & baseline commit -----------------------------------
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // -- create feature branch with a change in lib ------------------------
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'utils.ts'),
    `export function helper() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify helper'])
  // -- run find_affected -------------------------------------------------
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      { name: 'lib', root: 'lib', sourceRoot: 'lib', implicitDependencies: [], configDependencies: [], targets: [] },
      { name: 'app', root: 'app', sourceRoot: 'app', implicitDependencies: [], configDependencies: [], targets: [] },
    ],
    lockfileStrategy: 'none',
  }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('lib'), `lib should be affected (file was changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('app'),
    `app should be affected (imports lib/src/utils.ts via .js extension). Got: ${JSON.stringify(affected)}`,
  )
})

test('test_jsx_to_tsx_extension_resolution', () => {
  const tmp = tempdir()
  const root = tmp
  // lib/src/Widget.tsx — the source file (TSX)
  // app/src/index.ts  — imports Widget using .jsx extension
  const lib_src = J(root, 'lib/src')
  const app_src = J(root, 'app/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  write(
    J(lib_src, 'Widget.tsx'),
    `export const Widget = () => null;
`,
  )
  // app imports with .jsx extension (should resolve to .tsx)
  write(
    J(app_src, 'index.ts'),
    `import { Widget } from '../../lib/src/Widget.jsx';

export function main() {
  return Widget;
}
`,
  )
  write(J(root, 'lib/package.json'), '{"name": "@test/lib", "version": "0.0.0"}')
  write(J(root, 'app/package.json'), '{"name": "@test/app", "version": "0.0.0"}')
  // -- init git repo & baseline commit -----------------------------------
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // -- create feature branch with a change in lib ------------------------
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'Widget.tsx'),
    `export const Widget = () => <div>modified</div>;
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify Widget'])
  // -- run find_affected -------------------------------------------------
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      { name: 'lib', root: 'lib', sourceRoot: 'lib', implicitDependencies: [], configDependencies: [], targets: [] },
      { name: 'app', root: 'app', sourceRoot: 'app', implicitDependencies: [], configDependencies: [], targets: [] },
    ],
    lockfileStrategy: 'none',
  }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('lib'), `lib should be affected (file was changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('app'),
    `app should be affected (imports lib/src/Widget.tsx via .jsx extension). Got: ${JSON.stringify(affected)}`,
  )
})

/// Integration test: bare package specifiers with `.js` extensions exercise
/// the `extension_alias` config in `oxc_resolver` (not just `simple_resolve_relative`).
///
/// Creates a temp monorepo where `app` imports from `@test/lib` (a bare specifier)
/// using `.js` extensions. The resolver alias maps `@test/lib` → `lib/src`, and
/// `extension_alias` remaps `.js` → `.ts`/`.tsx`/`.js`.
test('test_bare_specifier_js_extension_alias', () => {
  const tmp = tempdir()
  const root = tmp
  // -- scaffold monorepo ------------------------------------------------
  const lib_src = J(root, 'lib/src')
  const app_src = J(root, 'app/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  write(
    J(lib_src, 'utils.ts'),
    `export function helper() {
  return 'original';
}
`,
  )
  write(
    J(lib_src, 'Component.tsx'),
    `export const Component = () => null;
`,
  )
  // app imports via bare specifier with .js extensions (exercises extension_alias)
  write(
    J(app_src, 'index.ts'),
    `import { helper } from '@test/lib/utils.js';
import { Component } from '@test/lib/Component.js';

export function main() {
  helper();
  return Component;
}
`,
  )
  // package.json files
  write(J(root, 'lib/package.json'), '{"name": "@test/lib", "version": "0.0.0"}')
  write(J(root, 'app/package.json'), '{"name": "@test/app", "version": "0.0.0"}')
  // -- init git repo & baseline commit -----------------------------------
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // -- create feature branch with a change in lib ------------------------
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'utils.ts'),
    `export function helper() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify helper'])
  // -- run find_affected -------------------------------------------------
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: '@test/lib',
        root: 'lib',
        sourceRoot: 'lib',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: '@test/app',
        root: 'app',
        sourceRoot: 'app',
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
    affected.includes('@test/lib'),
    `lib should be affected (file was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('@test/app'),
    `app should be affected (imports via bare specifier @test/lib/utils.js with extension_alias). Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test: Nx project names that differ from npm package names / tsconfig
/// path aliases must still be resolved as workspace-internal imports.
///
/// Reproduces the scenario where:
///   - Nx project name = `my-lib`  (from project.json)
///   - tsconfig path alias = `@scope/my-lib`  (from tsconfig.base.json)
///   - Consumer imports via `@scope/my-lib`
///
/// Before the fix, `is_workspace_specifier` only checked project names, so
/// `@scope/my-lib` was classified as external and silently dropped from the
/// import index — breaking cross-project affected detection.
test('test_tsconfig_path_alias_differs_from_project_name', () => {
  const tmp = tempdir()
  const root = tmp
  // -- scaffold monorepo ------------------------------------------------
  const lib_src = J(root, 'libs/my-lib/src')
  const app_src = J(root, 'apps/my-app/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  write(
    J(lib_src, 'index.ts'),
    `export { helper } from './utils';
`,
  )
  write(
    J(lib_src, 'utils.ts'),
    `export function helper() {
  return 'original';
}
`,
  )
  write(
    J(app_src, 'main.ts'),
    `import { helper } from '@scope/my-lib';

export function run() {
  return helper();
}
`,
  )
  // tsconfig.base.json with path alias that differs from project name
  write(
    J(root, 'tsconfig.base.json'),
    `{
  "compilerOptions": {
    "paths": {
      "@scope/my-lib": ["libs/my-lib/src/index.ts"]
    }
  }
}`,
  )
  // -- init git repo & baseline commit -----------------------------------
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // -- create feature branch with a change in lib ------------------------
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'utils.ts'),
    `export function helper() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify helper'])
  // -- run find_affected -------------------------------------------------
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'my-lib',
        root: 'libs/my-lib/src',
        sourceRoot: 'libs/my-lib/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'my-app',
        root: 'apps/my-app/src',
        sourceRoot: 'apps/my-app/src',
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
    affected.includes('my-lib'),
    `my-lib should be affected (file was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('my-app'),
    `my-app should be affected (imports via tsconfig path alias @scope/my-lib that differs from project name my-lib). Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test: an Nx project imported by its package.json name, including
/// a subpath, is still a workspace import when that name is not a tsconfig path.
///
///   - project.json name = `my-lib`
///   - package.json name = `@scope/my-lib`
///   - consumer imports `@scope/my-lib/widget`
///
/// No tsconfig path covers that specifier. Before the fix it was classified as
/// an external package and the consumer was never marked affected.
test('test_package_json_name_differs_from_nx_project_name', () => {
  const tmp = tempdir()
  const root = tmp
  const lib_src = J(root, 'libs/feature/src')
  const app_src = J(root, 'apps/web/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  write(J(root, 'libs/feature/package.json'), '{ "name": "@scope/my-lib" }')
  write(
    J(lib_src, 'widget.ts'),
    `export function widget() {
  return 'original';
}
`,
  )
  write(
    J(app_src, 'main.ts'),
    `import { widget } from '@scope/my-lib/widget';

export function run() {
  return widget();
}
`,
  )
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'widget.ts'),
    `export function widget() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify widget'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'my-lib',
        root: 'libs/feature',
        sourceRoot: 'libs/feature/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'my-app',
        root: 'apps/web',
        sourceRoot: 'apps/web/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
    ],
    lockfileStrategy: 'none',
  }
  const result = find_affected(config)
  const affected = result.affectedProjects
  assert.ok(affected.includes('my-lib'), `lib should be affected (file was changed). Got: ${JSON.stringify(affected)}`)
  assert.ok(
    affected.includes('my-app'),
    `app should be affected via package subpath @scope/my-lib/widget. Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test: `.mts` files must be treated as first-class source files, not assets.
///
/// Reproduces a strict-ESM monorepo scenario where a shared library exposes a `.mts`
/// module. Before the fix, `.mts` was not in `SOURCE_EXTENSIONS`, so the file was
/// classified as an "asset" — its owning project (`proj-a`) was still marked affected
/// via the asset-fallback path, but its exports were never traced through the import
/// index, so downstream consumers (`proj-b`) were silently missed.
///
/// Note: `proj-b`'s import is deliberately extension-less; this relies on domino's
/// deliberately-permissive extension-less resolution — real TypeScript under
/// `node16`/`nodenext` module resolution would require the explicit `.mts` extension.
test('test_mts_source_file_traced_across_projects', () => {
  const tmp = tempdir()
  const root = tmp
  const proj_a_src = J(root, 'proj-a/src')
  const proj_b_src = J(root, 'proj-b/src')
  const proj_c_src = J(root, 'proj-c/src')
  mkdirp(proj_a_src)
  mkdirp(proj_b_src)
  mkdirp(proj_c_src)
  write(
    J(proj_a_src, 'utils.mts'),
    `export function computeValue(): number {
  return 1;
}
`,
  )
  // Deliberately extension-less: proj-b's source text never contains the literal
  // string "utils.mts", so the naive filename-text asset-reference fallback (which
  // greps quoted strings for the changed file's basename) cannot find this consumer.
  // Only proper source-file symbol tracing (which requires utils.mts to be scanned
  // into the semantic analyzer and resolved via the extensions probing list) can.
  write(
    J(proj_b_src, 'index.ts'),
    `import { computeValue } from '../../proj-a/src/utils';

export function run() {
  return computeValue();
}
`,
  )
  write(
    J(proj_c_src, 'index.ts'),
    `export function unrelated() {
  return 'unrelated';
}
`,
  )
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(proj_a_src, 'utils.mts'),
    `export function computeValue(): number {
  return 2;
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify computeValue'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'proj-a',
        root: 'proj-a',
        sourceRoot: 'proj-a/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj-b',
        root: 'proj-b',
        sourceRoot: 'proj-b/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj-c',
        root: 'proj-c',
        sourceRoot: 'proj-c/src',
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
    affected.includes('proj-a'),
    `proj-a should be affected (utils.mts was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('proj-b'),
    `proj-b should be affected (imports computeValue from proj-a's utils.mts, which must be traced as a source file, not dropped as an asset). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('proj-c'),
    `proj-c is unrelated and must NOT be affected. Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression/characterization test for batching multiple changed assets in a
/// single diff: each asset's references must still be attributed to the
/// correct project, and unrelated projects must not be falsely marked
/// affected.
///
/// Reproduces a PR that changes several unrelated assets at once:
/// - `icon1.svg` is referenced only by `proj-a`
/// - `icon2.svg` is referenced only by `proj-b`
/// - `icon3.svg` is referenced by nobody
///
/// `proj-c` doesn't reference (or own) any of them and must stay unaffected.
test('test_batch_asset_scan_attributes_references_per_project', () => {
  const tmp = tempdir()
  const root = tmp
  // -- scaffold monorepo ------------------------------------------------
  const assets_dir = J(root, 'assets')
  const proj_a_src = J(root, 'proj-a/src')
  const proj_b_src = J(root, 'proj-b/src')
  const proj_c_src = J(root, 'proj-c/src')
  mkdirp(assets_dir)
  mkdirp(proj_a_src)
  mkdirp(proj_b_src)
  mkdirp(proj_c_src)
  // Assets live outside any project root, so being "affected" here can only
  // come from the reference scan, not from direct ownership.
  write(J(assets_dir, 'icon1.svg'), '<svg>one</svg>')
  write(J(assets_dir, 'icon2.svg'), '<svg>two</svg>')
  write(J(assets_dir, 'icon3.svg'), '<svg>three</svg>')
  // unreferenced
  // proj-a references icon1.svg only
  write(
    J(proj_a_src, 'widget.ts'),
    `import icon1 from '../../assets/icon1.svg';

export function Widget() {
  return icon1;
}
`,
  )
  // proj-b references icon2.svg only
  write(
    J(proj_b_src, 'panel.ts'),
    `import icon2 from '../../assets/icon2.svg';

export function Panel() {
  return icon2;
}
`,
  )
  // proj-c references no asset at all
  write(
    J(proj_c_src, 'other.ts'),
    `export function Other() {
  return 'no asset references here';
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
  // -- create feature branch that changes ALL three assets in one commit --
  git_in(root, ['checkout', '-b', 'feature'])
  write(J(assets_dir, 'icon1.svg'), '<svg>one-updated</svg>')
  write(J(assets_dir, 'icon2.svg'), '<svg>two-updated</svg>')
  write(J(assets_dir, 'icon3.svg'), '<svg>three-updated</svg>')
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'update icons'])
  // -- run find_affected --------------------------------------------------
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'proj-a',
        root: 'proj-a/src',
        sourceRoot: 'proj-a/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj-b',
        root: 'proj-b/src',
        sourceRoot: 'proj-b/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj-c',
        root: 'proj-c/src',
        sourceRoot: 'proj-c/src',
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
    affected.includes('proj-a'),
    `proj-a should be affected (references changed icon1.svg). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('proj-b'),
    `proj-b should be affected (references changed icon2.svg). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('proj-c'),
    `proj-c should NOT be affected (references no changed asset). Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test: `.mjs` files must be treated as first-class source files, not assets.
///
/// Same shape as [`test_mts_source_file_traced_across_projects`] but for plain
/// JavaScript ESM modules (`.mjs`), common in dual-package (ESM+CJS) libraries.
///
/// Note: `proj-b`'s import is deliberately extension-less; this relies on domino's
/// deliberately-permissive extension-less resolution — real TypeScript under
/// `node16`/`nodenext` module resolution would require the explicit `.mjs` extension.
test('test_mjs_source_file_traced_across_projects', () => {
  const tmp = tempdir()
  const root = tmp
  const proj_a_src = J(root, 'proj-a/src')
  const proj_b_src = J(root, 'proj-b/src')
  const proj_c_src = J(root, 'proj-c/src')
  mkdirp(proj_a_src)
  mkdirp(proj_b_src)
  mkdirp(proj_c_src)
  write(
    J(proj_a_src, 'utils.mjs'),
    `export function computeValue() {
  return 1;
}
`,
  )
  // Deliberately extension-less: see the .mts variant of this test for why this
  // avoids the naive filename-text asset-reference fallback.
  write(
    J(proj_b_src, 'index.js'),
    `import { computeValue } from '../../proj-a/src/utils';

export function run() {
  return computeValue();
}
`,
  )
  write(
    J(proj_c_src, 'index.js'),
    `export function unrelated() {
  return 'unrelated';
}
`,
  )
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(proj_a_src, 'utils.mjs'),
    `export function computeValue() {
  return 2;
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify computeValue'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'proj-a',
        root: 'proj-a',
        sourceRoot: 'proj-a/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj-b',
        root: 'proj-b',
        sourceRoot: 'proj-b/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'proj-c',
        root: 'proj-c',
        sourceRoot: 'proj-c/src',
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
    affected.includes('proj-a'),
    `proj-a should be affected (utils.mjs was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('proj-b'),
    `proj-b should be affected (imports computeValue from proj-a's utils.mjs, which must be traced as a source file, not dropped as an asset). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('proj-c'),
    `proj-c is unrelated and must NOT be affected. Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test: relative imports using the TypeScript "import with output extension"
/// convention (`./utils.mjs` on disk as `utils.mts`) must resolve via `extension_alias`,
/// mirroring the existing `.js` -> `.ts` alias.
test('test_mjs_import_resolves_to_mts_source', () => {
  const tmp = tempdir()
  const root = tmp
  const lib_src = J(root, 'lib/src')
  const app_src = J(root, 'app/src')
  const other_src = J(root, 'other/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  mkdirp(other_src)
  write(
    J(lib_src, 'utils.mts'),
    `export function helper(): string {
  return 'original';
}
`,
  )
  // app imports with the .mjs (output) extension while the source on disk is .mts
  write(
    J(app_src, 'index.mts'),
    `import { helper } from '../../lib/src/utils.mjs';

export function main() {
  return helper();
}
`,
  )
  write(
    J(other_src, 'index.mts'),
    `export function unrelated() {
  return 'unrelated';
}
`,
  )
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'utils.mts'),
    `export function helper(): string {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify helper'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'lib',
        root: 'lib',
        sourceRoot: 'lib/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'app',
        root: 'app',
        sourceRoot: 'app/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'other',
        root: 'other',
        sourceRoot: 'other/src',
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
    affected.includes('lib'),
    `lib should be affected (utils.mts was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('app'),
    `app should be affected (imports lib/src/utils.mts via .mjs output-extension import, which requires extension_alias to resolve). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('other'),
    `other is unrelated and must NOT be affected. Got: ${JSON.stringify(affected)}`,
  )
})

/// Regression test: relative imports using the TypeScript "import with output extension"
/// convention (`./helper.cjs` on disk as `helper.cts`) must resolve via `extension_alias`,
/// mirroring [`test_mjs_import_resolves_to_mts_source`] but for the CJS side of the alias.
test('test_cjs_import_resolves_to_cts_source', () => {
  const tmp = tempdir()
  const root = tmp
  const lib_src = J(root, 'lib/src')
  const app_src = J(root, 'app/src')
  const other_src = J(root, 'other/src')
  mkdirp(lib_src)
  mkdirp(app_src)
  mkdirp(other_src)
  write(
    J(lib_src, 'helper.cts'),
    `export function helper(): string {
  return 'original';
}
`,
  )
  // app imports with the .cjs (output) extension while the source on disk is .cts
  write(
    J(app_src, 'index.cts'),
    `import { helper } from '../../lib/src/helper.cjs';

export function main() {
  return helper();
}
`,
  )
  write(
    J(other_src, 'index.cts'),
    `export function unrelated() {
  return 'unrelated';
}
`,
  )
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(lib_src, 'helper.cts'),
    `export function helper(): string {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify helper'])
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'lib',
        root: 'lib',
        sourceRoot: 'lib/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'app',
        root: 'app',
        sourceRoot: 'app/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'other',
        root: 'other',
        sourceRoot: 'other/src',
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
    affected.includes('lib'),
    `lib should be affected (helper.cts was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('app'),
    `app should be affected (imports lib/src/helper.cts via .cjs output-extension import, which requires extension_alias to resolve). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    !affected.includes('other'),
    `other is unrelated and must NOT be affected. Got: ${JSON.stringify(affected)}`,
  )
})

/// Integration test: multiple projects sharing the same sourceRoot are all reported as affected.
///
/// This tests the scenario described in issue #38 where variant builds (e.g., MV2 vs MV3)
/// point to the same source directory but only one was reported as affected.
test('test_shared_source_root_all_projects_affected', () => {
  const tmp = tempdir()
  const root = tmp
  // Create project structure with shared sourceRoot
  const shared_src = J(J(J(root, 'projects'), 'app-desktop'), 'src')
  mkdirp(shared_src)
  // Create a source file
  write(
    J(shared_src, 'main.ts'),
    `export function bootstrap() {
  return 'hello';
}
`,
  )
  // Init git repo
  git_in(root, ['init'])
  git_in(root, ['config', 'user.email', 'test@test.com'])
  git_in(root, ['config', 'user.name', 'Test'])
  git_in(root, ['branch', '-M', 'main'])
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'initial'])
  // Create feature branch with a change
  git_in(root, ['checkout', '-b', 'feature'])
  write(
    J(shared_src, 'main.ts'),
    `export function bootstrap() {
  return 'modified';
}
`,
  )
  git_in(root, ['add', '.'])
  git_in(root, ['commit', '-m', 'modify bootstrap'])
  // Run find_affected with two projects sharing the same sourceRoot
  const config = {
    cwd: root,
    base: 'main',
    projects: [
      {
        name: 'app-desktop',
        root: 'projects/app-desktop/src',
        sourceRoot: 'projects/app-desktop/src',
        implicitDependencies: [],
        configDependencies: [],
        targets: [],
      },
      {
        name: 'app-desktop-mv3',
        root: 'projects/app-desktop/src',
        sourceRoot: 'projects/app-desktop/src',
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
    affected.includes('app-desktop'),
    `app-desktop should be affected (file was changed). Got: ${JSON.stringify(affected)}`,
  )
  assert.ok(
    affected.includes('app-desktop-mv3'),
    `app-desktop-mv3 should be affected (shares sourceRoot with app-desktop). Got: ${JSON.stringify(affected)}`,
  )
})
