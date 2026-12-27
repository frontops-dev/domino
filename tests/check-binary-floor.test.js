const { describe, it } = require('node:test')
const assert = require('node:assert')
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { checkBinary, compareVersions, main, readBinary } = require('../scripts/check-binary-floor.js')

const u64 = (n) => {
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64LE(BigInt(n))
  return buf
}

// A 64-bit ELF file with one loaded segment, whose addresses are offset from the file by
// `base` as in a real executable, and the given dynamic tags and required symbol versions.
function elf({ versions = [], tags = [], base = 0x10000 } = {}) {
  const buf = Buffer.alloc(0x1000)
  buf.write('\x7fELF', 'latin1')
  buf[4] = 2
  buf[5] = 1
  buf.writeBigUInt64LE(64n, 32)
  buf.writeUInt16LE(56, 54)
  buf.writeUInt16LE(2, 56)
  const segment = (at, type, offset, size) => {
    buf.writeUInt32LE(type, at)
    u64(offset).copy(buf, at + 8)
    u64(offset + base).copy(buf, at + 16)
    u64(size).copy(buf, at + 32)
  }
  const [dynamic, strings, verneed] = [0x200, 0x400, 0x800]
  segment(64, 1, 0, buf.length)
  segment(120, 2, dynamic, 0x100)

  const entries = [[5, strings + base], ...tags]
  if (versions.length > 0) entries.push([0x6ffffffe, verneed + base], [0x6fffffff, 1])
  entries.push([0, 0])
  entries.forEach(([tag, value], i) => Buffer.concat([u64(tag), u64(value)]).copy(buf, dynamic + i * 16))

  buf.writeUInt16LE(versions.length, verneed + 2)
  buf.writeUInt32LE(16, verneed + 8)
  let name = 1
  versions.forEach((version, i) => {
    const aux = verneed + 16 + i * 16
    buf.writeUInt32LE(name, aux + 8)
    buf.writeUInt32LE(i + 1 < versions.length ? 16 : 0, aux + 12)
    buf.write(`${version}\0`, strings + name, 'latin1')
    name += version.length + 1
  })
  return buf
}

function machO(command, offset, version) {
  const buf = Buffer.alloc(128)
  buf.writeUInt32LE(0xfeedfacf, 0)
  buf.writeUInt32LE(2, 16)
  buf.writeUInt32LE(0x19, 32)
  buf.writeUInt32LE(24, 36)
  buf.writeUInt32LE(command, 56)
  buf.writeUInt32LE(24, 60)
  buf.writeUInt32LE(version, 56 + offset)
  return buf
}

// A 64-bit PE file with one section holding the import and delayed import tables.
function pe({ imports = [], delayed = [] }) {
  const buf = Buffer.alloc(0x1000)
  const [header, rva, raw] = [0x80, 0x5000, 0x400]
  buf.write('MZ', 'latin1')
  buf.writeUInt32LE(header, 0x3c)
  buf.write('PE\0\0', header, 'latin1')
  buf.writeUInt16LE(1, header + 6)
  buf.writeUInt16LE(240, header + 20)
  const optional = header + 24
  buf.writeUInt16LE(0x20b, optional)
  buf.writeUInt32LE(rva, optional + 240 + 12)
  buf.writeUInt32LE(0xc00, optional + 240 + 16)
  buf.writeUInt32LE(raw, optional + 240 + 20)
  let name = 0x600
  const table = (names, entry, start, size, field) => {
    if (names.length === 0) return
    buf.writeUInt32LE(rva + start, optional + 112 + entry * 8)
    names.forEach((dll, i) => {
      buf.writeUInt32LE(rva + name, raw + start + i * size + field)
      buf.write(`${dll}\0`, raw + name, 'latin1')
      name += dll.length + 1
    })
  }
  table(imports, 1, 0, 20, 12)
  table(delayed, 13, 0x300, 32, 4)
  return buf
}

const NODELETE = [0x6ffffffb, 8]
const problems = (name, buf) => checkBinary(name, readBinary(buf)).problems

