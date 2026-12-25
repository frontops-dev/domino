#!/usr/bin/env node
'use strict'

const { execFileSync, execSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '..')

function isMusl() {
  if (process.platform !== 'linux') return false
  try {
    return fs.readFileSync('/usr/bin/ldd', 'utf8').includes('musl')
  } catch {
    try {
      return execSync('ldd --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).includes('musl')
    } catch {
      return false
    }
  }
}

function detectPlatformSlug() {
  const { platform, arch } = process
  if (platform === 'linux') {
    const libc = isMusl() ? 'musl' : 'gnu'
    if (arch === 'x64') return `linux-x64-${libc}`
    if (arch === 'arm64') return `linux-arm64-${libc}`
  } else if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin-arm64'
    if (arch === 'x64') return 'darwin-x64'
  } else if (platform === 'win32') {
    if (arch === 'x64') return 'win32-x64-msvc'
    if (arch === 'arm64') return 'win32-arm64-msvc'
  }
  throw new Error(`Unsupported platform/arch: ${platform}-${arch}`)
}

function findBloodBinary() {
  if (process.env.BLOOD_BIN && fs.existsSync(process.env.BLOOD_BIN)) {
    return process.env.BLOOD_BIN
  }
  const homeBin = path.join(os.homedir(), '.local', 'blood', process.platform === 'win32' ? 'blood.exe' : 'blood')
  if (fs.existsSync(homeBin)) {
    return homeBin
  }
  return 'blood'
}

function findNodeIncludeDir() {
  const candidates = [
    process.env.NODE_INCLUDE_DIR,
    path.join(path.dirname(path.dirname(process.execPath)), 'include', 'node'),
    path.join(path.dirname(process.execPath), 'include', 'node'),
    '/usr/include/node',
    '/usr/local/include/node',
    '/opt/homebrew/include/node',
  ].filter(Boolean)

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'node_api.h'))) {
      return dir
    }
  }
  throw new Error(
    `Could not find node_api.h (checked: ${candidates.join(', ')}). Set NODE_INCLUDE_DIR to your Node.js header directory.`,
  )
}

function findCCompiler() {
  if (process.env.CC) return process.env.CC
  if (process.platform === 'win32') return 'clang-cl'
  for (const cc of ['cc', 'clang', 'gcc']) {
    try {
      execFileSync(cc, ['--version'], { stdio: 'ignore' })
      return cc
    } catch {
      // try next
    }
  }
  throw new Error('Could not find a C compiler (tried CC, cc, clang, gcc)')
}

function parseArgs(argv) {
  const opts = {
    release: true,
    buildNapi: true,
    buildCli: true,
    outDir: REPO_ROOT,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dev' || a === '--debug') opts.release = false
    else if (a === '--release') opts.release = true
    else if (a === '--napi-only') {
      opts.buildNapi = true
      opts.buildCli = false
    } else if (a === '--cli-only') {
      opts.buildNapi = false
      opts.buildCli = true
    } else if (a === '--out-dir' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i])
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/build-napi.js [--release|--dev] [--napi-only|--cli-only] [--out-dir DIR]')
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  return opts
}

function run(cmd, args, cwd = REPO_ROOT) {
  console.log(`+ ${cmd} ${args.join(' ')}`)
  execFileSync(cmd, args, { cwd, stdio: 'inherit' })
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const blood = findBloodBinary()
  const slug = detectPlatformSlug()
  const profileArgs = opts.release ? ['--release', '--opt=3', '--lto=full'] : ['--dev']

  fs.mkdirSync(opts.outDir, { recursive: true })

  if (opts.buildNapi) {
    const nodeIncludeDir = findNodeIncludeDir()
    const cc = findCCompiler()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domino-napi-build-'))
    const staticLib = path.join(tmpDir, process.platform === 'win32' ? 'domino.lib' : 'libdomino.a')
    const headerPath = path.join(REPO_ROOT, 'napi', 'domino_ffi.h')
    const nodeOut = path.join(opts.outDir, `domino.${slug}.node`)

    try {
      run(blood, ['build', 'domino', ...profileArgs, '--emit', 'staticlib', '--emit-header', headerPath, '-o', staticLib])

      const napiSrc = path.join(REPO_ROOT, 'napi', 'domino_napi.c')
      const napiInc = path.join(REPO_ROOT, 'napi')
      const optFlag = opts.release ? '-O3' : '-O0'

      if (process.platform === 'darwin') {
        run(cc, [
          optFlag,
          '-fPIC',
          '-bundle',
          '-undefined',
          'dynamic_lookup',
          `-I${nodeIncludeDir}`,
          `-I${napiInc}`,
          napiSrc,
          staticLib,
          '-lpthread',
          '-ldl',
          '-lm',
          '-o',
          nodeOut,
        ])
      } else if (process.platform === 'linux') {
        run(cc, [
          optFlag,
          '-fPIC',
          '-shared',
          `-I${nodeIncludeDir}`,
          `-I${napiInc}`,
          napiSrc,
          staticLib,
          '-lpthread',
          '-ldl',
          '-lm',
          '-Wl,--exclude-libs,ALL',
          '-o',
          nodeOut,
        ])
        if (opts.release) {
          try {
            execFileSync('strip', ['--strip-unneeded', nodeOut], { stdio: 'ignore' })
          } catch {
            // optional
          }
        }
      } else {
        throw new Error(`Automated C linking for ${process.platform} is not wired yet; link ${napiSrc} + ${staticLib} with node.lib`)
      }

      const sizeMb = (fs.statSync(nodeOut).size / (1024 * 1024)).toFixed(2)
      console.log(`Built N-API addon: ${nodeOut} (${sizeMb} MB)`)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  if (opts.buildCli) {
    const cliName = process.platform === 'win32' ? 'domino.exe' : 'domino'
    const cliOut = path.join(opts.outDir, cliName)
    run(blood, ['build', 'domino.main', ...profileArgs, '-o', cliOut])
    const sizeMb = (fs.statSync(cliOut).size / (1024 * 1024)).toFixed(2)
    console.log(`Built CLI binary: ${cliOut} (${sizeMb} MB)`)
  }
}

main()
