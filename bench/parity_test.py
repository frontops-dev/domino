#!/usr/bin/env python3
"""
End-to-end Rust-vs-Blood parity test harness for domino.
Runs both binaries side-by-side across 46 real git monorepo scenarios and
asserts identical exit codes, identical affected-project JSON arrays, and
deep JSON equality on the HTML report `#domino-meta` payload.

Without `--rust` only the expected values written in this file are checked. CI runs it
that way on the released binaries.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

passed = 0
failed = 0
failures: list[str] = []


def git(cwd: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout.strip()


def write_files(root: Path, files: dict[str, str]):
    for rel, content in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")


def init_repo(root: Path, files: dict[str, str]):
    write_files(root, files)
    git(root, "init")
    git(root, "config", "user.email", "test@example.com")
    git(root, "config", "user.name", "Test User")
    # Before Git 2.30, `branch -M` fails in a repository without commits.
    git(root, "symbolic-ref", "HEAD", "refs/heads/main")
    git(root, "add", ".")
    git(root, "commit", "-m", "Initial commit")


def commit_changes(root: Path, files: dict[str, str], msg: str = "Change"):
    write_files(root, files)
    git(root, "add", ".")
    git(root, "commit", "-m", msg)


def run_bin(binary: Path, cwd: Path, args: list[str]) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env.pop("DOMINO_PROFILE", None)
    env["RUST_LOG"] = "off"
    return subprocess.run(
        [str(binary), *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        env=env,
    )


def make_checker(rust_bin: Path | None, blood_bin: Path):
    def assert_parity(
        name: str,
        cwd: Path,
        args: list[str],
        expect_projects: list[str] | None = None,
        expect_exit: int = 0,
        expect_stdout: str | None = None,
        expect_stderr: str | None = None,
    ):
        global passed, failed
        b = run_bin(blood_bin, cwd, args)
        r = run_bin(rust_bin, cwd, args) if rust_bin else None

        def fail(reason: str):
            global failed
            failed += 1
            msg = f"  [FAIL] {name}: {reason}"
            print(msg)
            failures.append(msg)

        # An exact code: a crash (negative here, 128+n through a shell) is never an expected failure.
        if b.returncode != expect_exit or (r is not None and r.returncode != expect_exit):
            fail(
                f"exit code blood={b.returncode} rust={r.returncode if r else 'n/a'}, expected {expect_exit}\n"
                f"    blood stderr: {b.stderr.strip()}"
            )
            return
        # The pattern has to match all of stdout, but only somewhere in stderr.
        for who, res in (("blood", b), ("rust", r)):
            if res is None:
                continue
            if expect_stdout is not None and not re.fullmatch(expect_stdout, res.stdout):
                fail(f"{who} stdout {res.stdout!r} does not match {expect_stdout!r}")
                return
            if expect_stderr is not None and not re.search(expect_stderr, res.stderr):
                fail(f"{who} stderr {res.stderr!r} does not match {expect_stderr!r}")
                return

        if "--json" in args:
            bj = sorted(json.loads(b.stdout))
            if r is not None:
                rj = sorted(json.loads(r.stdout))
                if rj != bj:
                    fail(f"JSON mismatch rust={rj} blood={bj}")
                    return
            if expect_projects is not None and bj != sorted(expect_projects):
                fail(f"got {bj}, expected {sorted(expect_projects)}")
                return
            print(f"  [PASS] {name} -> {bj}")
        else:
            print(f"  [PASS] {name} (rc={b.returncode})")
        passed += 1

    return assert_parity


BASE_MONOREPO = {
    "nx.json": "{}\n",
    "tsconfig.base.json": json.dumps({
        "compilerOptions": {
            "baseUrl": ".",
            "paths": {
                "@monorepo/proj1": ["proj1/index.ts"],
                "@monorepo/proj1/*": ["proj1/*"],
                "@monorepo/proj2": ["proj2/index.ts"],
                "@monorepo/proj2/*": ["proj2/*"],
                "@monorepo/proj3": ["proj3/index.ts"],
                "@monorepo/proj3/*": ["proj3/*"],
            }
        }
    }, indent=2) + "\n",
    "tsconfig.json": '{"extends": "./tsconfig.base.json"}\n',
    "proj1/project.json": json.dumps({
        "name": "proj1",
        "sourceRoot": "proj1",
        "targets": {"build": {"options": {"tsConfig": "proj1/tsconfig.json"}}}
    }, indent=2) + "\n",
    "proj1/tsconfig.json": '{"extends": "../tsconfig.base.json"}\n',
    "proj1/index.ts": """export function proj1() {
  return 'proj1';
}

export function unusedFn() {
  return 'unusedFn';
}
""",
    "proj2/project.json": json.dumps({
        "name": "proj2",
        "sourceRoot": "proj2",
        "targets": {"build": {"options": {"tsConfig": "proj2/tsconfig.json"}}}
    }, indent=2) + "\n",
    "proj2/tsconfig.json": '{"extends": "../tsconfig.base.json"}\n',
    "proj2/index.ts": """import { proj1 } from '@monorepo/proj1';

export { proj1 } from '@monorepo/proj1';

export function proj2() {
  proj1();
  return 'proj2';
}

export function anotherFn() {
  return 'anotherFn';
}

const Decorator = () => (target: typeof MyClass) => target;

@Decorator()
export class MyClass {
  constructor() {
    proj1();
  }
}
""",
    "proj2/lazy-loader.tsx": """import { lazy } from 'react';

