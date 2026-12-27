#!/usr/bin/env node
'use strict'

const { execFileSync, execSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '..')

// `cdylibName` marks the targets where the engine is a separate shared library loaded by the
// addon; everywhere else it is linked into the addon as a static library.
const TARGETS = {
  'x86_64-unknown-linux-gnu': {
    slug: 'linux-x64-gnu',
    bloodTarget: 'linux-x64',
    os: 'linux',
    arch: 'x64',
  },
  'aarch64-unknown-linux-gnu': {
    slug: 'linux-arm64-gnu',
    bloodTarget: 'linux-arm64',
    os: 'linux',
    arch: 'arm64',
  },
  'x86_64-unknown-linux-musl': {
    slug: 'linux-x64-musl',
    bloodTarget: 'x86_64-unknown-linux-musl',
    os: 'linux',
    arch: 'x64',
    musl: true,
  },
  'aarch64-unknown-linux-musl': {
    slug: 'linux-arm64-musl',
    bloodTarget: 'aarch64-unknown-linux-musl',
    os: 'linux',
    arch: 'arm64',
    musl: true,
  },
  'aarch64-apple-darwin': {
    slug: 'darwin-arm64',
    bloodTarget: 'macos-arm64',
    os: 'darwin',
    arch: 'arm64',
  },
  'x86_64-apple-darwin': {
    slug: 'darwin-x64',
    bloodTarget: 'macos-x64',
    os: 'darwin',
    arch: 'x64',
    cdylibName: 'libdomino_core.dylib',
  },
  'x86_64-pc-windows-msvc': {
    slug: 'win32-x64-msvc',
    bloodTarget: 'windows-x64',
    os: 'win32',
    arch: 'x64',
    ext: '.exe',
    cdylibName: 'domino_core.dll',
  },
  'aarch64-pc-windows-msvc': {
    slug: 'win32-arm64-msvc',
    bloodTarget: 'windows-arm64',
    os: 'win32',
    arch: 'arm64',
    ext: '.exe',
    cdylibName: 'domino_core.dll',
  },
}

// Defaults that keep the binaries running on more than the build machine. Set here instead of
// in the workflows so that a local build matches a released one; the environment wins.
const PORTABLE_BUILD_ENV = {
  // Blood targets AVX2 by default and an older x86-64 CPU dies with an illegal instruction.
  BLOOD_CPU: 'generic',
  // Packed relative relocations (DT_RELR) need glibc 2.36.
  BLOOD_NO_RELR: '1',
  // The lowest version Blood links for by default. Without it the C shim would require the
  // build machine's macOS version.
  MACOSX_DEPLOYMENT_TARGET: '15.0',
}

function applyPortableBuildEnv(env = process.env) {
  for (const [key, value] of Object.entries(PORTABLE_BUILD_ENV)) {
    if (!env[key]) env[key] = value
  }
}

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

function detectHostTarget() {
  const { platform, arch } = process
  if (platform === 'linux') {
    const libc = isMusl() ? 'musl' : 'gnu'
    if (arch === 'x64') return `x86_64-unknown-linux-${libc}`
    if (arch === 'arm64') return `aarch64-unknown-linux-${libc}`
  } else if (platform === 'darwin') {
    if (arch === 'arm64') return 'aarch64-apple-darwin'
    if (arch === 'x64') return 'x86_64-apple-darwin'
  } else if (platform === 'win32') {
    if (arch === 'x64') return 'x86_64-pc-windows-msvc'
    if (arch === 'arm64') return 'aarch64-pc-windows-msvc'
  }
  throw new Error(`Unsupported host platform/arch: ${platform}-${arch}`)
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

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const get = (u) => {
      https
        .get(u, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume()
            return get(res.headers.location)
          }
          if (res.statusCode !== 200) {
            res.resume()
            return reject(new Error(`HTTP ${res.statusCode} downloading ${u}`))
          }
          const out = fs.createWriteStream(dest)
          res.pipe(out)
          out.on('finish', () => out.close(resolve))
          out.on('error', reject)
        })
        .on('error', reject)
    }
    get(url)
  })
}

// The digest `file` has in a Node.js SHASUMS256.txt, or null.
function findSha256(shasums, file) {
  for (const line of shasums.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim())
    if (match && match[2] === file) return match[1]
  }
  return null
}

// Downloads `file` of a Node.js release and checks it against that release's checksum list.
// `dest` only appears once verified, so an interrupted download is never taken for a cached one.
async function downloadNodeFile(version, file, dest) {
  const base = `https://nodejs.org/dist/v${version}`
  const shasumsPath = `${dest}.SHASUMS256.txt`
  const partial = `${dest}.partial`
  console.log(`Downloading ${base}/${file}`)
  await downloadFile(`${base}/SHASUMS256.txt`, shasumsPath)
  await downloadFile(`${base}/${file}`, partial)
  const expected = findSha256(fs.readFileSync(shasumsPath, 'utf8'), file)
  const actual = createHash('sha256').update(fs.readFileSync(partial)).digest('hex')
  if (expected !== actual) {
    fs.rmSync(partial, { force: true })
    throw new Error(`SHA-256 mismatch for ${base}/${file}: expected ${expected || 'an entry'}, got ${actual}`)
  }
  fs.renameSync(partial, dest)
}

