#!/usr/bin/env node

// Checks that built binaries do not need a newer system than the packages promise. The
// needs come from the build machine (its C library, its SDK) rather than from the code, so
// they can rise with a runner image update and only show on a user's older system.
//
// - Linux (glibc): no symbol version above GLIBC_FLOOR and no packed relative relocations,
//   which only glibc 2.36+ can load. A musl build must not refer to glibc at all.
// - Linux addons: marked NODELETE (see pin_module in napi/domino_napi.c).
// - macOS: minimum OS version no higher than MACOS_FLOOR.
// - Windows addons: no import of the Visual C++ runtime, which is a separate install. The
//   Blood toolchain can only link the engine and the CLI against that runtime dynamically,
//   so for those it is reported and not refused.
//
// Usage: check-binary-floor.js <file-or-directory>...
// A directory may hold other build output, which is skipped; it must hold a binary.
//
// The files are parsed here instead of with objdump/otool/dumpbin so that one check covers
// every platform from any machine.

const fs = require('fs')
const path = require('path')

const GLIBC_FLOOR = '2.28'
const MACOS_FLOOR = '15.0'

const PT_LOAD = 1
const PT_DYNAMIC = 2
const DT_STRTAB = 5
const DT_RELR = 36
const DT_FLAGS_1 = 0x6ffffffb
const DT_VERNEED = 0x6ffffffe
const DT_VERNEEDNUM = 0x6fffffff
const DF_1_NODELETE = 8
const LC_VERSION_MIN_MACOSX = 0x24
const LC_BUILD_VERSION = 0x32

const VC_RUNTIME = /^(vcruntime|msvcp|msvcr|concrt|ucrtbase|api-ms-win-crt-)/i