export const LazyProj1 = lazy(() => import('@monorepo/proj1'));
""",
    "proj3/project.json": json.dumps({
        "name": "proj3",
        "sourceRoot": "proj3",
        "implicitDependencies": ["proj1"],
        "targets": {"build": {"options": {"tsConfig": "proj3/tsconfig.json"}}}
    }, indent=2) + "\n",
    "proj3/tsconfig.json": '{"extends": "../tsconfig.base.json"}\n',
    "proj3/index.ts": """import { anotherFn } from '@monorepo/proj2';

export function proj3() {
  return anotherFn();
}
""",
}


def run_all_tests(rust_bin: Path | None, blood_bin: Path):
    global passed, failed
    assert_parity = make_checker(rust_bin, blood_bin)

    with tempfile.TemporaryDirectory(prefix="domino-parity-") as tmp_root:
        tmp = Path(tmp_root)

        print("=== 1. Core Monorepo & CLI Parity ===")
        r1 = tmp / "core"
        init_repo(r1, BASE_MONOREPO)
        assert_parity("no-changes", r1, ["affected", "--base", "main", "--json"], [])
        assert_parity("all-flag", r1, ["affected", "--all", "--json"], ["proj1", "proj2", "proj3"])
        assert_parity("version-flag", r1, ["--version"], expect_stdout=r"domino \d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?\n")
        assert_parity("invalid-lockfile-strategy", r1, ["affected", "--lockfile-strategy", "bogus"], expect_exit=2, expect_stderr="bogus")

        git(r1, "checkout", "-b", "t-unused")
        commit_changes(r1, {"proj1/index.ts": BASE_MONOREPO["proj1/index.ts"].replace("'unusedFn'", "'unusedFn-mod'")})
        assert_parity("unused-fn-no-lazy-cascade", r1, ["affected", "--base", "main", "--json"], ["proj1", "proj3"])
        git(r1, "checkout", "main")

        git(r1, "checkout", "-b", "t-used")
        commit_changes(r1, {"proj1/index.ts": BASE_MONOREPO["proj1/index.ts"].replace("'proj1'", "'proj1-mod'")})
        assert_parity("exported-fn-cascade", r1, ["affected", "--base", "main", "--json"], ["proj1", "proj2", "proj3"])
        assert_parity("relative-cwd-dot", r1, ["affected", "--base", "main", "--json", "--cwd", "."], ["proj1", "proj2", "proj3"])
        link_path = tmp / "core-symlink"
        os.symlink(r1, link_path)
        assert_parity("symlinked-cwd", tmp, ["affected", "--base", "main", "--json", "--cwd", str(link_path)], ["proj1", "proj2", "proj3"])
        head_sha = git(r1, "rev-parse", "HEAD")
        git(r1, "checkout", "main")
        assert_parity("head-commit-to-commit", r1, ["affected", "--base", "main", "--head", head_sha, "--json"], ["proj1", "proj2", "proj3"])

        git(r1, "checkout", "-b", "t-another")
        commit_changes(r1, {"proj2/index.ts": BASE_MONOREPO["proj2/index.ts"].replace("'anotherFn'", "'anotherFn-mod'")})
        assert_parity("another-fn-proj2-to-proj3", r1, ["affected", "--base", "main", "--json"], ["proj2", "proj3"])
        git(r1, "checkout", "main")

        git(r1, "checkout", "-b", "t-uncommitted")
        (r1 / "proj2/index.ts").write_text(BASE_MONOREPO["proj2/index.ts"].replace("'anotherFn'", "'dirty'"))
        assert_parity("uncommitted-working-tree", r1, ["affected", "--base", "main", "--json"], ["proj2", "proj3"])
        git(r1, "checkout", "--", ".")
        git(r1, "checkout", "main")

        print("\n=== 2. Semantic Tracing (Barrels, Namespaces, Shadowing, Deletions, BOM/CRLF) ===")
        r2 = tmp / "semantic"
        sem_files = {
            "nx.json": "{}\n",
            "tsconfig.base.json": json.dumps({
                "compilerOptions": {
                    "baseUrl": ".",
                    "paths": {
                        "@org/core": ["libs/core/src/index.ts"],
                        "@org/mid": ["libs/mid/src/index.ts"],
                        "@org/app": ["apps/app/src/index.ts"],
                        "@org/ns": ["apps/ns/src/index.ts"],
                        "@org/shadow": ["apps/shadow/src/index.ts"],
                    }
                }
            }, indent=2),
            "libs/core/project.json": json.dumps({"name": "core", "sourceRoot": "libs/core/src"}),
            "libs/core/src/impl.ts": """function internalHelper(x: number): number {
  return x + 1;
}

export function compute(x: number): number {
  return internalHelper(x) * 2;
}

export function unusedCore(): string {
  return 'never-used';
}

export interface CoreConfig {
  retries: number;
  timeout: number;
}

export const CONFIG = {
  alpha: 1,
  beta: 2,
};

export function willBeDeleted(): number {
  return 42;
}
""",
            "libs/core/src/shadow.ts": """function f(value: number) { return value; }
const value = 1;
export const getVal = () => value;
""",
            "libs/core/src/crlf.ts": "\ufeffexport const firstLine = 1;\r\nexport const secondLine = 2;\r\n",
            "libs/core/src/index.ts": """export * from './impl';
export { getVal as renamedVal } from './shadow';
export { firstLine, secondLine } from './crlf';
""",
            "libs/mid/project.json": json.dumps({"name": "mid", "sourceRoot": "libs/mid/src"}),
            "libs/mid/src/index.ts": """import { compute, CONFIG, willBeDeleted, firstLine } from '@org/core';
