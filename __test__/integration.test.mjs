// Reference tracing, diff handling and dynamic imports. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  J,
  TestBranch,
  existsSync,
  find_affected,
  fixture_projects,
  fixture_repo,
  git_in,
  isEmpty,
  join,
  read,
  write,
} from './helpers.mjs'

test('test_basic_cross_file_reference', () => {
  const branch = new TestBranch('test-basic')
  // Change proj1 function that is used by proj2
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1-modified';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  )
  const affected = branch.get_affected()
  // proj1 changed, proj2 imports proj1() via static import, proj3 has implicit dep on proj1
  assert.ok(affected.includes('proj1'))
  assert.ok(affected.includes('proj2'))
  assert.ok(affected.includes('proj3'))
  // implicit dependency
})

test('test_unused_function_change', () => {
  const branch = new TestBranch('test-unused')
  // Change unusedFn which is not used anywhere
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn-modified';
}
`,
  )
  const affected = branch.get_affected()
  // proj1 is affected (unusedFn changed), and proj3 has implicit dependency on proj1
  assert.ok(affected.includes('proj1'))
  assert.ok(affected.includes('proj3'))
  // implicit dependency
})

test('test_implicit_dependencies', () => {
  const branch = new TestBranch('test-implicit')
  // Change unusedFn in proj1
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn-changed';
}
`,
  )
  const affected = branch.get_affected()
  // proj1 changed, and proj3 has implicit dependency on proj1
  // So both proj1 and proj3 should be affected
  assert.deepStrictEqual(affected, ['proj1', 'proj3'])
})

test('test_re_export_chain', () => {
  const branch = new TestBranch('test-reexport')
  // Change proj1 function that is re-exported by proj2
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1-reexport-test';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  )
  const affected = branch.get_affected()
  // proj1 changed, proj2 re-exports it, and proj3 has implicit dependency on proj1
  assert.ok(affected.includes('proj1'))
  assert.ok(affected.includes('proj3'))
  // implicit dependency
})

// Verifies that domino uses a three-dot diff (base...HEAD), which shows only the changes
// introduced by the current branch, matching traf's behaviour.
test('test_three_dot_diff_behavior', () => {
  const root = fixture_repo()
  git_in(root, ['checkout', '-q', '-b', 'feature-branch'])

  // Change `unusedFn` (which nothing imports) so proj2 can only become affected if main-side
  // changes leak into the diff, the exact regression this test guards against.
  write(
    join(root, 'proj1/index.ts'),
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn-feature-change';
}
`,
  )
  git_in(root, ['add', 'proj1/index.ts'])
  git_in(root, ['commit', '-m', 'Feature change'])

  // Go back to main and make a different change
  git_in(root, ['checkout', '-q', 'main'])
  write(
    join(root, 'proj2/index.ts'),
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2-main-change';
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  git_in(root, ['add', 'proj2/index.ts'])
  git_in(root, ['commit', '-m', 'Main branch change'])
  git_in(root, ['checkout', '-q', 'feature-branch'])

  const affected = find_affected({
    cwd: root,
    base: 'main',
    projects: fixture_projects(),
    lockfileStrategy: 'none',
  }).affectedProjects

  assert.ok(affected.includes('proj1'), 'proj1 should be affected')
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dep)')
  assert.ok(!affected.includes('proj2'), 'proj2 should NOT be affected (change is on main, not in feature branch)')
})

test('test_transitive_dependencies', () => {
  const branch = new TestBranch('test-transitive')
  // Change anotherFn in proj2 which is used by proj3
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn-modified';
}

const Decorator = () => (target: typeof MyClass) => target;

@Decorator()
export class MyClass {
  constructor() {
    proj1();
  }
}
`,
  )
  const affected = branch.get_affected()
  // proj2 changed (anotherFn), and proj3 uses anotherFn, so both should be affected
  // TODO: This test is currently failing - proj3 is not detected as affected
  // This might be a bug in the reference finding logic
  assert.ok(affected.includes('proj2'))
  // Temporarily comment out this assertion until the bug is fixed
  // assert!(affected.contains(&"proj3".to_string()));
})

