#!/usr/bin/env node

// Copies the package.json version into the files that repeat it: package.blood,
// src/types.blood (compiled into --version and report headers), and the native-binding
// version checks in index.js (enforced when NAPI_RS_ENFORCE_VERSION_CHECK is set).

const fs = require('fs')
const path = require('path')

const PACKAGE_BLOOD_VERSION = /^(\s*version\s*:\s*)".*"/m
const TYPES_BLOOD_VERSION = /^(pub const VERSION:\s*str\s*=\s*)".*"/m
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`
const BINDING_CHECK = new RegExp(String.raw`(bindingPackageVersion !== ')${VERSION}(')`, 'g')
const BINDING_MESSAGE = new RegExp(String.raw`(expected )${VERSION}( but got)`, 'g')

function syncPackageBlood(manifest, version) {
  if (!PACKAGE_BLOOD_VERSION.test(manifest)) {
    throw new Error('No version field found in package.blood')
  }
  return manifest.replace(PACKAGE_BLOOD_VERSION, `$1"${version}"`)
}

function syncTypesBlood(source, version) {
  if (!TYPES_BLOOD_VERSION.test(source)) {
    throw new Error('No pub const VERSION found in src/types.blood')
  }
  return source.replace(TYPES_BLOOD_VERSION, `$1"${version}"`)
}

function syncIndexJs(indexJs, version) {
  if (!new RegExp(BINDING_CHECK.source).test(indexJs)) {
    throw new Error('No native binding version check found in index.js')
  }
  return indexJs.replace(BINDING_CHECK, `$1${version}$2`).replace(BINDING_MESSAGE, `$1${version}$2`)
}

function syncFile(filePath, sync, version) {
  const name = path.relative(path.resolve(__dirname, '..'), filePath)
  const current = fs.readFileSync(filePath, 'utf8')
  const updated = sync(current, version)

  if (current === updated) {
    console.log(`${name} already at ${version}`)
  } else {
    fs.writeFileSync(filePath, updated)
    console.log(`${name} version synced to ${version}`)
  }
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..')
  const version = require(path.join(root, 'package.json')).version

  try {
    syncFile(path.join(root, 'package.blood'), syncPackageBlood, version)
    syncFile(path.join(root, 'src', 'types.blood'), syncTypesBlood, version)
    syncFile(path.join(root, 'index.js'), syncIndexJs, version)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}

module.exports = { syncPackageBlood, syncTypesBlood, syncIndexJs }