export const runMid = () => compute(10) + CONFIG.alpha + willBeDeleted() + firstLine;
""",
            "apps/app/project.json": json.dumps({"name": "app", "sourceRoot": "apps/app/src"}),
            "apps/app/src/index.ts": """import { runMid } from '@org/mid';
export function main() { return runMid(); }
""",
            "apps/ns/project.json": json.dumps({"name": "ns-consumer", "sourceRoot": "apps/ns/src"}),
            "apps/ns/src/index.ts": """import * as core from '@org/core';
export type MyCfg = core.CoreConfig;
export function useNs() { return core.compute(5); }
""",
            "apps/shadow/project.json": json.dumps({"name": "shadow-consumer", "sourceRoot": "apps/shadow/src"}),
            "apps/shadow/src/index.ts": """import { renamedVal } from '@org/core';
export const out = () => renamedVal();
""",
        }
        init_repo(r2, sem_files)

        git(r2, "checkout", "-b", "t-internal")
        commit_changes(r2, {"libs/core/src/impl.ts": sem_files["libs/core/src/impl.ts"].replace("x + 1", "x + 99")})
        assert_parity("internal-helper-barrel-ns-cascade", r2, ["affected", "--base", "main", "--json"], ["app", "core", "mid", "ns-consumer"])
        git(r2, "checkout", "main")

        git(r2, "checkout", "-b", "t-ns-unused")
        commit_changes(r2, {"libs/core/src/impl.ts": sem_files["libs/core/src/impl.ts"].replace("'never-used'", "'still-unused'")})
        assert_parity("namespace-import-ignores-unused-member", r2, ["affected", "--base", "main", "--json"], ["core"])
        git(r2, "checkout", "main")

        git(r2, "checkout", "-b", "t-ts-qualified")
        commit_changes(r2, {"libs/core/src/impl.ts": sem_files["libs/core/src/impl.ts"].replace("timeout: number;", "timeout: number;\n  debug?: boolean;")})
        assert_parity("ts-qualified-name-interface", r2, ["affected", "--base", "main", "--json"], ["core", "ns-consumer"])
        git(r2, "checkout", "main")

        git(r2, "checkout", "-b", "t-shadow")
        commit_changes(r2, {"libs/core/src/shadow.ts": sem_files["libs/core/src/shadow.ts"].replace("const value = 1;", "const value = 2;")})
        assert_parity("shadowed-var-aliased-reexport", r2, ["affected", "--base", "main", "--json"], ["core", "shadow-consumer"])
        git(r2, "checkout", "main")

        git(r2, "checkout", "-b", "t-del-member")
        commit_changes(r2, {"libs/core/src/impl.ts": sem_files["libs/core/src/impl.ts"].replace("  beta: 2,\n", "")})
        assert_parity("pure-deletion-object-member", r2, ["affected", "--base", "main", "--json"], ["app", "core", "mid"])
        git(r2, "checkout", "main")

        git(r2, "checkout", "-b", "t-del-fn")
        commit_changes(r2, {"libs/core/src/impl.ts": sem_files["libs/core/src/impl.ts"].replace("\nexport function willBeDeleted(): number {\n  return 42;\n}\n", "\n")})
        assert_parity("pure-deletion-whole-symbol", r2, ["affected", "--base", "main", "--json"], ["app", "core", "mid"])
        git(r2, "checkout", "main")

        git(r2, "checkout", "-b", "t-bom-crlf")
        commit_changes(r2, {"libs/core/src/crlf.ts": "\ufeffexport const firstLine = 999;\r\nexport const secondLine = 2;\r\n"})
        assert_parity("bom-crlf-line1", r2, ["affected", "--base", "main", "--json"], ["app", "core", "mid"])
        git(r2, "checkout", "main")

        print("\n=== 3. Resolution, Excludes, Root Fallback, Shared sourceRoot ===")
        r3 = tmp / "resolve"
        res_files = {
            "nx.json": "{}\n",
            "tsconfig.base.json": '{"compilerOptions": {"baseUrl": "."}}\n',
            "libs/ui/project.json": json.dumps({"name": "ui", "sourceRoot": "libs/ui/src"}),
            "libs/ui/package.json": json.dumps({"name": "@acme/custom-ui"}),
            "libs/ui/jest.config.js": "module.exports = { preset: 'ts-jest' };\n",
            "libs/ui/src/button.tsx": "export const Button = () => <button>ok</button>;\n",
            "libs/ui/src/colors.css.ts": "export const red = '#f00';\n",
            "libs/ui/src/helper.mts": "export const esmHelper = () => 1;\n",
            "libs/ui/src/cjs-util.cts": "export const cjsHelper = () => 2;\n",
            "libs/ui/src/index.ts": """export { Button } from './button.js';
export { red } from './colors.css';
export { esmHelper } from './helper.mjs';
export { cjsHelper } from './cjs-util.cjs';
""",
            "apps/web/project.json": json.dumps({
                "name": "web",
                "sourceRoot": "apps/web/src",
                "targets": {"build": {"options": {"tsConfig": "apps/web/tsconfig.json"}}}
            }),
            "apps/web/tsconfig.json": json.dumps({"exclude": ["**/*.spec.ts"]}),
            "apps/web/src/app.ts": """import { Button, red, esmHelper, cjsHelper } from '@acme/custom-ui';
export const render = () => [Button, red, esmHelper(), cjsHelper()];
""",
            "apps/web/src/only-spec.spec.ts": """import { Button } from '@acme/custom-ui';
