#!/usr/bin/env node

const { spawnSync } = require('child_process')
const { platform, arch } = process

const BIN_NAME = 'domino'

const PLATFORMS = {
  win32: {
    x64: {
      musl: `@front-ops/domino-win32-x64-msvc/${BIN_NAME}.exe`,
      gnu: `@front-ops/domino-win32-x64-msvc/${BIN_NAME}.exe`,
    },
    arm64: {
      musl: `@front-ops/domino-win32-arm64-msvc/${BIN_NAME}.exe`,
      gnu: `@front-ops/domino-win32-arm64-msvc/${BIN_NAME}.exe`,
    },
  },
  darwin: {
    x64: {
      musl: `@front-ops/domino-darwin-x64/${BIN_NAME}`,
      gnu: `@front-ops/domino-darwin-x64/${BIN_NAME}`,
    },
    arm64: {
      musl: `@front-ops/domino-darwin-arm64/${BIN_NAME}`,
      gnu: `@front-ops/domino-darwin-arm64/${BIN_NAME}`,
    },
  },
  linux: {
    x64: {
      musl: `@front-ops/domino-linux-x64-musl/${BIN_NAME}`,
      gnu: `@front-ops/domino-linux-x64-gnu/${BIN_NAME}`,
    },
    arm64: {
      musl: `@front-ops/domino-linux-arm64-musl/${BIN_NAME}`,
      gnu: `@front-ops/domino-linux-arm64-gnu/${BIN_NAME}`,
    },
  },
}

const isMusl = () => {
  if (platform !== 'linux') {
    return false
  }

  try {
    const { readFileSync } = require('fs')
    return readFileSync('/usr/bin/ldd', 'utf-8').includes('musl')
  } catch {
    try {
      const { execSync } = require('child_process')
      return execSync('ldd --version', { encoding: 'utf8' }).includes('musl')
    } catch {
      return false
    }
  }
}

const fs = require('fs')
const os = require('os')
const path = require('path')

let binPath = PLATFORMS[platform]?.[arch]?.[isMusl() ? 'musl' : 'gnu']

let resolutionError = null

function resolveBinaryPath() {
  if (binPath) {
    try {
      return require.resolve(binPath)
    } catch (error) {
      // Fall through to local binary lookup in dev checkouts
      resolutionError = error
    }
  }
  const localBin = path.resolve(__dirname, '..', platform === 'win32' ? `${BIN_NAME}.exe` : BIN_NAME)
  if (fs.existsSync(localBin)) {
    return localBin
  }
  return null
}

const resolvedBin = resolveBinaryPath()

if (resolvedBin) {
  try {
    const result = spawnSync(resolvedBin, process.argv.slice(2), {
      shell: false,
      stdio: 'inherit',
      env: process.env,
    })

    if (result.error) {
      throw result.error
    }

    if (result.signal) {
      // A crashed binary has no exit status. Reporting success would let CI skip every project.
      console.error(`domino was terminated by ${result.signal}`)
      process.exitCode = 128 + (os.constants.signals[result.signal] ?? 0)
    } else {
      process.exitCode = result.status ?? 1
    }
  } catch (error) {
    console.error(`Error running domino: ${error.message}`)
    process.exitCode = 1
  }
} else if (resolutionError) {
  // The platform is supported, so its package is missing: an install without optional
  // dependencies, or a node_modules copied from another platform.
  console.error(`Error running domino: ${resolutionError.message}`)
  process.exitCode = 1
} else {
  let target = `${platform}-${arch}`
  if (isMusl()) {
    target = `${target}-musl`
  }
  console.error(
    `The domino CLI package doesn't ship with prebuilt binaries for your platform (${target}) yet. ` +
      'Please create an issue at https://github.com/frontops-dev/domino/issues for support.',
  )
  process.exitCode = 1
}
