# Known gaps

Cases found by comparing domino with Rust 2.2.2. Most of the open ones are projects that Rust 2.2.2
misses as well. They are the starting point for a follow-up change, not part of `npm test`, which only
runs the files directly in `__test__/`.

```bash
npm run build
node --test __test__/gaps/*.test.mjs
```

- `syntax`, `resolution`, `semantics`: open gaps are marked `todo`, so they do not fail the run.
- `config`: open gaps have `[both]` in their name and **do fail** the run. Some `[both]` cases pass by now.

The other cases in these files are guards and must pass. Once a gap is fixed, move its test to
`__test__/`.
