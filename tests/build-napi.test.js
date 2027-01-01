const { describe, it } = require('node:test')
const assert = require('node:assert')

const {
  TARGETS,
  applyPortableBuildEnv,
  cCompilerCandidates,
  findSha256,
  linuxCompilerArgs,
} = require('../scripts/build-napi.js')

describe('build-napi.js', () => {
  it('fills in portable defaults and keeps what the environment sets', () => {
    const env = { BLOOD_CPU: 'native', MACOSX_DEPLOYMENT_TARGET: '' }
    applyPortableBuildEnv(env)
    assert.deepStrictEqual(env, { BLOOD_CPU: 'native', BLOOD_NO_RELR: '1', MACOSX_DEPLOYMENT_TARGET: '15.0' })
  })

  it('finds a checksum by exact file name', () => {
    const [a, b] = ['a'.repeat(64), 'b'.repeat(64)]
    const list = `${a}  node-v22.0.0-headers.tar.gz\n${b}  win-x64/node.lib\n`
    assert.strictEqual(findSha256(list, 'win-x64/node.lib'), b)
    assert.strictEqual(findSha256(list, 'node.lib'), null)
    assert.strictEqual(findSha256('<html>', 'node.lib'), null)
  })

  it('never builds a foreign architecture with a plain host compiler', () => {
    for (const [target, info] of Object.entries(TARGETS)) {
      if (info.os !== 'linux' || info.arch === process.arch) continue
      const compilers = cCompilerCandidates(target, info)
      assert.ok(!compilers.includes('cc') && !compilers.includes('gcc') && !compilers.includes('musl-gcc'), target)
    }
  })

  it('passes a cross target to Clang only', () => {
    const [host, target] = ['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu']
    assert.deepStrictEqual(linuxCompilerArgs('aarch64-linux-gnu-gcc', target, host), [])
    assert.ok(linuxCompilerArgs('/usr/bin/clang-18', target, host).includes(`--target=${target}`))
    assert.ok(!linuxCompilerArgs('clang', host, host).some((arg) => arg.startsWith('--target')))
  })
})
