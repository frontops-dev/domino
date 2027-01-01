#!/usr/bin/env python3
"""
Apples-to-apples benchmark suite comparing the original Rust `domino` binary
against the pure-Blood `domino` rewrite (including Blood Oxc Core parser & resolver).

Generates realistic synthetic TypeScript/TSX Nx monorepos at three scales:
  - Small  :  12 projects,   ~60 files (~10k LOC)
  - Medium :  60 projects,  ~600 files (~100k LOC)
  - Large  : 200 projects, ~2,500 files (~420k LOC)

For every benchmark case, verifies 100% identical JSON affected-project output
between Rust and Blood, then runs interleaved timed trials and separate peak RSS
measurements.
"""

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def git(cwd: Path, *args: str):
    subprocess.run(
        ["git", *args],
        cwd=cwd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        check=True,
    )


def make_realistic_ts_module(
    proj_idx: int,
    file_idx: int,
    dep_imports: list[tuple[str, str]],
    extra_ext_dep: str | None = None,
) -> str:
    """Generate ~165 LOC of realistic TypeScript/TSX code with interfaces, generics,
    classes, decorators, template literals, regexes, JSX, and cross-file references."""
    lines: list[str] = []
    if extra_ext_dep:
        lines.append(f"import {{ helper as extHelper }} from '{extra_ext_dep}';")
    lines.append("import { useMemo } from 'react';")
    for alias, sym in dep_imports:
        lines.append(f"import {{ {sym} }} from '{alias}';")
    lines.append("")

    sym_prefix = f"p{proj_idx}_f{file_idx}"
    lines.append(f"export interface {sym_prefix}_Config<T extends Record<string, unknown> = Record<string, unknown>> {{")
    lines.append("  readonly id: string;")
    lines.append("  readonly retries: number;")
    lines.append("  readonly timeoutMs: number;")
    lines.append("  readonly metadata: T;")
    lines.append("  readonly tags?: readonly string[];")
    lines.append("}")
    lines.append("")
    lines.append(f"export type {sym_prefix}_Status = 'idle' | 'loading' | 'ready' | 'failed';")
    lines.append("")
    lines.append(f"export enum {sym_prefix}_Mode {{")
    lines.append("  Fast = 'FAST',")
    lines.append("  Strict = 'STRICT',")
    lines.append("  Legacy = 'LEGACY',")
    lines.append("}")
    lines.append("")
    lines.append(f"const {sym_prefix}_PATTERN = /^@[a-z0-9-]+\\/[a-z0-9._-]+$/i;")
    lines.append("")
    lines.append(f"function {sym_prefix}_internalNormalize(input: string, factor: number): string {{")
    lines.append(f"  const valid = {sym_prefix}_PATTERN.test(input);")
    lines.append("  const prefix = valid ? 'scoped' : 'plain';")
    lines.append("  const score = (input.length * factor) >> 1;")
    lines.append("  return `${prefix}:${input.trim()}:${score}`;")
    lines.append("}")
    lines.append("")
    lines.append(f"export function {sym_prefix}_compute(value: string, cfg?: Partial<{sym_prefix}_Config>): string {{")
    lines.append(f"  let acc = {sym_prefix}_internalNormalize(value, cfg?.retries ?? 3);")
    for _, sym in dep_imports:
        lines.append(f"  acc += '|' + {sym}(acc);")
    if extra_ext_dep:
        lines.append("  acc += '|' + String(extHelper(acc));")
    lines.append("  return acc;")
    lines.append("}")
    lines.append("")
    lines.append(f"export function {sym_prefix}_unusedHelper(n: number): number {{")
    lines.append("  let total = 0;")
    lines.append("  for (let i = 0; i < n; i++) {")
    lines.append("    total += (i * 31) ^ 0x5f;")
    lines.append("  }")
    lines.append("  return total;")
    lines.append("}")
    lines.append("")

    # Generate realistic helper classes and functions to match enterprise file sizes (~165 LOC)
    for k in range(5):
        lines.append(f"export class {sym_prefix}_Service{k} {{")
        lines.append(f"  private readonly mode: {sym_prefix}_Mode;")
        lines.append("  private cache: Map<string, number> = new Map();")
        lines.append("")
        lines.append(f"  constructor(mode: {sym_prefix}_Mode = {sym_prefix}_Mode.Strict) {{")
        lines.append("    this.mode = mode;")
        lines.append("  }")
        lines.append("")
        lines.append(f"  public process(items: readonly string[]): {{ count: number; mode: {sym_prefix}_Mode; digest: string }} {{")
        lines.append("    let sum = 0;")
        lines.append("    const out: string[] = [];")
        lines.append("    for (const item of items) {")
        lines.append(f"      const key = `${{this.mode}}:${{item}}:{k}`;")
        lines.append("      const prev = this.cache.get(key) ?? 0;")
        lines.append("      this.cache.set(key, prev + 1);")
        lines.append("      sum += item.length + prev;")
        lines.append(f"      out.push({sym_prefix}_internalNormalize(item, {k + 1}));")
        lines.append("    }")
        lines.append("    return { count: sum, mode: this.mode, digest: out.join(',') };")
        lines.append("  }")
        lines.append("}")
        lines.append("")

    lines.append(f"export const {sym_prefix}_Widget = (props: {{ title: string; items: string[] }}) => {{")
    lines.append(f"  const label = useMemo(() => {sym_prefix}_compute(props.title), [props.title]);")
    lines.append("  return (")
    lines.append('    <section className="panel" data-kind="card">')
    lines.append("      <h2>{label}</h2>")
    lines.append("      <ul>")
    lines.append("        {props.items.map((it, idx) => (")
    lines.append("          <li key={idx}>{it}</li>")
    lines.append("        ))}")
    lines.append("      </ul>")
    lines.append("    </section>")
    lines.append("  );")
    lines.append("};")
    lines.append("")
    return "\n".join(lines)