describe('check-binary-floor.js', () => {
  it('compares versions numerically', () => {
    assert.ok(compareVersions('2.4', '2.28') < 0)
    assert.ok(compareVersions('2.2.5', '2.2') > 0)
    assert.strictEqual(compareVersions('15.0', '15'), 0)
  })

  it('finds the newest glibc version, wherever it is in the list', () => {
    const info = readBinary(elf({ versions: ['GLIBC_2.4', 'GLIBC_2.28', 'GLIBC_2.9', 'GLIBC_PRIVATE'] }))
    assert.strictEqual(info.glibc, '2.28')
    assert.strictEqual(info.relr, false)
  })

  it('accepts glibc at the floor and refuses it above', () => {
    assert.deepStrictEqual(problems('domino', elf({ versions: ['GLIBC_2.28'] })), [])
    assert.match(problems('domino', elf({ versions: ['GLIBC_2.17', 'GLIBC_2.29'] }))[0], /needs glibc 2\.29/)
  })

  it('refuses packed relative relocations by tag or by version', () => {
    assert.match(problems('domino', elf({ tags: [[36, 0x100]] }))[0], /DT_RELR/)
    assert.match(problems('domino', elf({ versions: ['GLIBC_ABI_DT_RELR'] }))[0], /DT_RELR/)
  })

  it('requires NODELETE of addons only', () => {
    assert.match(problems('domino.linux-x64-gnu.node', elf())[0], /NODELETE/)
    assert.deepStrictEqual(problems('domino.linux-x64-gnu.node', elf({ tags: [NODELETE] })), [])
    assert.deepStrictEqual(problems('domino', elf()), [])
  })

  it('refuses a musl build that needs glibc', () => {
    const file = 'domino-x86_64-unknown-linux-musl'
    assert.match(problems(file, elf({ versions: ['GLIBC_2.2.5'] }))[0], /musl build/)
    assert.deepStrictEqual(problems(file, elf()), [])
  })

  it('reads the macOS version from both load commands', () => {
    assert.deepStrictEqual(problems('domino', machO(0x32, 12, 0x0f0000)), [])
    assert.deepStrictEqual(problems('domino', machO(0x24, 8, 0x0a0d00)), [])
    assert.match(problems('domino.darwin-arm64.node', machO(0x32, 12, 0x1a0000))[0], /needs macOS 26\.0/)
    assert.match(problems('domino', machO(0x1b, 8, 0))[0], /no minimum macOS version/)
  })

  it('refuses the Visual C++ runtime in a Windows addon', () => {
    const addon = 'domino.win32-x64-msvc.node'
    assert.deepStrictEqual(problems(addon, pe({ imports: ['KERNEL32.dll'], delayed: ['node.exe'] })), [])
    assert.match(problems(addon, pe({ imports: ['KERNEL32.dll', 'VCRUNTIME140.dll'] }))[0], /VCRUNTIME140/)
    assert.match(problems(addon, pe({ delayed: ['api-ms-win-crt-heap-l1-1-0.dll'] }))[0], /api-ms-win-crt/)
  })

  it('only reports the Visual C++ runtime in the engine and the CLI', () => {
    const result = checkBinary('domino_core.dll', readBinary(pe({ imports: ['VCRUNTIME140.dll'] })))
    assert.deepStrictEqual(result, { problems: [], notes: ['Visual C++ runtime (VCRUNTIME140.dll)'] })
  })

  it('skips other files in a directory but requires a binary there', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binary-floor-'))
    try {
      const log = []
      const run = () => main({ paths: [dir], log: (line) => log.push(line) })
      fs.writeFileSync(path.join(dir, 'exports.txt'), 'x'.repeat(100))
      assert.strictEqual(run(), 1)
      assert.match(log.pop(), /::error::.* has no 64-bit/)
      fs.writeFileSync(path.join(dir, 'domino'), elf({ versions: ['GLIBC_2.17'] }))
      assert.strictEqual(run(), 0)
      fs.writeFileSync(path.join(dir, 'truncated'), elf().subarray(0, 100))
      assert.strictEqual(run(), 1)
      assert.match(log.pop(), /::error::.*truncated cannot be read/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the patch of a macOS version', () => {
    const macho = (packed) => {
      const buf = Buffer.alloc(64)
      buf.writeUInt32LE(0xfeedfacf, 0)
      buf.writeUInt32LE(1, 16)
      buf.writeUInt32LE(0x32, 32)
      buf.writeUInt32LE(24, 36)
      buf.writeUInt32LE(packed, 44)
      return checkBinary('domino', readBinary(buf))
    }
    assert.deepStrictEqual(macho(0x0f0000).problems, [])
    assert.match(macho(0x0f0001).problems.join(), /15\.0\.1/)
  })

  it('reads the running Node.js binary', () => {
    const info = readBinary(fs.readFileSync(process.execPath))
    assert.ok({ elf: info.nodelete === false, macho: info.minos, pe: info.imports?.length > 0 }[info.format])
  })

  it('exits non-zero from the command line', () => {
    const script = path.join(__dirname, '..', 'scripts', 'check-binary-floor.js')
    assert.throws(() => execFileSync('node', [script, __filename], { stdio: 'pipe' }), { status: 1 })
    assert.throws(() => execFileSync('node', [script], { stdio: 'pipe' }), { status: 1 })
  })
})