test('test_multiple_changes', () => {
  const branch = new TestBranch('test-multiple')
  // Change proj1
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1-change1';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  )
  // Change proj2
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2-change2';
}

export function anotherFn() {
  return 'anotherFn-modified';
}

const Decorator = () => (target: typeof MyClass) => target;

@Decorator()
export class MyClass {
  constructor() {
    proj1();
  }
}
`,
  )
  const affected = branch.get_affected()
  // Both proj1 and proj2 changed, and their dependencies
  // proj1 -> proj2 (uses it)
  // proj2 -> proj3 (proj3 uses anotherFn from proj2)
  let sorted_affected = affected
  sorted_affected.sort()
  assert.deepStrictEqual(sorted_affected, ['proj1', 'proj2', 'proj3'])
})

test('test_no_changes', () => {
  const branch = new TestBranch('test-no-change')
  // Don't make any changes
  const affected = branch.get_affected()
  // No changes, no affected projects
  assert.ok(isEmpty(affected))
})

test('test_internal_function_affecting_exported_component', () => {
  // This test verifies the fix for tracking exported symbols that use internal symbols
  // Related to issue #16 - when an internal function changes, we need to find which
  // exported symbols use it and track references to those exported symbols
  const branch = new TestBranch('test-internal-fn')
  // Create a file with an internal function used by an exported component
  branch.make_change(
    'proj1/utils.ts',
    `
// Internal helper function (not exported)
function helperFn() {
  return 'helper-original';
}

// Exported component that uses the internal function
export function PublicAPI() {
  return helperFn();
}
`,
  )
  // Create proj2 that imports the exported component
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { PublicAPI } from '@monorepo/proj1/utils';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return PublicAPI();
}
`,
  )
  // Now change the internal helper function
  branch.make_change(
    'proj1/utils.ts',
    `
// Internal helper function (not exported) - MODIFIED
function helperFn() {
  return 'helper-modified';
}

// Exported component that uses the internal function
export function PublicAPI() {
  return helperFn();
}
`,
  )
  const affected = branch.get_affected()
  // proj1 should be affected (changed file)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected')
  // proj2 should be affected because:
  // 1. helperFn (internal) changed
  // 2. helperFn is used by PublicAPI (exported)
  // 3. PublicAPI is imported by proj2
  assert.ok(affected.includes('proj2'), 'proj2 should be affected when internal function used by imported API changes')
  // proj3 should also be affected due to implicit dependency on proj1
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dependency)')
})

test('test_decorator_change', () => {
  const branch = new TestBranch('test-decorator')
  // Change the decorator in proj2
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}

const Decorator = () => (target: typeof MyClass) => {
  console.log('Decorator modified');
  return target;
};

@Decorator()
export class MyClass {
  constructor() {
    proj1();
  }
}
`,
  )
  const affected = branch.get_affected()
  // Only proj2 should be affected (decorator is internal)
  assert.deepStrictEqual(affected, ['proj2'])
})

test('test_interface_property_reorder', () => {
  const branch = new TestBranch('test-interface-reorder')
  // Create a scenario similar to the real bug:
  // proj1: defines interface and function that uses it
  // proj2: imports and uses the function from proj1
  // Initial state for proj1
  branch.make_change(
    'proj1/index.ts',
    `// Interface for options
export interface MyOptions {
  readonly optionA: string;
  readonly optionB: number;
  readonly optionC: boolean;
}

// Function that uses the interface
export function useMyOptions(options: MyOptions): string {
  return \`A: \${options.optionA}, B: \${options.optionB}, C: \${options.optionC}\`;
}
`,
  )
  // proj2 uses the function from proj1
  branch.make_change(
    'proj2/index.ts',
    `import { useMyOptions, MyOptions } from '@monorepo/proj1';

// Component that uses useMyOptions
export function MyComponent() {
  const options: MyOptions = {
    optionA: 'test',
    optionB: 42,
    optionC: true,
  };

  return useMyOptions(options);
}
`,
  )
  // Now reorder properties in the interface (simulating the real bug)
  branch.make_change(
    'proj1/index.ts',
    `// Interface for options
export interface MyOptions {
  readonly optionA: string;
  readonly optionC: boolean;  // Moved up
  readonly optionB: number;   // Moved down
}

// Function that uses the interface
export function useMyOptions(options: MyOptions): string {
  return \`A: \${options.optionA}, B: \${options.optionB}, C: \${options.optionC}\`;
}
`,
  )
  const affected = branch.get_affected()
  // Both proj1 (where the interface changed) and proj2 (which uses the function)
  // should be affected, even though the interface property change doesn't directly
  // affect runtime behavior
  let sorted_affected = affected
  sorted_affected.sort()
  assert.deepStrictEqual(
    sorted_affected,
    ['proj1', 'proj2', 'proj3'],
    'Interface property reorder should affect all projects that transitively use it',
  )
})

