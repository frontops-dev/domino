# Review Output Format (JSONL)

Specification for specialist agent review output. All agents must produce output in this format.

## Structure

Output consists of:

1. **First line**: A `SUMMARY` line (always required)
2. **Following lines**: One JSON object per finding (JSONL format, one per line)

---

## SUMMARY Line

The first line of output is always a summary:

```
SUMMARY: assessment=NEEDS_ATTENTION files=3 positives=Clean ownership patterns|Good error handling
```

### Assessment Values

| Value | When to Use |
|-------|-------------|
| `EXCELLENT` | No issues found. Code is well-written with notable positive patterns. |
| `GOOD` | Only low-severity findings or minor suggestions. No functional concerns. |
| `NEEDS_ATTENTION` | Medium-severity findings that should be addressed before merge. |
| `CRITICAL` | Critical-severity findings. Memory safety, security, or correctness issues. |

### SUMMARY Fields

- `assessment` — One of the four values above
- `files` — Number of files reviewed
- `positives` — Pipe-separated list of positive observations (what the code does well)

---

## Finding Format

Each finding is a single JSON object on its own line:

```
{"s":"critical","t":"Template literal desyncs the lexer","f":"src/oxc/lexer.blood","l":42,"d":"A nested template drops the imports that follow it","x":"Fix the re-lex and add a test","c":95}
```

### Field Definitions

| Field | Name | Type | Required | Description |
|-------|------|------|----------|-------------|
| `s` | severity | string | Yes | `critical`, `medium`, or `low` |
| `t` | title | string | Yes | Short title, max 60 characters |
| `f` | file | string | Yes | File path relative to project root |
| `l` | line | number | No | Line number. Omit for file-level findings. |
| `d` | description | string | Yes | Full description of the issue |
| `x` | suggestion | string | Yes | Recommended fix or action |
| `c` | confidence | number | Yes | Confidence score 0-100 (see `confidence-scoring.md`) |
| `i` | impact | boolean | No | Set to `true` when the finding is on unchanged code that is impacted by changes in the PR. Omit (do not set to `false`) when the finding is on changed code. |

---

## Severity Guidelines

### critical

Issues that can cause crashes, silently wrong results, or security vulnerabilities:

- Affected projects missed (parser, resolver or pipeline error)
- Memory safety violations in the C shim or at the FFI boundary
- Command or option injection

### medium

Issues that affect correctness, maintainability, or performance:

- Suboptimal error handling
- Unnecessary allocations or clones
- Missing test coverage for new functionality

### low

Suggestions and minor improvements:

- Style preferences
- Documentation gaps
- Minor performance optimizations
- Naming improvements

---

## Rules

1. **One JSON object per line** — This is JSONL format, not a JSON array. No wrapping `[]`.
2. **No trailing commas** — Each line is a standalone JSON object.
3. **All strings must be properly escaped** — Escape quotes, backslashes, newlines within JSON strings.
4. **SUMMARY is always first** — Even if there are zero findings, output the SUMMARY line.
5. **Reference `agent-guidelines.md`** for what to include and exclude from review.
6. **Every finding must include a confidence score** (`"c"` field) following the rules in `confidence-scoring.md`.

---

## Examples

### Clean Review (No Issues)

```
SUMMARY: assessment=EXCELLENT files=5 positives=Errors carry context|Parser tests cover the new syntax
```

### Review with Findings

```
SUMMARY: assessment=NEEDS_ATTENTION files=3 positives=Clear module structure|Good test coverage
{"s":"medium","t":"Skipped file is not reported","f":"src/semantic/analyzer.blood","l":87,"d":"A file that cannot be read is dropped without a warning","x":"Log it with std.Log.warn","c":82}
{"s":"low","t":"Unnecessary clone of path","f":"src/core.blood","l":215,"d":"path.clone() is called but the value is not used afterwards","x":"Move the value instead","c":75}
```