export const specCheck = Button;
""",
            "apps/shared-a/project.json": json.dumps({"name": "shared-a", "sourceRoot": "libs/shared/src"}),
            "apps/shared-b/project.json": json.dumps({"name": "shared-b", "sourceRoot": "libs/shared/src"}),
            "libs/shared/src/x.ts": "export const x = 1;\n",
        }
        init_repo(r3, res_files)

        git(r3, "checkout", "-b", "t-ext-tsx")
        commit_changes(r3, {"libs/ui/src/button.tsx": "export const Button = () => <button>new</button>;\n"})
        assert_parity("ext-js-to-tsx-and-pkg-name", r3, ["affected", "--base", "main", "--json"], ["ui", "web"])
        git(r3, "checkout", "main")

        git(r3, "checkout", "-b", "t-ext-css")
        commit_changes(r3, {"libs/ui/src/colors.css.ts": "export const red = '#00f';\n"})
        assert_parity("ext-css-to-css-ts", r3, ["affected", "--base", "main", "--json"], ["ui", "web"])
        git(r3, "checkout", "main")

        git(r3, "checkout", "-b", "t-ext-mts")
        commit_changes(r3, {"libs/ui/src/helper.mts": "export const esmHelper = () => 99;\n"})
        assert_parity("ext-mjs-to-mts", r3, ["affected", "--base", "main", "--json"], ["ui", "web"])
        git(r3, "checkout", "main")

        git(r3, "checkout", "-b", "t-ext-cts")
        commit_changes(r3, {"libs/ui/src/cjs-util.cts": "export const cjsHelper = () => 88;\n"})
        assert_parity("ext-cjs-to-cts", r3, ["affected", "--base", "main", "--json"], ["ui", "web"])
        git(r3, "checkout", "main")

        git(r3, "checkout", "-b", "t-root-fallback")
        commit_changes(r3, {"libs/ui/jest.config.js": "module.exports = { preset: 'ts-jest', verbose: true };\n"})
        assert_parity("root-fallback-outside-sourceroot", r3, ["affected", "--base", "main", "--json"], ["ui"])
        git(r3, "checkout", "main")

        git(r3, "checkout", "-b", "t-shared")
        commit_changes(r3, {"libs/shared/src/x.ts": "export const x = 2;\n"})
        assert_parity("shared-sourceroot", r3, ["affected", "--base", "main", "--json"], ["shared-a", "shared-b"])
        git(r3, "checkout", "main")

        print("\n=== 4. Assets, namedInputs, TargetConfig Deps, Glob Implicit Deps ===")
        r4 = tmp / "nx-features"
        nx_files = {
            "nx.json": json.dumps({
                "namedInputs": {
                    "sharedGlobals": ["{workspaceRoot}/.nvmrc", "{workspaceRoot}/package-lock.json"],
                    "default": ["{projectRoot}/**/*", "sharedGlobals", "!{projectRoot}/**/*.md"]
                }
            }, indent=2),
            ".nvmrc": "22\n",
            "tsconfig.base.json": json.dumps({
                "compilerOptions": {
                    "baseUrl": ".",
                    "paths": {
                        "@f/lib-a": ["libs/lib-a/src/index.ts"],
                        "@f/lib-b": ["libs/lib-b/src/index.ts"],
                    }
                }
            }),
            "libs/lib-a/project.json": json.dumps({"name": "lib-a", "sourceRoot": "libs/lib-a/src"}),
            "libs/lib-a/README.md": "# Lib A\n",
            "libs/lib-a/src/logo.json": '{"icon": "star"}\n',
            "libs/lib-a/src/index.ts": """import logoData from './logo.json';
export const Logo = () => logoData.icon;
""",
            "libs/lib-b/project.json": json.dumps({"name": "lib-b", "sourceRoot": "libs/lib-b/src"}),
            "libs/lib-b/src/index.ts": "export const b = 1;\n",
            "apps/consumer/project.json": json.dumps({
                "name": "consumer",
                "sourceRoot": "apps/consumer/src",
                "targets": {"build": {"dependsOn": [{"target": "build", "projects": ["lib-b"]}]}}
            }),
            "apps/consumer/src/index.ts": """import { Logo } from '@f/lib-a';