def generate_lockfile(num_packages: int = 400, bumped_leaf_ver: str = "1.0.0") -> str:
    """Generate a realistic npm lockfileVersion 3 package-lock.json."""
    packages: dict = {
        "": {
            "name": "bench-monorepo",
            "dependencies": {
                "react": "^18.3.0",
                "ext-core": "^1.0.0",
                "ext-utils": "^1.0.0",
                "ext-unchanged": "^1.0.0",
            },
        },
        "node_modules/react": {
            "version": "18.3.1",
            "integrity": "sha512-react0000000000000000000000000000000",
        },
        "node_modules/ext-core": {
            "version": "1.0.0",
            "dependencies": {"ext-mid": "^1.0.0"},
            "integrity": "sha512-extcore0000000000000000000000000000",
        },
        "node_modules/ext-mid": {
            "version": "1.0.0",
            "dependencies": {"ext-leaf": "^1.0.0"},
            "integrity": "sha512-extmid00000000000000000000000000000",
        },
        "node_modules/ext-leaf": {
            "version": bumped_leaf_ver,
            "integrity": f"sha512-extleaf-{bumped_leaf_ver}",
        },
        "node_modules/ext-utils": {
            "version": "1.0.0",
            "integrity": "sha512-extutils000000000000000000000000000",
        },
        "node_modules/ext-unchanged": {
            "version": "1.0.0",
            "integrity": "sha512-extunchanged00000000000000000000000",
        },
    }
    for i in range(num_packages):
        deps = {f"synth-pkg-{i + 1}": "^1.0.0"} if i + 1 < num_packages and i % 4 != 3 else {}
        packages[f"node_modules/synth-pkg-{i}"] = {
            "version": f"1.{i % 20}.0",
            "dependencies": deps,
            "integrity": f"sha512-synthpkg{i:04d}aaaaaaaaaaaaaaaaaaaaaaaaaa",
        }
    return json.dumps({"name": "bench-monorepo", "lockfileVersion": 3, "packages": packages}, indent=2) + "\n"


