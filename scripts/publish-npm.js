#!/usr/bin/env node
'use strict'

// Publishes all generated platform packages under ./npm/* followed by the root
// package. Idempotent: skips any package@version already visible on npm.
//
// Usage: node scripts/publish-npm.js [--tag <dist-tag>] [--dry-run] [--no-provenance]

const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = { tag: null, dryRun: false, provenance: true }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i]
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--no-provenance') opts.provenance = false
    else throw new Error(`Unknown argument: ${a}`)
  }
  return opts
}

function isPublished(name, version) {
  const res = spawnSync('npm', ['view', `${name}@${version}`, 'version', '--prefer-online'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
  return res.status === 0 && res.stdout.trim() === version
}

function publishDir(dir, opts) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  if (!opts.dryRun && isPublished(pkg.name, pkg.version)) {
    console.log(`Skipping ${pkg.name}@${pkg.version} (already published)`)
    return
  }
  const args = ['publish', '--access', 'public']
  if (opts.tag) {
    args.push('--tag', opts.tag)
  }
  if (opts.provenance && !opts.dryRun) {
    args.push('--provenance')
  }
  if (opts.dryRun) {
    args.push('--dry-run')
  }
  console.log(`+ (cd ${path.relative(REPO_ROOT, dir) || '.'} && npm ${args.join(' ')})`)
  execFileSync('npm', args, {
    cwd: dir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const npmDir = path.join(REPO_ROOT, 'npm')

  if (fs.existsSync(npmDir)) {
    const entries = fs
      .readdirSync(npmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(npmDir, d.name, 'package.json')))
      .map((d) => path.join(npmDir, d.name))
      .sort()

    for (const dir of entries) {
      publishDir(dir, opts)
    }
  }

  publishDir(REPO_ROOT, opts)
}

main()