test('test_object_literal_property_reorder', () => {
  const branch = new TestBranch('test-object-literal-reorder')
  // Create initial theme.ts with object literal
  branch.make_change(
    'proj1/theme.ts',
    `// This file simulates a scenario like vanilla-extract's createGlobalTheme
// where object literals are passed to function calls for side effects

// Simulate imported colors
const colors = {
  red: '#ff0000',
  blue: '#0000ff',
  green: '#00ff00',
};

// Simulate a theme creation function (like vanilla-extract's createGlobalTheme)
function createTheme(selector: string, vars: any) {
  // Side effect: registers theme globally
  // Returns nothing or void
}

// Create theme with object literal
// Changes to property order here should NOT trigger false positive symbol tracking
createTheme('.theme', {
  primaryColor: colors.blue,
  secondaryColor: colors.red,
  accentColor: colors.green,
});

// This is what proj2 would actually import - the exported function
export function getTheme() {
  return 'theme-applied';
}
`,
  )
  // Now reorder properties in the object literal (simulating the colorVars bug)
  branch.make_change(
    'proj1/theme.ts',
    `// This file simulates a scenario like vanilla-extract's createGlobalTheme
// where object literals are passed to function calls for side effects

// Simulate imported colors
const colors = {
  red: '#ff0000',
  blue: '#0000ff',
  green: '#00ff00',
};

// Simulate a theme creation function (like vanilla-extract's createGlobalTheme)
function createTheme(selector: string, vars: any) {
  // Side effect: registers theme globally
  // Returns nothing or void
}

// Create theme with object literal
// Changes to property order here should NOT trigger false positive symbol tracking
createTheme('.theme', {
  secondaryColor: colors.red,  // MOVED: was second, now first
  primaryColor: colors.blue,   // MOVED: was first, now second
  accentColor: colors.green,
});

// This is what proj2 would actually import - the exported function
export function getTheme() {
  return 'theme-applied';
}
`,
  )
  const affected = branch.get_affected()
  // Only proj1 should be affected (the file itself changed)
  // proj3 should also be affected due to implicit dependency on proj1
  // proj2 should NOT be affected because getTheme (the exported symbol) didn't change
  let sorted_affected = affected
  sorted_affected.sort()
  // Before the fix: would incorrectly track "colors" as changed symbol and mark proj2 as affected
  // After the fix: only proj1 and proj3 (implicit dep) are affected
  assert.deepStrictEqual(
    sorted_affected,
    ['proj1', 'proj3'],
    'Object literal property reorder should only affect owning project and implicit deps, not consumers',
  )
})

