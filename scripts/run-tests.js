#!/usr/bin/env node

// `npm test`: runs every __test__/*.test.mjs file with the Node.js test runner. The files are
// listed here because `node --test` only expands glob patterns from Node.js 21 on, and npm
// scripts on Windows run in cmd, which expands none.
//
// Usage: run-tests.js [argument for node --test]...

const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const TEST_DIR = path.join(__dirname, '..', '__test__')

const files = fs
  .readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => path.join(TEST_DIR, name))

if (files.length === 0) {
  console.error(`No test files in ${TEST_DIR}`)
  process.exit(1)
}

const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { stdio: 'inherit' })
if (result.error) console.error(result.error.message)
// A run ended by a signal has no status and must not count as a pass.
process.exit(result.status ?? 1)
