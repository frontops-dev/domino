// Assets, uncommitted changes and renames. Ported from the former tests/integration_test.rs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { J, TestBranch, isEmpty, read, try_git, write } from './helpers.mjs'

// ============================================================================
// ASSET DETECTION TESTS
// These tests verify that non-source file changes (HTML, CSS, JSON, etc.)
// are properly detected and propagate to projects that reference them.
// ============================================================================
test('test_html_template_change_affects_angular_component', () => {
  const branch = new TestBranch('test-html-template')
  // Create an Angular-style component with templateUrl
  branch.make_change(
    'proj1/hero.component.ts',
    `import { Component } from '@angular/core';

@Component({
  selector: 'app-hero',
  templateUrl: './hero.component.html',
  styleUrls: ['./hero.component.css'],
})
export class HeroComponent {
  title = 'Hero Section';
}
`,
  )
  // Create the template file
  branch.make_change('proj1/hero.component.html', '<h1>{{ title }}</h1>')
  // Create the style file
  branch.make_change('proj1/hero.component.css', '.hero { color: red; }')
  // Create proj2 that imports HeroComponent
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { HeroComponent } from '@monorepo/proj1/hero.component';

export { proj1 } from '@monorepo/proj1';
export { HeroComponent } from '@monorepo/proj1/hero.component';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Now change ONLY the HTML template
  branch.make_change('proj1/hero.component.html', '<h1 class="large">{{ title }}</h1>')
  const affected = branch.get_affected()
  // proj1 should be affected (template changed, component references it)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (html template changed)')
  // proj2 should be affected (imports HeroComponent which uses the template)
  assert.ok(affected.includes('proj2'), 'proj2 should be affected (imports component using the template)')
  // proj3 should be affected (implicit dependency on proj1)
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dependency on proj1)')
})

test('test_css_stylesheet_change_affects_importing_file', () => {
  const branch = new TestBranch('test-css-change')
  // Create a CSS file
  branch.make_change(
    'proj1/styles.css',
    `.button {
  background-color: blue;
  padding: 10px;
}
`,
  )
  // Create a TS file that imports the CSS
  branch.make_change(
    'proj1/button.ts',
    `import './styles.css';

export function renderButton() {
  return '<button class="button">Click me</button>';
}
`,
  )
  // proj2 imports renderButton
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { renderButton } from '@monorepo/proj1/button';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return renderButton();
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Now change ONLY the CSS file
  branch.make_change(
    'proj1/styles.css',
    `.button {
  background-color: red;
  padding: 12px;
}
`,
  )
  const affected = branch.get_affected()
  // proj1 should be affected (CSS changed, button.ts imports it)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (css file changed)')
  // proj2 should be affected (imports renderButton which uses the CSS)
  assert.ok(affected.includes('proj2'), 'proj2 should be affected (imports function from file using the CSS)')
})

test('test_json_config_change_affects_importing_file', () => {
  const branch = new TestBranch('test-json-config')
  // Create a JSON config file
  branch.make_change(
    'proj1/config.json',
    `{
  "apiUrl": "https://api.example.com",
  "timeout": 5000
}
`,
  )
  // Create a TS file that imports the JSON config
  branch.make_change(
    'proj1/api.ts',
    `import config from './config.json';

export function getApiUrl() {
  return config.apiUrl;
}

export function getTimeout() {
  return config.timeout;
}
`,
  )
  // proj2 imports getApiUrl
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { getApiUrl } from '@monorepo/proj1/api';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return getApiUrl();
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Now change ONLY the JSON config
  branch.make_change(
    'proj1/config.json',
    `{
  "apiUrl": "https://api.example.com/v2",
  "timeout": 10000
}
`,
  )
  const affected = branch.get_affected()
  // proj1 should be affected (JSON changed, api.ts imports it)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (json config changed)')
  // proj2 should be affected (imports getApiUrl which uses the JSON)
  assert.ok(affected.includes('proj2'), 'proj2 should be affected (imports function from file using the JSON)')
})