function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] || 0) - (y[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

function cString(buf, offset) {
  const end = buf.indexOf(0, offset)
  return buf.toString('latin1', offset, end === -1 ? buf.length : end)
}

function readElf(buf) {
  if (buf[4] !== 2 || buf[5] !== 1) throw new Error('only 64-bit little-endian ELF files are supported')
  const u64 = (offset) => Number(buf.readBigUInt64LE(offset))
  const segments = []
  const headers = u64(32)
  for (let i = 0; i < buf.readUInt16LE(56); i++) {
    const at = headers + i * buf.readUInt16LE(54)
    segments.push({ type: buf.readUInt32LE(at), offset: u64(at + 8), address: u64(at + 16), size: u64(at + 32) })
  }
  const fileOffset = (address) => {
    const load = segments.find((s) => s.type === PT_LOAD && address >= s.address && address < s.address + s.size)
    if (!load) throw new Error(`address 0x${address.toString(16)} is in no loaded segment`)
    return address - load.address + load.offset
  }

  const tags = new Map()
  const dynamic = segments.find((s) => s.type === PT_DYNAMIC)
  for (let at = dynamic ? dynamic.offset : 0; dynamic && at < dynamic.offset + dynamic.size; at += 16) {
    const tag = u64(at)
    if (tag === 0) break
    tags.set(tag, u64(at + 8))
  }

  // Each needed library has a list of the symbol versions required from it.
  const versions = []
  if (tags.has(DT_VERNEED)) {
    const strings = fileOffset(tags.get(DT_STRTAB))
    let need = fileOffset(tags.get(DT_VERNEED))
    for (let i = 0; i < tags.get(DT_VERNEEDNUM); i++) {
      let aux = need + buf.readUInt32LE(need + 8)
      for (let j = 0; j < buf.readUInt16LE(need + 2); j++) {
        versions.push(cString(buf, strings + buf.readUInt32LE(aux + 8)))
        aux += buf.readUInt32LE(aux + 12)
      }
      need += buf.readUInt32LE(need + 12)
    }
  }
  const glibc = versions.filter((v) => /^GLIBC_[0-9.]+$/.test(v)).map((v) => v.slice('GLIBC_'.length))
  return {
    format: 'elf',
    glibc: glibc.sort(compareVersions).pop() || null,
    relr: tags.has(DT_RELR) || versions.includes('GLIBC_ABI_DT_RELR'),
    nodelete: ((tags.get(DT_FLAGS_1) || 0) & DF_1_NODELETE) !== 0,
  }
}

function readMachO(buf) {
  const commands = buf.readUInt32LE(16)
  let at = 32
  for (let i = 0; i < commands; i++) {
    const command = buf.readUInt32LE(at)
    if (command === LC_BUILD_VERSION || command === LC_VERSION_MIN_MACOSX) {
      const packed = buf.readUInt32LE(at + (command === LC_BUILD_VERSION ? 12 : 8))
      const patch = packed & 0xff
      return { format: 'macho', minos: `${packed >>> 16}.${(packed >>> 8) & 0xff}${patch ? `.${patch}` : ''}` }
    }
    at += buf.readUInt32LE(at + 4)
  }
  return { format: 'macho', minos: null }
}

function readPe(buf) {
  const header = buf.readUInt32LE(0x3c)
  if (buf.toString('latin1', header, header + 4) !== 'PE\0\0') throw new Error('not a PE file')
  const optional = header + 24
  if (buf.readUInt16LE(optional) !== 0x20b) throw new Error('only 64-bit PE files are supported')
  const sections = optional + buf.readUInt16LE(header + 20)
  const fileOffset = (rva) => {
    for (let i = 0; i < buf.readUInt16LE(header + 6); i++) {
      const at = sections + i * 40
      const start = buf.readUInt32LE(at + 12)
      if (rva >= start && rva < start + buf.readUInt32LE(at + 16)) return rva - start + buf.readUInt32LE(at + 20)
    }
    throw new Error(`address 0x${rva.toString(16)} is in no section`)
  }
  // [data directory entry, descriptor size, offset of the name] for imports and delayed imports.
  const imports = []
  for (const [entry, size, name] of [
    [1, 20, 12],
    [13, 32, 4],
  ]) {
    const rva = buf.readUInt32LE(optional + 112 + entry * 8)
    if (rva === 0) continue
    for (let at = fileOffset(rva); buf.readUInt32LE(at + name) !== 0; at += size) {
      imports.push(cString(buf, fileOffset(buf.readUInt32LE(at + name))))
    }
  }
  return { format: 'pe', imports }
}

// What the binary in `buf` needs, or null if it is not a binary.
function readBinary(buf) {
  if (buf.length >= 64) {
    if (buf.readUInt32BE(0) === 0x7f454c46) return readElf(buf)
    if (buf.readUInt32LE(0) === 0xfeedfacf) return readMachO(buf)
    if (buf.toString('latin1', 0, 2) === 'MZ') return readPe(buf)
  }
  return null
}

// What `file` needs, and which of it is more than the packages promise.
function checkBinary(file, info) {
  const name = path.basename(file)
  const isAddon = name.endsWith('.node')
  const problems = []
  const notes = []
  if (info.format === 'elf') {
    notes.push(info.glibc ? `glibc ${info.glibc}` : 'no glibc')
    if (info.glibc && name.includes('musl')) problems.push('is a musl build but needs glibc')
    if (info.glibc && compareVersions(info.glibc, GLIBC_FLOOR) > 0) {
      problems.push(`needs glibc ${info.glibc}, above the ${GLIBC_FLOOR} floor`)
    }
    if (info.relr) problems.push('has packed relative relocations (DT_RELR), which need glibc 2.36')
    if (isAddon && !info.nodelete) problems.push('is not NODELETE: unloading it crashes worker threads')
  } else if (info.format === 'macho') {
    notes.push(`macOS ${info.minos}`)
    if (!info.minos) problems.push('states no minimum macOS version')
    else if (compareVersions(info.minos, MACOS_FLOOR) > 0) {
      problems.push(`needs macOS ${info.minos}, above the ${MACOS_FLOOR} floor`)
    }
  } else {
    const runtime = info.imports.filter((dll) => VC_RUNTIME.test(dll))
    notes.push(runtime.length > 0 ? `Visual C++ runtime (${runtime.join(', ')})` : 'no Visual C++ runtime')
    if (isAddon && runtime.length > 0) problems.push(`imports the Visual C++ runtime: ${runtime.join(', ')}`)
  }
  return { problems, notes }
}

function main({ paths, log = console.log }) {
  let failed = false
  for (const root of paths) {
    const files = fs.statSync(root).isDirectory()
      ? fs
          .readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => path.join(root, entry.name))
          .sort()
      : [root]
    let checked = 0
    for (const file of files) {
      let result
      try {
        const info = readBinary(fs.readFileSync(file))
        if (!info) {
          log(`${file}: not a binary, skipped`)
          continue
        }
        result = checkBinary(file, info)
      } catch (error) {
        result = { problems: [`cannot be read: ${error.message}`], notes: [] }
      }
      checked++
      for (const problem of result.problems) log(`::error::${file} ${problem}`)
      if (result.problems.length > 0) failed = true
      else log(`${file}: ${result.notes.join(', ')}`)
    }
    if (checked === 0) {
      log(`::error::${root} has no 64-bit ELF, Mach-O or PE binary to check`)
      failed = true
    }
  }
  return failed ? 1 : 0
}

module.exports = { GLIBC_FLOOR, MACOS_FLOOR, checkBinary, compareVersions, main, readBinary }

if (require.main === module) {
  const paths = process.argv.slice(2)
  if (paths.length === 0) {
    console.error('Usage: check-binary-floor.js <file-or-directory>...')
    process.exit(1)
  }
  process.exit(main({ paths }))
}