export const Page = () => Logo();
""",
            "apps/glob-dep/project.json": json.dumps({
                "name": "glob-dep",
                "sourceRoot": "apps/glob-dep/src",
                "implicitDependencies": ["lib-*", "!lib-a"]
            }),
            "apps/glob-dep/src/index.ts": "export const g = 1;\n",
        }
        init_repo(r4, nx_files)

        git(r4, "checkout", "-b", "t-asset")
        commit_changes(r4, {"libs/lib-a/src/logo.json": '{"icon": "moon"}\n'})
        assert_parity("asset-transitive-cascade", r4, ["affected", "--base", "main", "--json"], ["consumer", "lib-a"])
        git(r4, "checkout", "main")

        git(r4, "checkout", "-b", "t-negated")
        commit_changes(r4, {"libs/lib-a/README.md": "# Updated docs\n"})
        assert_parity("named-inputs-negation", r4, ["affected", "--base", "main", "--json"], [])
        git(r4, "checkout", "main")

        git(r4, "checkout", "-b", "t-global")
        commit_changes(r4, {".nvmrc": "24\n"})
        assert_parity("shared-globals-all", r4, ["affected", "--base", "main", "--json"], ["consumer", "glob-dep", "lib-a", "lib-b"])
        git(r4, "checkout", "main")

        git(r4, "checkout", "-b", "t-target-glob")
        commit_changes(r4, {"libs/lib-b/src/index.ts": "export const b = 2;\n"})
        assert_parity("target-config-and-glob-implicit", r4, ["affected", "--base", "main", "--json"], ["consumer", "glob-dep", "lib-b"])
        git(r4, "checkout", "main")

        print("\n=== 5. Lockfile Strategies (npm, pnpm multi-doc, yarn classic, yarn berry, bun) ===")
        r5a = tmp / "lock-npm"
        npm_lock_base = json.dumps({
            "lockfileVersion": 3,
            "packages": {
                "": {"dependencies": {"direct-lib": "^1.0.0", "untouched": "^1.0.0"}},
                "node_modules/direct-lib": {"version": "1.0.0", "dependencies": {"deep-dep": "^1.0.0"}},
                "node_modules/deep-dep": {"version": "1.0.0"},
                "node_modules/untouched": {"version": "1.0.0"},
            }
        }, indent=2)
        npm_lock_changed = json.dumps({
            "lockfileVersion": 3,
            "packages": {
                "": {"dependencies": {"direct-lib": "^1.0.0", "untouched": "^1.0.0"}},
                "node_modules/direct-lib": {"version": "1.0.0", "dependencies": {"deep-dep": "^1.0.0"}},
                "node_modules/deep-dep": {"version": "1.0.1"},
                "node_modules/untouched": {"version": "1.0.0"},
            }
        }, indent=2)
        init_repo(r5a, {
            "nx.json": json.dumps({
                "namedInputs": {
                    "sharedGlobals": ["{workspaceRoot}/package-lock.json"],
                    "default": ["{projectRoot}/**/*", "sharedGlobals"]
                }
            }),
            "tsconfig.base.json": json.dumps({"compilerOptions": {"baseUrl": ".", "paths": {"@l/lib": ["libs/lib/src/index.ts"]}}}),
            "package-lock.json": npm_lock_base,
            "libs/lib/project.json": json.dumps({"name": "lib", "sourceRoot": "libs/lib/src"}),
            "libs/lib/src/index.ts": "import { x } from 'direct-lib';\nexport const wrap = () => x();\n",
            "apps/app/project.json": json.dumps({"name": "app", "sourceRoot": "apps/app/src"}),
            "apps/app/src/index.ts": "import { wrap } from '@l/lib';\nexport const main = () => wrap();\n",
            "apps/other/project.json": json.dumps({"name": "other", "sourceRoot": "apps/other/src"}),
            "apps/other/src/index.ts": "import { y } from 'untouched';\nexport const o = () => y();\n",
        })
        git(r5a, "checkout", "-b", "t-npm")
        commit_changes(r5a, {"package-lock.json": npm_lock_changed})
        assert_parity("npm-lockfile-direct-exempts-global", r5a, ["affected", "--base", "main", "--lockfile-strategy", "direct", "--json"], ["lib"])
        assert_parity("npm-lockfile-full-transitive", r5a, ["affected", "--base", "main", "--lockfile-strategy", "full", "--json"], ["app", "lib"])
        assert_parity("npm-lockfile-none-keeps-global", r5a, ["affected", "--base", "main", "--lockfile-strategy", "none", "--json"], ["app", "lib", "other"])

        r5b = tmp / "lock-pnpm"
        pnpm_base = """---
lockfileVersion: '9.0'
packages:
  pm-tool@1.0.0: {}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      zod:
        version: 3.22.0
packages:
  zod@3.22.0:
    resolution: {integrity: sha512-aaa}
"""
        pnpm_mod = pnpm_base.replace("3.22.0", "3.23.0").replace("sha512-aaa", "sha512-bbb")
        init_repo(r5b, {
            "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
            "pnpm-lock.yaml": pnpm_base,
            "packages/a/package.json": '{"name": "pkg-a"}\n',
            "packages/a/index.ts": "import { z } from 'zod';\nexport const s = z;\n",
            "packages/b/package.json": '{"name": "pkg-b"}\n',
            "packages/b/index.ts": "export const b = 1;\n",
        })
        git(r5b, "checkout", "-b", "t-pnpm")
        commit_changes(r5b, {"pnpm-lock.yaml": pnpm_mod})
        assert_parity("pnpm-multidoc-lockfile-and-generic-ws", r5b, ["affected", "--base", "main", "--lockfile-strategy", "direct", "--json"], ["pkg-a"])

        r5c = tmp / "lock-yarn-berry"
        yb_base = """__metadata:
  version: 8
  cacheKey: 10c0

"lodash@npm:^4.17.21":
  version: 4.17.21
  resolution: "lodash@npm:4.17.21"
  checksum: 10c0/aaa
"""
        yb_cachekey_only = yb_base.replace("cacheKey: 10c0", "cacheKey: 11c0").replace("10c0/aaa", "11c0/bbb")
        init_repo(r5c, {
            "package.json": '{"name": "root", "workspaces": ["packages/*"], "dependencies": {"lodash": "^4.17.21"}}\n',
            "yarn.lock": yb_base,
            "packages/a/package.json": '{"name": "ya"}\n',
            "packages/a/index.ts": "import _ from 'lodash';\nexport const u = _;\n",
        })
        git(r5c, "checkout", "-b", "t-yb-scope")
        commit_changes(r5c, {"yarn.lock": yb_cachekey_only})
        assert_parity("yarn-berry-cachekey-scope-no-false-positive", r5c, ["affected", "--base", "main", "--lockfile-strategy", "direct", "--json"], [])
        git(r5c, "checkout", "main")
        git(r5c, "checkout", "-b", "t-yb-ver")
        commit_changes(r5c, {"yarn.lock": yb_base.replace("version: 4.17.21", "version: 4.17.22")})
        assert_parity("yarn-berry-version-bump", r5c, ["affected", "--base", "main", "--lockfile-strategy", "direct", "--json"], ["ya"])

        r5c2 = tmp / "lock-yarn-classic"
        yc_base = """# yarn lockfile v1

