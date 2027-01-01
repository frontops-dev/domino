// Using the addon only from worker threads. Node unloads an addon when the last environment
// that loaded it is torn down, while the worker's thread is still running, so whatever the
// engine registered to run at thread exit must stay mapped (see pin_module in
// napi/domino_napi.c). A regression kills the whole process, so each case runs in its own.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { git_in, tempdir, write } from './helpers.mjs'

const ADDON = fileURLToPath(new URL('../index.js', import.meta.url))

// The main thread must not load the addon itself: that would keep it mapped.
const MAIN = `
const { Worker } = require('node:worker_threads')
const [addon, repo, workers, rounds] = process.argv.slice(1)
const worker = \`
  const { parentPort, workerData } = require('node:worker_threads')
  const { discoverProjects, findAffected } = require(workerData.addon)
  const projects = discoverProjects(workerData.repo)
  parentPort.postMessage(findAffected({ cwd: workerData.repo, base: 'HEAD~1', projects }).affectedProjects)
\`
const run = () =>
  new Promise((resolve, reject) => {
    let result
    new Worker(worker, { eval: true, workerData: { addon, repo } })
      .on('message', (message) => (result = message))
      .on('error', reject)
      .on('exit', () => resolve(result))
  })
;(async () => {
  const results = []
  for (let i = 0; i < Number(rounds); i++) {
    results.push(...(await Promise.all(Array.from({ length: Number(workers) }, run))))
    // The thread outlives the 'exit' event for a moment; let it finish before the next round.
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  console.log(JSON.stringify(results))
})()
`

function make_repo() {
  const repo = tempdir()
  write(`${repo}/nx.json`, '{}')
  write(`${repo}/libs/a/project.json`, '{"name":"a","sourceRoot":"libs/a/src"}')
  write(`${repo}/libs/b/project.json`, '{"name":"b","sourceRoot":"libs/b/src"}')
  write(`${repo}/libs/a/src/index.ts`, 'export const a = 1\n')
  write(`${repo}/libs/b/src/index.ts`, 'export const b = 1\n')
  git_in(repo, ['init'])
  git_in(repo, ['add', '.'])
  git_in(repo, ['commit', '-m', 'base'])
  write(`${repo}/libs/a/src/index.ts`, 'export const a = 2\n')
  git_in(repo, ['commit', '-am', 'change'])
  return repo
}

for (const [name, workers, rounds] of [
  ['one after another', 1, 4],
  ['at the same time', 4, 2],
]) {
  test(`addon loaded only in worker threads, ${name}`, () => {
    const args = ['-e', MAIN, ADDON, make_repo(), String(workers), String(rounds)]
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 120_000 })
    assert.equal(result.signal, null, `the process died: ${result.stderr}`)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), Array(workers * rounds).fill(['a']))
  })
}