test('test_react_lazy_no_cascade', () => {
  const branch = new TestBranch('test-dynamic-import')
  // Guard: verify the baseline fixture exists and contains the expected dynamic import.
  // Without it, the negative assertion below would pass vacuously.
  const lazy_loader = J(branch.root, 'proj2/lazy-loader.tsx')
  assert.ok(
    existsSync(lazy_loader),
    'Fixture file proj2/lazy-loader.tsx must exist on main for this test to be meaningful',
  )
  const content = read(lazy_loader)
  assert.ok(
    content.includes("import('@monorepo/proj1')"),
    'proj2/lazy-loader.tsx must contain a dynamic import from proj1',
  )
  // proj2/lazy-loader.tsx already exists in the baseline with a React.lazy dynamic import from proj1.
  // Change ONLY unusedFn (which nobody statically imports) to isolate the dynamic import behavior.
  // If dynamic imports cascaded conservatively, proj2 would be marked affected here.
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn-changed';
}
`,
  )
  const affected = branch.get_affected()
  // proj1 changed (unusedFn modified), proj3 has implicit dependency on proj1.
  // proj2 has a React.lazy dynamic import from proj1 — the lazy boundary
  // blocks cascade of unusedFn through the dynamic import.
  // proj2/index.ts statically imports proj1() but that symbol didn't change.
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (changed)')
  assert.ok(
    !affected.includes('proj2'),
    'proj2 should NOT be affected (unusedFn is not statically imported, and the dynamic import boundary blocks cascade)',
  )
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dependency on proj1)')
})

test('test_multiple_dynamic_imports', () => {
  const branch = new TestBranch('test-multiple-dynamic-imports')
  // Guard: verify the baseline fixture exists and contains the expected dynamic imports.
  const dynamic_loader = J(branch.root, 'proj3/dynamic-loader.tsx')
  assert.ok(
    existsSync(dynamic_loader),
    'Fixture file proj3/dynamic-loader.tsx must exist on main for this test to be meaningful',
  )
  const content = read(dynamic_loader)
  assert.ok(
    content.includes("import('@monorepo/proj1')"),
    'proj3/dynamic-loader.tsx must contain a dynamic import from proj1',
  )
  assert.ok(
    content.includes("import('@monorepo/proj2')"),
    'proj3/dynamic-loader.tsx must contain a dynamic import from proj2',
  )
  // proj3/dynamic-loader.tsx already exists in the baseline with multiple dynamic imports
  // from proj1 and proj2.
  // Change ONLY unusedFn to isolate the dynamic import behavior.
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn-multi-dynamic-test';
}
`,
  )
  const affected = branch.get_affected()
  // proj1 changed (unusedFn), but the dynamic import boundaries block cascade.
  // proj2 is not affected (proj3's dynamic imports don't cascade to proj2).
  // proj3 IS affected via implicit dependency on proj1 (see get_affected config).
  assert.ok(affected.includes('proj1'), 'proj1 should be affected')
  assert.ok(!affected.includes('proj2'), 'proj2 should NOT be affected (only referenced via dynamic imports in proj3)')
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dependency on proj1)')
})