test('test_unreferenced_asset_only_affects_owning_project', () => {
  const branch = new TestBranch('test-unreferenced-asset')
  // Create an asset file that's not referenced anywhere
  branch.make_change('proj1/unused-logo.png', 'fake-png-binary-data')
  const affected = branch.get_affected()
  // Only proj1 should be affected (file is in its source root)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (owns the file)')
  // proj2 should NOT be affected (doesn't reference the asset)
  assert.ok(!affected.includes('proj2'), "proj2 should NOT be affected (doesn't reference the asset)")
  // proj3 should be affected due to implicit dependency on proj1
  assert.ok(affected.includes('proj3'), 'proj3 should be affected (implicit dependency on proj1)')
})

test('test_asset_outside_projects_is_ignored', () => {
  const branch = new TestBranch('test-asset-outside')
  // Create an asset file outside any project
  branch.make_change('shared-assets/logo.svg', '<svg>test</svg>')
  const affected = branch.get_affected()
  // No projects should be affected (file is not in any project's source root)
  assert.ok(isEmpty(affected), 'No projects should be affected when asset is outside all project roots')
})

test('test_uncommitted_source_file_change_is_detected', () => {
  const branch = new TestBranch('test-uncommitted-source')
  // Make an uncommitted change to a source file
  const file_path = J(branch.root, 'proj1/index.ts')
  const original_content = read(file_path)
  // Modify the file without committing
  write(
    file_path,
    `export function proj1() {
  return 'modified proj1';
}

export function newFunction() {
  return 'new';
}
`,
  )
  const affected = branch.get_affected()
  // Restore original content before assertions (so cleanup works)
  write(file_path, original_content)
  // proj1 should be affected (uncommitted change)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected by uncommitted source file change')
})

test('test_uncommitted_asset_change_is_detected', () => {
  const branch = new TestBranch('test-uncommitted-asset')
  // First, set up an asset file and a component that uses it (committed)
  branch.make_change('proj1/logo.svg', '<svg width="100" height="100"><circle r="50"/></svg>')
  branch.make_change(
    'proj1/logo-component.ts',
    `import logo from './logo.svg';

export function LogoComponent() {
  return logo;
}
`,
  )
  // Now make an uncommitted change to the asset
  const asset_path = J(branch.root, 'proj1/logo.svg')
  write(asset_path, '<svg width="200" height="200"><circle r="100"/></svg>')
  const affected = branch.get_affected()
  // Restore the asset file before assertions
  try_git(branch.root, ['checkout', 'proj1/logo.svg'])
  // proj1 should be affected (uncommitted asset change)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected by uncommitted asset change')
})

test('test_staged_but_uncommitted_change_is_detected', () => {
  const branch = new TestBranch('test-staged-uncommitted')
  // Modify proj1/index.ts and stage it (but don't commit)
  const file_path = J(branch.root, 'proj1/index.ts')
  const original_content = read(file_path)
  write(
    file_path,
    `export function proj1() {
  return 'staged modification';
}
`,
  )
  // Stage the change
  try_git(branch.root, ['add', 'proj1/index.ts'])
  const affected = branch.get_affected()
  // Restore: unstage and restore content before assertions
  try_git(branch.root, ['reset', 'HEAD', 'proj1/index.ts'])
  write(file_path, original_content)
  // proj1 should be affected (staged but uncommitted change)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected by staged but uncommitted change')
})

// ============================================================================
// ASSET CHAIN TRACING TESTS
// These tests verify that when an asset is imported and used by an export,
// the change propagates through the entire dependency chain.
// ============================================================================
test('test_asset_change_traces_through_exported_symbol', () => {
  const branch = new TestBranch('test-asset-chain')
  // Create a JSON asset file (simulating a lottie/config)
  branch.make_change('proj1/animation.json', '{ "name": "animation", "frames": 100 }')
  // Create a component that imports and uses the JSON asset
  // The key is that the import is used by an exported symbol
  branch.make_change(
    'proj1/animation-component.ts',
    `import animationData from './animation.json';

const animationString = JSON.stringify(animationData);

export function AnimationComponent() {
  return JSON.parse(animationString);
}
`,
  )
  // proj2 imports AnimationComponent
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { AnimationComponent } from '@monorepo/proj1/animation-component';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return AnimationComponent();
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Now change ONLY the JSON asset
  branch.make_change('proj1/animation.json', '{ "name": "animation", "frames": 200 }')
  const affected = branch.get_affected()
  // proj1 should be affected (owns the asset)
  assert.ok(affected.includes('proj1'), 'proj1 should be affected (owns the asset file)')
  // proj2 should be affected (imports AnimationComponent which uses the asset)
  assert.ok(affected.includes('proj2'), 'proj2 should be affected (imports component that uses the asset)')
})