async function ensureNodeHeaders() {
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

  // Fallback (primarily Windows): fetch official headers for the running Node.js version
  const ver = process.versions.node
  const cacheDir = path.join(os.tmpdir(), `domino-node-headers-v${ver}`)
  const includeDir = path.join(cacheDir, `node-v${ver}`, 'include', 'node')
  if (!fs.existsSync(path.join(includeDir, 'node_api.h'))) {
    fs.mkdirSync(cacheDir, { recursive: true })
    const file = `node-v${ver}-headers.tar.gz`
    const tgz = path.join(cacheDir, file)
    await downloadNodeFile(ver, file, tgz)
    execFileSync('tar', ['-xzf', tgz, '-C', cacheDir], { stdio: 'inherit' })
  }
  if (!fs.existsSync(path.join(includeDir, 'node_api.h'))) {
    throw new Error(`node_api.h not found after downloading headers (checked ${includeDir})`)
  }
  return includeDir
}

async function ensureWindowsNodeLib(arch) {
  if (process.env.NODE_LIB_PATH && fs.existsSync(process.env.NODE_LIB_PATH)) {
    return process.env.NODE_LIB_PATH
  }
  const ver = process.versions.node
  const cacheDir = path.join(os.tmpdir(), `domino-node-lib-v${ver}-${arch}`)
  const libPath = path.join(cacheDir, 'node.lib')
  if (!fs.existsSync(libPath)) {
    fs.mkdirSync(cacheDir, { recursive: true })
    await downloadNodeFile(ver, `win-${arch}/node.lib`, libPath)
  }
  return libPath
}

function findCCompiler(target, targetInfo) {
  if (process.env.CC) return process.env.CC
  if (targetInfo.os === 'win32') {
    for (const cc of ['clang-cl', 'cl']) {
      try {
        execFileSync(cc, ['/?'], { stdio: 'ignore' })
        return cc
      } catch {
        // cl /? may return non-zero even when present; check where
        try {
          execFileSync('where', [cc], { stdio: 'ignore' })
          return cc
        } catch {
          // try next
        }
      }
    }
    throw new Error('Could not find clang-cl or cl on PATH for Windows build')
  }
  for (const cc of cCompilerCandidates(target, targetInfo)) {
    if (toolRuns(cc)) return cc
  }
  throw new Error(`Could not find a C compiler for ${target}; set CC`)
}