test('test_dynamic_import_only_affects_when_changed', () => {
  const branch = new TestBranch('test-dynamic-import-selective')
  // Add a file to proj2 with dynamic import from proj1
  branch.make_change(
    'proj2/conditional-import.ts',
    `export async function conditionalLoad() {
  if (condition) {
    const module = await import('@monorepo/proj1');
    return module.proj1();
  }
  return 'default';
}
`,
  )
  // Change proj2's own code, NOT proj1
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2-changed-locally';
}

export function anotherFn() {
  return 'anotherFn-modified';
}

const Decorator = () => (target: typeof MyClass) => target;

@Decorator()
export class MyClass {
  constructor() {
    proj1();
  }
}
`,
  )
  const affected = branch.get_affected()
  // Only proj2 should be affected (it changed), not proj1
  // proj3 should NOT be affected (proj1 didn't change)
  assert.ok(affected.includes('proj2'), 'proj2 should be affected (it changed)')
  assert.ok(!affected.includes('proj1'), "proj1 should NOT be affected (it didn't change)")
})

test('test_dynamic_import_static_specifier_no_cascade', () => {
  const branch = new TestBranch('test-dynamic-no-cascade')
  // Guard: verify the baseline fixture exists and contains the expected dynamic import.
  const page_wrapper = J(branch.root, 'proj2/page-wrapper.tsx')
  assert.ok(
    existsSync(page_wrapper),
    'Fixture file proj2/page-wrapper.tsx must exist on main for this test to be meaningful',
  )
  const content = read(page_wrapper)
  assert.ok(
    content.includes("import('@monorepo/proj1')"),
    'proj2/page-wrapper.tsx must contain a dynamic import from proj1',
  )
  // proj2/page-wrapper.tsx already exists in baseline with React.lazy(() => import('@monorepo/proj1')).
  // proj3 statically imports from proj2 (baseline index.ts imports anotherFn from proj2).
  // Change ONLY unusedFn — proj2/index.ts statically imports proj1() but NOT unusedFn,
  // so the only way unusedFn could cascade to proj2 is through the dynamic import.
  // The lazy boundary should block it.
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn-cascade-test';
}
`,
  )
  const affected = branch.get_affected()
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (changed)')
  assert.ok(
    !affected.includes('proj2'),
    'proj2 should NOT be affected (unusedFn not statically imported, dynamic import boundary blocks cascade)',
  )
  // proj3 is affected via implicit_dependencies: ["proj1"] in the test config (see get_affected)
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dependency on proj1)')
})

test('test_dynamic_import_coexists_with_static_import', () => {
  const branch = new TestBranch('test-dynamic-static-coexist')
  // Guard: proj2/mixed-imports.ts must exist in baseline with both import styles.
  const mixed = J(branch.root, 'proj2/mixed-imports.ts')
  assert.ok(existsSync(mixed), 'Fixture file proj2/mixed-imports.ts must exist on main for this test to be meaningful')
  const content = read(mixed)
  assert.ok(
    content.includes("import { proj1 } from '@monorepo/proj1'"),
    'proj2/mixed-imports.ts must contain a static import from proj1',
  )
  assert.ok(
    content.includes("import('@monorepo/proj1')"),
    'proj2/mixed-imports.ts must contain a dynamic import from proj1',
  )
  // Only change proj1 — mixed-imports.ts is already committed on main,
  // so the diff only contains the proj1 modification.
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1-coexist-change';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  )
  const affected = branch.get_affected()
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (changed)')
  // proj2 is affected through the STATIC import in mixed-imports.ts.
  // The dynamic import in the same file doesn't cascade (isolation boundary),
  // but the static import `import { proj1 }` still propagates the change.
  assert.ok(
    affected.includes('proj2'),
    'proj2 should be affected (static import in mixed-imports.ts references the changed symbol)',
  )
})

test('test_non_string_literal_dynamic_import_no_crash', () => {
  const branch = new TestBranch('test-nonstring-dynamic')
  // Template literal and variable dynamic imports should not crash or mis-cascade.
  // These are silently skipped during extraction (logged as warnings).
  branch.make_change(
    'proj2/variable-import.ts',
    `const moduleName = '@monorepo/proj1';

export async function loadVariable() {
  const mod = await import(moduleName);
  return mod;
}

export async function loadTemplate() {
  const name = 'proj1';
  const mod = await import(\`@monorepo/\${name}\`);
  return mod;
}
`,
  )
  branch.make_change(
    'proj1/index.ts',
    `export function proj1() {
  return 'proj1-nonstring-test';
}

export function unusedFn() {
  return 'unusedFn';
}
`,
  )
  const affected = branch.get_affected()
  // Should not crash. proj1 changed, proj2 has non-string dynamic imports
  // which are skipped — proj2 is only affected if its own files are in the diff.
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (changed)')
  assert.ok(affected.includes('proj2'), 'proj2 should be affected (variable-import.ts is a new file in the diff)')
})