test('test_asset_chain_with_intermediate_constant', () => {
  const branch = new TestBranch('test-asset-intermediate')
  // Create a data file
  branch.make_change('proj1/data.json', '{ "value": 42 }')
  // Component with intermediate constant (like diamondLottie → diamondLottieText → Diamond)
  branch.make_change(
    'proj1/data-component.ts',
    `import data from './data.json';

const dataText = JSON.stringify(data);
const processedData = dataText.toUpperCase();

export function DataComponent() {
  return processedData;
}

export function getDataLength() {
  return processedData.length;
}
`,
  )
  // proj2 imports from proj1
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { DataComponent, getDataLength } from '@monorepo/proj1/data-component';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return { component: DataComponent(), length: getDataLength() };
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Change only the data file
  branch.make_change('proj1/data.json', '{ "value": 100 }')
  const affected = branch.get_affected()
  // Both projects should be affected
  assert.ok(affected.includes('proj1'), 'proj1 should be affected')
  assert.ok(affected.includes('proj2'), 'proj2 should be affected via asset → constant → export chain')
})

test('test_reexport_path_change_affects_project', () => {
  const branch = new TestBranch('test-reexport-path-change')
  // Setup: proj1 has a utility file
  branch.make_change(
    'proj1/utils.ts',
    `export function helperFn() {
  return 'helper';
}
`,
  )
  // proj2 barrel file re-exports from proj1
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';
export { helperFn } from '@monorepo/proj1/utils';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Now change ONLY the re-export path (simulating a barrel file update)
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';
export { helperFn as renamedHelper } from '@monorepo/proj1/utils';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  const affected = branch.get_affected()
  // proj2 should be affected because the re-export specifier changed
  assert.ok(
    affected.includes('proj2'),
    `proj2 should be affected when a re-export specifier changes. Got: ${JSON.stringify(affected)}`,
  )
})

test('test_renamed_file_detected', () => {
  const branch = new TestBranch('test-renamed-file')
  // Setup: create a file in proj1 that will be renamed
  branch.make_change(
    'proj1/old-name.ts',
    `export function renamedFn() {
  return 'original';
}
`,
  )
  // Now rename the file using git mv AND modify it
  const fixture = branch.root
  try_git(fixture, ['mv', 'proj1/old-name.ts', 'proj1/new-name.ts'])
  // Modify the renamed file's content
  const new_file_path = J(fixture, 'proj1/new-name.ts')
  write(
    new_file_path,
    `export function renamedFn() {
  return 'modified after rename';
}
`,
  )
  branch.git('add', '.')
  branch.git('commit', '-m', 'Rename and modify file')
  const affected = branch.get_affected()
  // proj1 should be affected because the renamed file has changes
  assert.ok(
    affected.includes('proj1'),
    `proj1 should be affected when a renamed file has changes. Got: ${JSON.stringify(affected)}`,
  )
})

test('test_renamed_file_cross_project_reference', () => {
  const branch = new TestBranch('test-renamed-cross-ref')
  // Setup: create a file in proj1 that proj2 imports
  branch.make_change(
    'proj1/feature.ts',
    `export function featureFn() {
  return 'feature';
}
`,
  )
  // proj2 imports from proj1's feature
  branch.make_change(
    'proj2/index.ts',
    `import { proj1 } from '@monorepo/proj1';
import { featureFn } from '@monorepo/proj1/feature';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  featureFn();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}
`,
  )
  // Rename the file in proj1
  const fixture = branch.root
  try_git(fixture, ['mv', 'proj1/feature.ts', 'proj1/renamed-feature.ts'])
  // Modify the renamed file
  const new_file_path = J(fixture, 'proj1/renamed-feature.ts')
  write(
    new_file_path,
    `export function featureFn() {
  return 'feature-modified';
}
`,
  )
  branch.git('add', '.')
  branch.git('commit', '-m', 'Rename and modify feature file')
  const affected = branch.get_affected()
  // proj1 should be affected
  assert.ok(
    affected.includes('proj1'),
    `proj1 should be affected when a renamed file has changes. Got: ${JSON.stringify(affected)}`,
  )
})
