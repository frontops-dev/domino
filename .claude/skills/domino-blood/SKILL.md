---
name: domino-blood
description: Lessons for changing domino's Blood code, its Node addon and its release builds. Use together with the `blood` skill when a task touches `src/**/*.blood`, `napi/`, `scripts/build-napi.js`, the parser or resolver, or a Blood build failure in CI.
---

# Blood in domino

The `blood` skill covers the language. This one covers what has gone wrong in this repository.
Architecture and commands are in `CLAUDE.md`.

A project that is silently not reported is the worst bug domino can have: CI then skips work it
needed. When a case is unclear, report too much, or warn.

## Compiler

- Clone a slice **before** passing it to a function whose result you return or store. Cloning the
  result is still refused with `view_escapes`:

  ```blood
  let rest: str = pat[start..pat.len()].clone()
  out.push(trim_trailing_slash(rest))
  ```

  The same goes for a name bound by `is .Some(x)`: copy it first. Use `.to_owned()` for a view, such as
  what `Map.get_view` returns, and `.clone()` for an owned value.
- Check new names against the reserved words: `requires`, `ensures`, `needs`, `region`, `race` and
  `linear` are among them.
- `std.sys.Fs.read_text` fails on invalid UTF-8. Use `read_text_lossy` (`src/utils.blood`) for files
  from the user's repository, so one bad byte does not drop a file.
- Follow the surrounding code where it differs from the `blood` skill, such as written types and
  suffixes (`let i: u64 = 0u64`).
- If the toolchain is not available, say that the code has not been compiled. CI compiles it.

## Parser (`src/oxc/`)

- Test the code **after** new syntax as well. A construct that is read wrongly usually loses the
  exports and references that follow it, not its own.
- Test the neighbours: no semicolons, a comment or newline in the middle, and use inside a template,
  JSX, a class field and the true branch of `?:`.
- A failed speculative parse restores everything (`checkpoint` / `rollback`) and is remembered in
  `spec_failures`. Without that, nesting takes exponential time.
- Past `MAX_PARSE_DEPTH`, call `skip_deep`. It records every name it passes. Never just return.
- Every loop over tokens moves forward on every path.

## Resolver, workspace and lockfile

- Write tests where the project name, the package name and the import specifier all differ, and with
  scope-level aliases (`@acme/*`, `@/*`).
- Normalise roots and globs before comparing: `./packages/*`, `packages/*/`, `.` and absolute paths
  all occur.
- A build leaves `dist/` files on disk. They must not hide the source entry. The file index ignores
  `.gitignore`, so an indexed `lib/*.js` may be a build too.
- `${configDir}` means the directory of the project, also when it is inherited. Never share what such a
  tsconfig resolves to between projects.
- An unreadable manifest is an error. "No projects" looks the same as "nothing affected".

## Node addon and builds

- The Linux addon links with `-Wl,-z,nodelete`. Node unloads an addon when its last worker thread
  exits, while the engine still has thread exit hooks registered, and the process crashes.
- Release builds need `BLOOD_CPU=generic` and `BLOOD_NO_RELR=1`. Otherwise the binaries need AVX2
  and a newer glibc. `scripts/check-binary-floor.js` checks the glibc and macOS versions.
- Blood needs macOS 15. That minimum cannot be lowered here.
- `ffi.blood`, `napi/domino_napi.c` and `index.d.ts` change together.

## Checking a change

1. `blood check`, `blood lint` and `blood test`.
2. The JS suites in `__test__/`, against the built CLI and addon.
3. For parser, resolver or lockfile changes, compare the output with the last Rust release (2.2.2)
   over recent commits of a few large open-source monorepos. Unit tests and hand-picked cases missed
   bugs that this found, and the reverse is true too, so do both.
4. A regression test must fail on the code before the fix. When 2.2.2 also gets a case wrong, say so
   in the test.