"@scope/top@^1.0.0":
  version "1.0.0"
  integrity sha512-top1
  dependencies:
    leaf "^2.0.0"

leaf@^2.0.0:
  version "2.0.0"
  integrity sha512-leaf1
"""
        yc_mod = yc_base.replace('version "2.0.0"', 'version "2.0.1"').replace("sha512-leaf1", "sha512-leaf2")
        init_repo(r5c2, {
            "package.json": '{"name": "root", "workspaces": ["packages/*"], "dependencies": {"@scope/top": "^1.0.0"}}\n',
            "yarn.lock": yc_base,
            "packages/a/package.json": '{"name": "yca"}\n',
            "packages/a/index.ts": "import { fn } from '@scope/top/sub';\nexport const x = fn;\n",
            "packages/b/package.json": '{"name": "ycb"}\n',
            "packages/b/index.ts": "export const y = 1;\n",
        })
        git(r5c2, "checkout", "-b", "t-yc")
        commit_changes(r5c2, {"yarn.lock": yc_mod})
        assert_parity("yarn-classic-v1-scoped-subpath-transitive", r5c2, ["affected", "--base", "main", "--lockfile-strategy", "direct", "--json"], ["yca"])

        r5d = tmp / "lock-bun"
        bun_base = """{
  // bun lockfile comment
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "dependencies": {
        "chalk": "^5.0.0"
      }
    }
  },
  "packages": {
    "chalk": ["chalk@5.0.0", "", {}, "sha512-aaa"]
  }
}
"""
        bun_mod = bun_base.replace("chalk@5.0.0", "chalk@5.3.0")
        init_repo(r5d, {
            "package.json": '{"name": "root", "workspaces": ["packages/*"]}\n',
            "bun.lock": bun_base,
            "packages/cli/package.json": '{"name": "bun-cli"}\n',
            "packages/cli/index.ts": "import chalk from 'chalk';\nexport const c = chalk;\n",
            "packages/util/package.json": '{"name": "bun-util"}\n',
            "packages/util/index.ts": "export const u = 1;\n",
        })
        git(r5d, "checkout", "-b", "t-bun")
        commit_changes(r5d, {"bun.lock": bun_mod})
        assert_parity("bun-jsonc-lockfile", r5d, ["affected", "--base", "main", "--lockfile-strategy", "direct", "--json"], ["bun-cli"])

        print("\n=== 6. Turborepo (turbo.jsonc), Rush, Git Rename, Tsconfig Exclude ===")
        r6a = tmp / "turbo"
        init_repo(r6a, {
            "package.json": '{"name": "root", "workspaces": ["packages/*"]}\n',
            "turbo.jsonc": '// turbo config\n{"globalDependencies": [".env.shared"],}\n',
            ".env.shared": "FOO=1\n",
            "packages/web/package.json": '{"name": "web"}\n',
            "packages/web/index.ts": "export const w = 1;\n",
            "packages/api/package.json": '{"name": "api"}\n',
            "packages/api/index.ts": "export const a = 1;\n",
        })
        git(r6a, "checkout", "-b", "t-turbo")
        commit_changes(r6a, {".env.shared": "FOO=2\n"})
        assert_parity("turbo-jsonc-global-deps", r6a, ["affected", "--base", "main", "--json"], ["api", "web"])

        r6b = tmp / "rush"
        init_repo(r6b, {
            "rush.json": '{"projects": [{"packageName": "@r/a", "projectFolder": "apps/a"}, {"packageName": "@r/b", "projectFolder": "libs/b"}]}\n',
            "apps/a/src/index.ts": "import { b } from '../../../libs/b/src/index';\nexport const a = () => b();\n",
            "libs/b/src/index.ts": "export const b = () => 1;\n",
        })
        git(r6b, "checkout", "-b", "t-rush")
        commit_changes(r6b, {"libs/b/src/index.ts": "export const b = () => 2;\n"})
        assert_parity("rush-workspace-and-relative-import", r6b, ["affected", "--base", "main", "--json"], ["@r/a", "@r/b"])

        git(r6b, "checkout", "main")
        git(r6b, "checkout", "-b", "t-rename")
        git(r6b, "mv", "libs/b/src/index.ts", "apps/a/src/moved.ts")
        git(r6b, "commit", "-m", "Move file across projects")
        assert_parity("git-rename-across-projects", r6b, ["affected", "--base", "main", "--json"], ["@r/a", "@r/b"])

        r6c = tmp / "ts-exclude"
        init_repo(r6c, {
            "nx.json": "{}\n",
            "tsconfig.base.json": json.dumps({"compilerOptions": {"baseUrl": ".", "paths": {"@e/lib": ["libs/lib/src/index.ts"]}}}),
            "libs/lib/project.json": json.dumps({"name": "lib", "sourceRoot": "libs/lib/src"}),
            "libs/lib/src/index.ts": "export const helper = () => 1;\n",
            "apps/app/project.json": json.dumps({
                "name": "app",
                "sourceRoot": "apps/app/src",
                "targets": {"build": {"options": {"tsConfig": "apps/app/tsconfig.json"}}}
            }),
            "apps/app/tsconfig.json": json.dumps({"exclude": ["**/*.spec.ts"]}),
            "apps/app/src/index.ts": "export const main = 1;\n",
            "apps/app/src/app.spec.ts": "import { helper } from '@e/lib';\nexport const test = helper();\n",
        })
        git(r6c, "checkout", "-b", "t-excl")
        commit_changes(r6c, {"libs/lib/src/index.ts": "export const helper = () => 2;\n"})
        assert_parity("tsconfig-exclude-suppresses-spec-propagation", r6c, ["affected", "--base", "main", "--json"], ["lib"])

        print("\n=== 7. Root tsconfig.base.json Strategies ===")
        r7 = tmp / "root-ts"
        r7_ts_base = json.dumps({
            "compilerOptions": {
                "baseUrl": ".",
                "paths": {
                    "@p/alpha": ["libs/alpha/src/index.ts"],
                    "@p/beta/*": ["libs/beta/src/*"],
                }
            }
        }, indent=2)
        init_repo(r7, {
            "nx.json": "{}\n",
            "tsconfig.base.json": r7_ts_base,
            "libs/alpha/project.json": json.dumps({"name": "alpha", "sourceRoot": "libs/alpha/src"}),
            "libs/alpha/src/index.ts": "export const a = 1;\n",
            "libs/beta/project.json": json.dumps({"name": "beta", "sourceRoot": "libs/beta/src"}),
            "libs/beta/src/util.ts": "export const u = 1;\n",
            "apps/uses-alpha/project.json": json.dumps({"name": "uses-alpha", "sourceRoot": "apps/uses-alpha/src"}),
            "apps/uses-alpha/src/index.ts": "import { a } from '@p/alpha';\nexport const x = a;\n",
            "apps/uses-beta/project.json": json.dumps({"name": "uses-beta", "sourceRoot": "apps/uses-beta/src"}),
            "apps/uses-beta/src/index.ts": "const mod = require('@p/beta/util');\nexport const y = mod;\n",
            "apps/downstream-beta/project.json": json.dumps({"name": "downstream-beta", "sourceRoot": "apps/downstream-beta/src"}),
            "apps/downstream-beta/src/index.ts": "import { y } from '../../uses-beta/src/index';\nexport const z = y;\n",
            "apps/unrelated/project.json": json.dumps({"name": "unrelated", "sourceRoot": "apps/unrelated/src"}),
            "apps/unrelated/src/index.ts": "export const solo = 1;\n",
        })
        git(r7, "checkout", "-b", "t-alias-alpha")
        commit_changes(r7, {"tsconfig.base.json": r7_ts_base.replace("libs/alpha/src/index.ts", "libs/alpha/src/v2.ts")})
        assert_parity("root-tsconfig-aliases-narrowed", r7, ["affected", "--base", "main", "--root-tsconfig-strategy", "aliases", "--json"], ["uses-alpha"])
        assert_parity("root-tsconfig-all-strategy", r7, ["affected", "--base", "main", "--root-tsconfig-strategy", "all", "--json"], ["alpha", "beta", "downstream-beta", "unrelated", "uses-alpha", "uses-beta"])
        assert_parity("root-tsconfig-none-strategy", r7, ["affected", "--base", "main", "--root-tsconfig-strategy", "none", "--json"], [])
        git(r7, "checkout", "main")

        git(r7, "checkout", "-b", "t-alias-beta-unstructured")
        commit_changes(r7, {"tsconfig.base.json": r7_ts_base.replace("libs/beta/src/*", "libs/beta/v2/*")})
        assert_parity("root-tsconfig-unstructured-require-cascade", r7, ["affected", "--base", "main", "--root-tsconfig-strategy", "aliases", "--json"], ["downstream-beta", "uses-beta"])
        git(r7, "checkout", "main")

        git(r7, "checkout", "-b", "t-compiler-opt")
        commit_changes(r7, {"tsconfig.base.json": r7_ts_base.replace('"baseUrl": "."', '"baseUrl": ".", "strict": true')})
        assert_parity("root-tsconfig-compiler-option-fallback-all", r7, ["affected", "--base", "main", "--root-tsconfig-strategy", "aliases", "--json"], ["alpha", "beta", "downstream-beta", "unrelated", "uses-alpha", "uses-beta"])
        git(r7, "checkout", "main")

        print("\n=== 8. HTML Report & #domino-meta Exact Deep Parity ===")
        git(r1, "checkout", "t-used")
        blood_html = tmp / "blood-report.html"
        br = run_bin(blood_bin, r1, ["affected", "--base", "main", "--report", str(blood_html), "--json"])
        assert br.returncode == 0
        bm_match = re.search(r'<script type="application/json" id="domino-meta">(.*?)</script>', blood_html.read_text(), re.S)
        assert bm_match is not None
        bm = json.loads(bm_match.group(1))
        bm.pop("runStartedAtUnixSecs", None)

        if rust_bin is not None:
            rust_html = tmp / "rust-report.html"
            rr = run_bin(rust_bin, r1, ["affected", "--base", "main", "--report", str(rust_html), "--json"])
            assert rr.returncode == 0
            rm_match = re.search(r'<script type="application/json" id="domino-meta">(.*?)</script>', rust_html.read_text(), re.S)
            assert rm_match is not None
            rm = json.loads(rm_match.group(1))
            rm.pop("runStartedAtUnixSecs", None)
            if rm == bm:
                passed += 1
                print("  [PASS] html-report-meta-deep-equality -> identical causes, totals, and version!")
            else:
                failed += 1
                msg = f"  [FAIL] html-report-meta-deep-equality:\n    rust : {json.dumps(rm, indent=2)}\n    blood: {json.dumps(bm, indent=2)}"
                print(msg)
                failures.append(msg)
        else:
            if sorted(p["name"] for p in bm["projects"]) == ["proj1", "proj2", "proj3"]:
                passed += 1
                print("  [PASS] html-report-meta-valid")
            else:
                failed += 1
                failures.append("  [FAIL] html-report-meta-valid")

        def assert_meta_parity(name: str, repo_dir: Path, expected_symbols: list[str]):
            global passed, failed
            b_html = tmp / f"blood-{name}.html"
            b_res = run_bin(blood_bin, repo_dir, ["affected", "--base", "main", "--report", str(b_html), "--json"])
            assert b_res.returncode == 0, b_res.stderr
            b_match = re.search(r'<script type="application/json" id="domino-meta">(.*?)</script>', b_html.read_text(), re.S)
            assert b_match is not None
            b_meta = json.loads(b_match.group(1))
            b_meta.pop("runStartedAtUnixSecs", None)

            direct_syms = [
                c.get("symbol")
                for p in b_meta.get("projects", [])
                for c in p.get("causes", [])
                if c.get("type") == "direct_change"
            ]
            if rust_bin is not None:
                r_html = tmp / f"rust-{name}.html"
                r_res = run_bin(rust_bin, repo_dir, ["affected", "--base", "main", "--report", str(r_html), "--json"])
                assert r_res.returncode == 0, r_res.stderr
                r_match = re.search(r'<script type="application/json" id="domino-meta">(.*?)</script>', r_html.read_text(), re.S)
                assert r_match is not None
                r_meta = json.loads(r_match.group(1))
                r_meta.pop("runStartedAtUnixSecs", None)
                if r_meta == b_meta and direct_syms == expected_symbols:
                    passed += 1
                    print(f"  [PASS] {name} -> symbols={direct_syms}")
                else:
                    failed += 1
                    msg = f"  [FAIL] {name}: symbols={direct_syms} expected={expected_symbols}\n    rust : {json.dumps(r_meta, indent=2)}\n    blood: {json.dumps(b_meta, indent=2)}"
                    print(msg)
                    failures.append(msg)
            else:
                if direct_syms == expected_symbols:
                    passed += 1
                    print(f"  [PASS] {name} -> symbols={direct_syms}")
                else:
                    failed += 1
                    msg = f"  [FAIL] {name}: symbols={direct_syms} expected={expected_symbols}"
                    print(msg)
                    failures.append(msg)

        r8 = tmp / "repo_multiline_generics"
        generic_fn_v1 = (
            "function transformEntry<\n"
            "  T extends { readonly url?: string; readonly body?: unknown; readonly headers?: unknown },\n"
            ">(entry: T): T {\n"
            "  return { ...entry };\n"
            "}\n"
            "export { transformEntry };\n"
        )
        generic_iface_v1 = (
            "type ProviderDef = { name: string };\n"
            "type Schema = { kind: string };\n"
            "type ExtractPath<T> = T;\n"
            "type NoInfer<T> = T;\n"
            "type AuthFn<P, D> = (p: P, d: D) => boolean;\n"
            "interface BasePage<P, D, Pr, S> {\n"
            "  auth: AuthFn<P, D>;\n"
            "  fetch: () => D;\n"
            "  render: () => void;\n"
            "  update: () => void;\n"
            "  providers: Pr;\n"
            "  schema: S;\n"
            "}\n"
            "interface PageProperties<\n"
            "  TParams,\n"
            "  TData,\n"
            "  TProviders extends ProviderDef | undefined = ProviderDef | undefined,\n"
            "  TSchema extends Schema | undefined = undefined,\n"
            "  TInferred extends NoInfer<ExtractPath<TData>> = NoInfer<\n"
            "    ExtractPath<TData>\n"
            "  >,\n"
            "> extends Omit<\n"
            "      BasePage<TParams, TData, TProviders, TSchema>,\n"
            "      'auth' | 'fetch' | 'render' | 'update'\n"
            "    >,\n"
            "    Partial<\n"
            "      Pick<BasePage<TParams, TData, TProviders, TSchema>, 'providers'>\n"
            "    > {\n"
            "  readonly auth?: AuthFn<TParams, TData>;\n"
            "}\n"
            "export type { PageProperties };\n"
        )
        init_repo(r8, {
            "nx.json": "{}",
            "libs/core/project.json": json.dumps({"name": "core", "sourceRoot": "libs/core/src"}),
            "libs/core/src/entry.ts": generic_fn_v1,
            "libs/core/src/page.ts": generic_iface_v1,
        })

        git(r8, "checkout", "-b", "t-generic-fn")
        commit_changes(r8, {
            "libs/core/src/entry.ts": generic_fn_v1.replace(">(entry: T): T {", ">(entry: Readonly<T>): T {"),
        })
        assert_meta_parity("html-report-meta-multiline-generic-function", r8, ["transformEntry"])
        git(r8, "checkout", "main")

        git(r8, "checkout", "-b", "t-generic-iface")
        commit_changes(r8, {
            "libs/core/src/page.ts": (
                generic_iface_v1
                .replace("> extends Omit<", "> extends Omit< /* c1 */")
                .replace("    >,", "    >, /* c2 */")
                .replace("    > {", "    > { /* c3 */")
            ),
        })
        assert_meta_parity(
            "html-report-meta-multiline-generic-interface",
            r8,
            ["PageProperties", "PageProperties", "PageProperties"],
        )
        git(r8, "checkout", "main")

    print("\n==========================================")
    print(f"PARITY SUMMARY: {passed} passed, {failed} failed")
    print("==========================================")
    if failures:
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description="Run 46-case Rust-vs-Blood parity suite for domino")
    parser.add_argument("--blood", required=True, help="Path to Blood domino binary")
    parser.add_argument("--rust", default=None, help="Optional path to Rust domino binary for differential comparison")
    args = parser.parse_args()
    run_all_tests(Path(args.rust).resolve() if args.rust else None, Path(args.blood).resolve())


if __name__ == "__main__":
    main()