def generate_monorepo(root: Path, num_projects: int, files_per_project: int) -> dict:
    """Create a realistic Nx TypeScript/TSX monorepo with layered DAG dependencies:
    - Tier 0 (core libs): 0 .. max(2, N//10)-1
    - Tier 1 (domain libs): depend on 2 core libs
    - Tier 2 (feature libs): depend on 1-2 domain libs + 1 core lib
    - Tier 3 (apps): depend on 2-3 feature libs
    """
    t0 = max(2, num_projects // 10)
    t1 = max(t0 + 2, (num_projects * 35) // 100)
    t2 = max(t1 + 2, (num_projects * 70) // 100)

    paths_map: dict[str, list[str]] = {}
    for p in range(num_projects):
        kind = "libs" if p < t2 else "apps"
        name = f"proj-{p:03d}"
        paths_map[f"@bench/{name}"] = [f"{kind}/{name}/src/index.ts"]
        paths_map[f"@bench/{name}/*"] = [f"{kind}/{name}/src/*"]

    (root / "nx.json").write_text(json.dumps({
        "namedInputs": {
            "sharedGlobals": ["{workspaceRoot}/.nvmrc", "{workspaceRoot}/package-lock.json"],
            "default": ["{projectRoot}/**/*", "sharedGlobals", "!{projectRoot}/**/*.md"],
        }
    }, indent=2) + "\n")
    (root / ".nvmrc").write_text("22\n")
    (root / "package.json").write_text(json.dumps({"name": "bench-monorepo", "private": True}, indent=2) + "\n")
    (root / "package-lock.json").write_text(generate_lockfile(400, "1.0.0"))
    (root / "tsconfig.base.json").write_text(json.dumps({
        "compilerOptions": {
            "baseUrl": ".",
            "target": "ES2022",
            "module": "ESNext",
            "jsx": "react-jsx",
            "paths": paths_map,
        }
    }, indent=2) + "\n")

    total_files = 0
    total_loc = 0
    proj_dirs: list[tuple[str, str]] = []

    for p in range(num_projects):
        kind = "libs" if p < t2 else "apps"
        name = f"proj-{p:03d}"
        rel_dir = f"{kind}/{name}"
        proj_dirs.append((name, rel_dir))
        src_dir = root / rel_dir / "src"
        src_dir.mkdir(parents=True, exist_ok=True)

        (root / rel_dir / "project.json").write_text(json.dumps({
            "name": name,
            "sourceRoot": f"{rel_dir}/src",
            "targets": {
                "build": {"options": {"tsConfig": f"{rel_dir}/tsconfig.json"}}
            }
        }, indent=2) + "\n")
        (root / rel_dir / "tsconfig.json").write_text(json.dumps({
            "extends": "../../tsconfig.base.json",
            "exclude": ["**/*.spec.ts"],
        }, indent=2) + "\n")

        # Determine upstream projects for this tier
        upstream: list[int] = []
        if t0 <= p < t1:
            upstream = [p % t0, (p + 1) % t0]
        elif t1 <= p < t2:
            upstream = [t0 + (p % (t1 - t0)), p % t0]
        elif p >= t2:
            upstream = [t1 + (p % (t2 - t1)), t1 + ((p + 1) % (t2 - t1))]

        barrel_lines: list[str] = []
        for f in range(files_per_project):
            deps: list[tuple[str, str]] = []
            if f == 0:
                for u in upstream:
                    deps.append((f"@bench/proj-{u:03d}", f"p{u}_f0_compute"))
            elif f > 0:
                deps.append((f"./mod_{f - 1}", f"p{p}_f{f - 1}_compute"))
            ext_dep = "ext-core" if (p == 0 and f == 0) else ("ext-utils" if (p == 1 and f == 0) else None)
            content = make_realistic_ts_module(p, f, deps, extra_ext_dep=ext_dep)
            fname = f"mod_{f}.tsx"
            (src_dir / fname).write_text(content)
            barrel_lines.append(f"export * from './mod_{f}';")
            total_files += 1
            total_loc += content.count("\n")

        barrel_txt = "\n".join(barrel_lines) + "\n"
        (src_dir / "index.ts").write_text(barrel_txt)
        total_files += 1
        total_loc += barrel_txt.count("\n")

    git(root, "init")
    git(root, "config", "user.email", "bench@example.com")
    git(root, "config", "user.name", "Bench")
    # Before Git 2.30, `branch -M` fails in a repository without commits.
    git(root, "symbolic-ref", "HEAD", "refs/heads/main")
    git(root, "add", ".")
    git(root, "commit", "-m", "Initial monorepo")

    return {
        "num_projects": num_projects,
        "total_files": total_files,
        "total_loc": total_loc,
        "proj_dirs": proj_dirs,
    }


# Runs a command and prints its wait status and peak RSS.
RSS_HELPER = """
import os, sys
pid = os.fork()
if pid == 0:
    null = os.open(os.devnull, os.O_WRONLY)
    os.dup2(null, 1)
    os.dup2(null, 2)
    try:
        os.execv(sys.argv[1], sys.argv[1:])
    finally:
        os._exit(127)
_, status, usage = os.wait4(pid, 0)
print(status, usage.ru_maxrss)
"""


def measure_peak_rss_kb(cmd: list[str], cwd: Path, env: dict[str, str]) -> int:
    """Peak RSS of `cmd`, which must succeed.

    The kernel counts the memory of the process that forked in the peak of the command it then
    executes, so measuring from this process would report at least its own size, which grows
    with the generated repositories. A bare interpreter in between lowers that floor to its
    own few megabytes, the same for both binaries. A result at the floor (what `/bin/true`
    gives) means "no more than this".
    """
    out = subprocess.run(
        [sys.executable, "-I", "-S", "-c", RSS_HELPER, *cmd],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    status, max_rss = (int(field) for field in out.stdout.split())
    exit_code = os.waitstatus_to_exitcode(status)
    if exit_code != 0:
        raise RuntimeError(f"Command failed with exit code {exit_code}: {cmd}")
    # Linux reports kilobytes, macOS bytes.
    return max_rss // 1024 if sys.platform == "darwin" else max_rss


def bench_case(
    label: str,
    rust_bin: Path,
    blood_bin: Path,
    cwd: Path,
    args: list[str],
    runs: int,
) -> dict:
    env = os.environ.copy()
    env.pop("DOMINO_PROFILE", None)
    env["RUST_LOG"] = "off"

    # 1. Warmup + exact output verification
    r_out = subprocess.run([str(rust_bin), *args], cwd=cwd, capture_output=True, text=True, env=env, check=True)
    b_out = subprocess.run([str(blood_bin), *args], cwd=cwd, capture_output=True, text=True, env=env, check=True)
    rj = sorted(json.loads(r_out.stdout))
    bj = sorted(json.loads(b_out.stdout))
    if rj != bj:
        raise RuntimeError(f"PARITY MISMATCH on {label}!\nRust ({len(rj)}): {rj[:10]}\nBlood ({len(bj)}): {bj[:10]}")

    # 2. Interleaved timing runs
    rust_times: list[float] = []
    blood_times: list[float] = []
    for i in range(runs):
        order = [("rust", rust_bin, rust_times), ("blood", blood_bin, blood_times)]
        if i % 2 == 1:
            order.reverse()
        for _, binary, bucket in order:
            t0 = time.perf_counter()
            subprocess.run([str(binary), *args], cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, check=True)
            t1 = time.perf_counter()
            bucket.append((t1 - t0) * 1000.0)

    # 3. Peak RSS measurements
    rust_rss_mb = measure_peak_rss_kb([str(rust_bin), *args], cwd, env) / 1024.0
    blood_rss_mb = measure_peak_rss_kb([str(blood_bin), *args], cwd, env) / 1024.0

    r_med = statistics.median(rust_times)
    b_med = statistics.median(blood_times)
    speedup = r_med / b_med if b_med > 0 else 0.0

    return {
        "label": label,
        "affected_count": len(bj),
        "rust_med_ms": r_med,
        "rust_min_ms": min(rust_times),
        "blood_med_ms": b_med,
        "blood_min_ms": min(blood_times),
        "speedup": speedup,
        "rust_rss_mb": rust_rss_mb,
        "blood_rss_mb": blood_rss_mb,
    }


def run_scale_suite(
    scale_name: str,
    num_projects: int,
    files_per_project: int,
    rust_bin: Path,
    blood_bin: Path,
    runs: int,
) -> list[dict]:
    results = []
    with tempfile.TemporaryDirectory(prefix=f"domino-bench-{scale_name}-") as td:
        root = Path(td)
        t0 = time.perf_counter()
        meta = generate_monorepo(root, num_projects, files_per_project)
        gen_s = time.perf_counter() - t0
        print(f"\n=== {scale_name}: {meta['num_projects']} projects, {meta['total_files']} TS/TSX files, {meta['total_loc']:,} LOC (generated in {gen_s:.1f}s) ===")

        proj_dirs = meta["proj_dirs"]
        last_idx = num_projects - 1
        last_dir = proj_dirs[last_idx][1]

        # Scenario A: Leaf unused symbol (tests full scan + parse + index, minimal cascade)
        git(root, "checkout", "-b", "bench-leaf")
        leaf_file = root / last_dir / "src" / "mod_0.tsx"
        leaf_file.write_text(leaf_file.read_text().replace("total += (i * 31) ^ 0x5f;", "total += (i * 37) ^ 0x5f;"))
        git(root, "add", ".")
        git(root, "commit", "-m", "Leaf unused change")
        results.append(bench_case(
            f"{scale_name} / leaf-unused",
            rust_bin, blood_bin, root,
            ["affected", "--base", "main", "--json"],
            runs,
        ))
        git(root, "checkout", "main")

        # Scenario B: Core lib-0 internal helper -> deep barrel/transitive cascade
        git(root, "checkout", "-b", "bench-cascade")
        core_file = root / proj_dirs[0][1] / "src" / "mod_0.tsx"
        core_file.write_text(core_file.read_text().replace("const score = (input.length * factor) >> 1;", "const score = (input.length * factor) >> 2;"))
        git(root, "add", ".")
        git(root, "commit", "-m", "Core cascade change")
        results.append(bench_case(
            f"{scale_name} / core-cascade",
            rust_bin, blood_bin, root,
            ["affected", "--base", "main", "--json"],
            runs,
        ))
        git(root, "checkout", "main")

        # Scenario C: Multi-file PR diff (up to 15 changed files across projects)
        git(root, "checkout", "-b", "bench-multifile")
        step = max(1, num_projects // 15)
        changed_n = 0
        for p in range(0, num_projects, step):
            if changed_n >= 15:
                break
            f = root / proj_dirs[p][1] / "src" / "mod_0.tsx"
            f.write_text(f.read_text().replace("return acc;", "return acc + '!';"))
            changed_n += 1
        git(root, "add", ".")
        git(root, "commit", "-m", "Multi-file PR")
        results.append(bench_case(
            f"{scale_name} / multi-file-{changed_n}",
            rust_bin, blood_bin, root,
            ["affected", "--base", "main", "--json"],
            runs,
        ))
        git(root, "checkout", "main")

        # Scenario D: Lockfile full transitive strategy
        git(root, "checkout", "-b", "bench-lockfile")
        (root / "package-lock.json").write_text(generate_lockfile(400, "1.0.1"))
        git(root, "add", ".")
        git(root, "commit", "-m", "Lockfile bump")
        results.append(bench_case(
            f"{scale_name} / lockfile-full",
            rust_bin, blood_bin, root,
            ["affected", "--base", "main", "--lockfile-strategy", "full", "--json"],
            runs,
        ))
        git(root, "checkout", "main")

        # Scenario E: Root tsconfig.base.json narrowed path alias strategy
        git(root, "checkout", "-b", "bench-tsconfig-alias")
        ts_path = root / "tsconfig.base.json"
        ts_path.write_text(ts_path.read_text().replace(
            f'"{proj_dirs[0][1]}/src/index.ts"',
            f'"{proj_dirs[0][1]}/src/mod_0.tsx"',
        ))
        git(root, "add", ".")
        git(root, "commit", "-m", "Root tsconfig single alias edit")
        results.append(bench_case(
            f"{scale_name} / tsconfig-alias",
            rust_bin, blood_bin, root,
            ["affected", "--base", "main", "--root-tsconfig-strategy", "aliases", "--json"],
            runs,
        ))
        git(root, "checkout", "main")

        for r in results:
            print(
                f"  {r['label']:<30} | affected={r['affected_count']:>3} | "
                f"Rust: {r['rust_med_ms']:>7.1f} ms ({r['rust_rss_mb']:>5.1f} MB) | "
                f"Blood: {r['blood_med_ms']:>7.1f} ms ({r['blood_rss_mb']:>5.1f} MB) | "
                f"Speedup: {r['speedup']:>5.2f}x"
            )
    return results


def main():
    parser = argparse.ArgumentParser(description="Benchmark domino Rust vs Blood")
    parser.add_argument("--rust", required=True, help="Path to Rust domino binary")
    parser.add_argument("--blood", required=True, help="Path to Blood domino binary")
    parser.add_argument("--runs", type=int, default=7, help="Interleaved timing runs per case (default: 7)")
    parser.add_argument("--scales", nargs="+", default=["small", "medium", "large"], choices=["small", "medium", "large"])
    args = parser.parse_args()

    rust_bin = Path(args.rust).resolve()
    blood_bin = Path(args.blood).resolve()

    print(f"Rust  binary: {rust_bin} ({rust_bin.stat().st_size / (1024*1024):.2f} MB)")
    print(f"Blood binary: {blood_bin} ({blood_bin.stat().st_size / (1024*1024):.2f} MB)")
    print(f"CPUs: {os.cpu_count()} | Runs per case: {args.runs} (interleaved, after warmup + parity check)")

    all_results = []
    scale_specs = {
        "small":  (12, 4),    # 12 projects, 60 files (~10k LOC)
        "medium": (60, 9),    # 60 projects, 600 files (~100k LOC)
        "large":  (200, 11),  # 200 projects, 2,400 files (~400k LOC)
    }
    for s in args.scales:
        np, fpp = scale_specs[s]
        all_results.extend(run_scale_suite(s.capitalize(), np, fpp, rust_bin, blood_bin, args.runs))

    print("\n================ SUMMARY TABLE ================")
    print(f"{'Scenario':<30} | {'Aff':>3} | {'Rust ms':>8} | {'Blood ms':>8} | {'Speedup':>7} | {'Rust MB':>7} | {'Blood MB':>8}")
    print("-" * 88)
    for r in all_results:
        print(
            f"{r['label']:<30} | {r['affected_count']:>3} | "
            f"{r['rust_med_ms']:>8.1f} | {r['blood_med_ms']:>8.1f} | "
            f"{r['speedup']:>6.2f}x | {r['rust_rss_mb']:>7.1f} | {r['blood_rss_mb']:>8.1f}"
        )


if __name__ == "__main__":
    main()
