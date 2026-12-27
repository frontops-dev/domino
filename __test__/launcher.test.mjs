// The npm launcher (bin/domino.js), with a shell script in place of the native binary.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { tempdir, write } from './helpers.mjs'

const LAUNCHER = fileURLToPath(new URL('../bin/domino.js', import.meta.url))
const posix = { skip: process.platform === 'win32' }

/** Run the launcher next to a binary that is `script`, or next to none when it is null. */
function launch(script, args = [], mode = 0o755) {
  const root = tempdir()
  mkdirSync(join(root, 'bin'))
  copyFileSync(LAUNCHER, join(root, 'bin/domino.js'))
  if (script !== null) {
    write(join(root, 'domino'), `#!/bin/sh\n${script}\n`)
    chmodSync(join(root, 'domino'), mode)
  }
  return spawnSync(process.execPath, [join(root, 'bin/domino.js'), ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  })
}

test('launcher passes arguments, output and exit code through', posix, () => {
  const args = ['a b', '*', '$x', 'é', '', "it's"]
  assert.equal(launch(`printf '%s|' "$@"`, args).stdout, `${args.join('|')}|`)
  for (const code of [0, 1, 2, 7]) assert.equal(launch(`exit ${code}`).status, code)
})

// The 2.2.2 launcher exited with 0 after a crash, so CI skipped every project.
test('launcher fails when the binary crashes', posix, () => {
  for (const [signal, status] of [
    ['SEGV', 139],
    ['KILL', 137],
  ]) {
    const result = launch(`kill -${signal} $$`)
    assert.equal(result.status, status)
    assert.match(result.stderr, new RegExp(`SIG${signal}`))
  }
})

test('launcher fails when the binary cannot run or is missing', posix, () => {
  for (const result of [launch('exit 0', [], 0o644), launch(null)]) {
    assert.equal(result.status, 1)
    assert.notEqual(result.stderr, '')
  }
})