function toolRuns(tool) {
  try {
    execFileSync(tool, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function cCompilerCandidates(target, targetInfo) {
  // Apple's compiler driver builds for either architecture with -arch.
  if (targetInfo.os === 'darwin') return ['cc', 'clang']
  const foreignArch = targetInfo.arch !== process.arch || process.platform !== 'linux'
  if (targetInfo.musl) {
    // A plain host compiler would link the addon against glibc.
    if (foreignArch) return [`${target.replace('-unknown', '')}-gcc`, 'clang']
    return isMusl() ? ['clang', 'cc', 'gcc'] : ['musl-gcc', 'clang']
  }
  if (foreignArch) return [`${target.replace('-unknown', '')}-gcc`, 'clang']
  return ['clang', 'cc', 'gcc']
}

function isClang(cc) {
  return /^clang(-\d+)?(\.exe)?$/.test(path.basename(cc))
}

// Compiler flags that select `target` and, for Clang, the linker. Clang takes any target;
// a GCC only builds for the one it was made for.
function linuxCompilerArgs(cc, target, hostTarget) {
  if (!isClang(cc)) return []
  const args = target === hostTarget ? [] : [`--target=${target}`]
  // An old distribution's GNU ld can be too old for the object files a recent Clang writes.
  if (toolRuns('ld.lld')) args.push('-fuse-ld=lld')
  return args
}

function parseArgs(argv) {
  const opts = {
    release: true,
    buildNapi: true,
    buildCli: true,
    outDir: REPO_ROOT,
    target: null,
    cliName: null,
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
    } else if (a === '--target' && argv[i + 1]) {
      opts.target = argv[++i]
    } else if (a === '--cli-name' && argv[i + 1]) {
      opts.cliName = argv[++i]
    } else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/build-napi.js [--release|--dev] [--target TRIPLE] [--napi-only|--cli-only]\n' +
          '                                  [--out-dir DIR] [--cli-name NAME]',
      )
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

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  applyPortableBuildEnv()
  const hostTarget = detectHostTarget()
  const target = opts.target || hostTarget
  const targetInfo = TARGETS[target]
  if (!targetInfo) {
    throw new Error(`Unsupported target '${target}'. Supported: ${Object.keys(TARGETS).join(', ')}`)
  }

  const blood = findBloodBinary()
  const profileArgs = opts.release ? ['--release', '--opt=3', '--lto=full'] : ['--dev']
  const targetArgs = target !== hostTarget ? ['--target', targetInfo.bloodTarget] : []

  fs.mkdirSync(opts.outDir, { recursive: true })

  if (opts.buildNapi) {
    const nodeIncludeDir = await ensureNodeHeaders()
    const cc = findCCompiler(target, targetInfo)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domino-napi-build-'))
    const headerPath = path.join(REPO_ROOT, 'napi', 'domino_ffi.h')
    const nodeOut = path.join(opts.outDir, `domino.${targetInfo.slug}.node`)

    try {
      const napiSrc = path.join(REPO_ROOT, 'napi', 'domino_napi.c')
      const napiInc = path.join(REPO_ROOT, 'napi')
      const optFlag = opts.release ? '-O3' : '-O0'

      if (targetInfo.cdylibName) {
        const cdylibOut = path.join(opts.outDir, targetInfo.cdylibName)
        run(blood, ['build', 'domino', ...profileArgs, ...targetArgs, '--emit', 'cdylib', '-o', cdylibOut])
        const coreSizeMb = (fs.statSync(cdylibOut).size / (1024 * 1024)).toFixed(2)
        console.log(`Built Blood cdylib: ${cdylibOut} (${coreSizeMb} MB)`)

        if (targetInfo.os === 'darwin') {
          const darwinArch = targetInfo.arch === 'arm64' ? 'arm64' : 'x86_64'
          run(cc, [
            optFlag,
            '-arch',
            darwinArch,
            '-fPIC',
            '-bundle',
            '-undefined',
            'dynamic_lookup',
            '-DDOMINO_USE_CDYLIB',
            `-I${nodeIncludeDir}`,
            `-I${napiInc}`,
            napiSrc,
            '-ldl',
            '-o',
            nodeOut,
          ])
        } else if (targetInfo.os === 'win32') {
          const nodeLib = await ensureWindowsNodeLib(targetInfo.arch)
          const winOpt = opts.release ? '/O2' : '/Od'
          run(cc, [
            winOpt,
            // Static C runtime: the addon then loads without the Visual C++ redistributable.
            '/MT',
            '/LD',
            '/DDOMINO_USE_CDYLIB',
            `/Fo${tmpDir}${path.sep}`,
            `/I${nodeIncludeDir}`,
            `/I${napiInc}`,
            napiSrc,
            `/Fe${nodeOut}`,
            '/link',
            `/IMPLIB:${path.join(tmpDir, 'domino_napi.lib')}`,
            nodeLib,
            'kernel32.lib',
          ])
        }
      } else {
        const staticLib = path.join(tmpDir, 'libdomino.a')
        run(blood, [
          'build',
          'domino',
          ...profileArgs,
          ...targetArgs,
          '--emit',
          'staticlib',
          '--emit-header',
          headerPath,
          '-o',
          staticLib,
        ])

        if (targetInfo.os === 'darwin') {
          const darwinArch = targetInfo.arch === 'arm64' ? 'arm64' : 'x86_64'
          run(cc, [
            optFlag,
            '-arch',
            darwinArch,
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
        } else if (targetInfo.os === 'linux') {
          run(cc, [
            ...linuxCompilerArgs(cc, target, hostTarget),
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
            // Node unloads an addon when the last worker thread using it exits, but the engine
            // has registered per-thread exit hooks by then: the thread would jump into unmapped
            // memory. The shim pins itself the same way on macOS and Windows.
            '-Wl,-z,nodelete',
            '-Wl,-z,nopack-relative-relocs',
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
        }
      }

      const sizeMb = (fs.statSync(nodeOut).size / (1024 * 1024)).toFixed(2)
      console.log(`Built N-API addon: ${nodeOut} (${sizeMb} MB)`)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  if (opts.buildCli) {
    const cliName = opts.cliName || `domino${targetInfo.ext || ''}`
    const cliOut = path.join(opts.outDir, cliName)
    run(blood, ['build', 'domino.main', ...profileArgs, ...targetArgs, '-o', cliOut])
    const sizeMb = (fs.statSync(cliOut).size / (1024 * 1024)).toFixed(2)
    console.log(`Built CLI binary: ${cliOut} (${sizeMb} MB)`)
  }
}

module.exports = { TARGETS, applyPortableBuildEnv, cCompilerCandidates, findSha256, linuxCompilerArgs }

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err)
    process.exit(1)
  })
}
