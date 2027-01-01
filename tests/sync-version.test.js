const { describe, it } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')

const { syncPackageBlood, syncTypesBlood, syncIndexJs } = require('../scripts/sync-version.js')

const ROOT = path.join(__dirname, '..')

describe('sync-version.js', () => {
  it('sets the package version in package.blood', () => {
    const manifest = 'Package {\n    name: "domino"\n    version: "2.0.6"\n    toolchain: "0.0.23"\n}\n'

    const updated = syncPackageBlood(manifest, '3.0.0-alpha.0')

    assert.match(updated, /^    version: "3\.0\.0-alpha\.0"$/m)
    assert.match(updated, /toolchain: "0\.0\.23"/)
  })

  it('sets pub const VERSION in src/types.blood', () => {
    const src = 'namespace domino\n\npub const VERSION: str = "2.2.2"\n'

    const updated = syncTypesBlood(src, '3.0.0-alpha.0')

    assert.match(updated, /^pub const VERSION: str = "3\.0\.0-alpha\.0"$/m)
  })

  it('rewrites every binding version check in index.js', () => {
    const indexJs = [
      "const bindingPackageVersion = require('@front-ops/domino-darwin-arm64/package.json').version",
      "if (bindingPackageVersion !== '0.7.2' && process.env.NAPI_RS_ENFORCE_VERSION_CHECK) {",
      '  throw new Error(`Native binding package version mismatch, expected 0.7.2 but got ${bindingPackageVersion}. You can reinstall dependencies to fix this issue.`)',
      '}',
    ].join('\n')

    const updated = syncIndexJs(indexJs, '2.1.0')

    assert.match(updated, /bindingPackageVersion !== '2\.1\.0'/)
    assert.match(updated, /expected 2\.1\.0 but got/)
    assert.doesNotMatch(updated, /0\.7\.2/)
  })

  it('handles prerelease versions', () => {
    const indexJs = "if (bindingPackageVersion !== '2.1.0' ) { throw new Error(`expected 2.1.0 but got x`) }"

    const updated = syncIndexJs(indexJs, '3.0.0-alpha.0')

    assert.match(updated, /!== '3\.0\.0-alpha\.0'/)
    assert.match(updated, /expected 3\.0\.0-alpha\.0 but got/)
  })

  it('keeps checked-in package.blood, src/types.blood, and index.js in step with package.json', () => {
    const { version } = require(path.join(ROOT, 'package.json'))
    const pkgBlood = fs.readFileSync(path.join(ROOT, 'package.blood'), 'utf8')
    const typesBlood = fs.readFileSync(path.join(ROOT, 'src', 'types.blood'), 'utf8')
    const indexJs = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8')

    assert.strictEqual(syncPackageBlood(pkgBlood, version), pkgBlood)
    assert.strictEqual(syncTypesBlood(typesBlood, version), typesBlood)
    assert.strictEqual(syncIndexJs(indexJs, version), indexJs)
  })
})
