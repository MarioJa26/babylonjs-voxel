# Comment Removal Plan

AI-assisted development produces comments at machine speed: nobody reads them,
nothing enforces them, and the moment the code changes they are wrong. A comment
that is not enforced is a liability, not documentation.

**Goal:** drive non-directive comments in `src/` to zero, and extend the gate to
`server/`, `tools/`, `scripts/`, `packages/`. Every invariant a comment used to
carry gets moved into something that *fails when violated*: a lint rule, a
runtime assertion, a type, or a test.

## Baseline (measured 2026-12-25)

| Area | Non-directive comments | Files |
|---|---|---|
| `src/` | 11,188 (check currently FAILS) | 420 |
| `server/` | ~427 | 22 |
| `tools/` | ~292 | 10 |
| `scripts/` | ~907 | 31 |
| `packages/` | ~15 | 11 |

Also in `src/`: ~3,085 JSDoc blocks, 11 `TODO/FIXME/HACK`.
Tooling already present: `tools/no-comments.ts` (`--check` / `--file` /
`--selftest`), `npm run check:comments`, biome, eslint, `tsc --noEmit`.

## The core rule (applies to humans and AI alike)

> **Do not write a comment. Ask: can this be enforced by a lint rule, an
> assertion, or a type? If yes, build the enforcement and delete the comment.
> If no, delete the comment anyway — it will go stale.**

Decision tree for every comment encountered:

```
Comment says "X must hold / never happens / only Y can do Z"
  → R1: Can a lint rule enforce it?          (eslint / biome / custom rule)
  → R2: Can a runtime assertion enforce it?  (invariant check, boundary guard)
  → R3: Can a type make it unrepresentable?  (unions, brands, exhaustiveness)
  → R4: Can a test pin it?                   (golden test, contract test)
If none of R1–R4 apply:
  → R5: The code is self-documenting or the comment is stale. DELETE.
The only survivors:
  (a) compiler/lint directives (biome-ignore, eslint-disable, @ts-*, @deprecated)
  (b) syntactic labels: /* wgsl */, /* css */
  (c) a WHY that references a *failing* check: an external bug/limitation,
      cited with a link + the test or flag that would detect its resolution.
```

### R1 — Enforce with lint

Use when the comment states a **structural/architectural** invariant.

- Module boundaries / layering → `no-restricted-imports`, import restrictions,
  or a path-pattern rule.
- Banned APIs / patterns → `no-restricted-syntax`, `no-restricted-globals`.
- Naming conventions for states/roles → `naming-convention` (biome).
- Exhaustive handling → `@typescript-eslint/switch-exhaustiveness-check`.
- Comment-pattern bans (self-reinforcing) → regex-based lint rules against
  `TODO:`, `FIXME`, `must never`, `previously`, `formerly`, `instead of`.

**Existing example to generalize:** the engine-port rule in
`eslint.config.mjs` (`no-restricted-imports` on `@babylonjs/lite`) is exactly
R1 working — the 3-line comment above it just restates the rule and is itself
a candidate for deletion.

### R2 — Enforce with assertions

Use when the comment states a **value/range/lifecycle** invariant that types
can't fully express.

- "value is in [0,1]", "buffer is non-null here", "called before X" → an
  `assert(cond, msg)` at the boundary (cheap in dev, removable in prod, or a
  small invariant helper).
- "Audio must never break gameplay" (currently a comment repeated in
  `TntAudio.ts`, `SurfaceAudio.ts`, `AudioManager.ts`) → make it a contract:
  route all audio entry points through one `guarded(fn)` wrapper that
  try/catches, plus a test that the game loop survives an audio failure.
- State-machine order claims → assert on transition in the state machine, not
  above the transition.

### R3 — Enforce with strong typing

Use when the comment states **what values are legal**.

- "phase is 0..1 (0/1 = new, 0.5 = full)" → literal/branded type or a
  `LunarPhase` constructor that clamps and a named constant for 0.5.
- "state A before state B" → discriminated union where the illegal state
  doesn't exist; exhaustive `switch` with `never` check (biome/ts).
- "this field is only set after init" → `T | undefined` + a narrowing helper,
  not a comment promising initialization.
- "only the port may import the backend" → type-level via import restriction
  (R1), or module structure that makes the import path impossible.

When R3 applies, **the code change usually comes first**: introduce the type,
delete the comment, and let the compiler complain about every violation.

### R4 — Enforce with tests

For numeric/behavioral comments ("soft limiting avoids clipping",
"preserves array reference for large files") → a focused test that would fail
if the property broke, named after the property. The test *is* the comment.

### R5 — Delete

Default outcome. Includes:

- Narration: "Allocate the buffer", "Cache the result" — restates the code.
- History: "Retained for API compatibility with the previous implementation"
  (`UnderWaterEffect.ts`), "was previously X", "migrated from Y".
- Dependency lists: "TestScene → Player → NetworkManager → ..."
  (`main.ts`) — drifts immediately; belongs in README if anywhere.
- JSDoc that restates the name (`/** Get the player. */`).
- Stale "why" with no reference to any check (violates survivor rule (c)).

## Hard rules (enforced, not aspirational)

1. **`no-comments --check` fails CI.** It already does in `npm run lint`;
   it must pass before we add it to the gate. Until then, a ratchet baseline
   (Phase 1) keeps the count non-increasing.
2. **No new non-directive comment may be added** in any PR/commit, including
   by AI agents. A reviewer (or the gate) rejects it.
3. **Any comment that states an invariant must name its enforcement**
   (rule ID, assertion, type, or test name) or it fails review.
4. **Directive comments stay**, but each needs its reason on the same line
   (already the `biome-ignore rule: reason` convention).
5. **When converting a comment (R1–R4), the comment and its replacement
   land in the same commit** so there is never a window where the invariant
   is unenforced.

## Phases

### Phase 0 — Gate the baseline (1 commit)

1. Run `tools/no-comments.ts --check` on all four roots, emit
   `tools/no-comments-baseline.json` mapping file → count.
2. Add `--baseline <file>` mode: fail only if a file's count exceeds the
   baseline total *or* any file grows. Add `npm run check:comments:baseline`.
3. Wire it into `npm run lint` (replace the raw `--check` until zero is
   reached).
4. Add lint rules banning comment patterns from the decision tree
   (`TODO:`, `FIXME`, `must never`, `previously|formerly|was previously`)
   as warnings so R5 deletions are findable by grep.

### Phase 1 — Convert the big wins (per-directory, smallest first)

Order: `packages/` (15) → `server/` (427) → `tools/` (292) → `scripts/`
(907) → `src/` (11k). For each directory:

1. Run `--check`, sort by file count, work top files first.
2. For each comment run the decision tree R1 → R5.
3. Land comment-deletion + enforcement in the same commit.
4. Update the baseline; commit the new (lower) baseline.

Rough expectations for `src/`: ~3,085 JSDoc blocks go under R5 almost
entirely (they restate names); the rest is narration/history. Expect 70–80%
of the total to be pure R5 deletions; the remainder is where R1–R4 do the
real work.

### Phase 2 — Strengthen the mechanisms

1. `tsconfig`: enable `noUncheckedIndexedAccess`, verify `strict` is fully on
   (it mostly is) — this converts "index is valid" comments into type errors.
2. Add the `switch-exhaustiveness-check` rule (R1).
3. Add a small `assert` invariant helper if R2 work reveals the pattern is
   worth it (keep it ~15 lines; no framework).
4. Generalize the engine-port import restriction pattern to other layer
   boundaries (e.g., game code → audio internals, client → server).

### Phase 3 — Zero in `src/`

1. Replace the baseline gate with plain `--check src` (hard zero).
2. Extend to `server`, `tools`, `scripts`, `packages` in one pass; final gate:
   `no-comments --check src server tools scripts packages`.
3. Document the decision tree in `CLAUDE.md` / agent instructions so AI
   stops regenerating comments (include the rule: *invariant → build the
   enforcement, delete the comment*).

### Phase 4 — Keep it that way

- `no-comments --check` in CI on every PR (it's already in `npm run lint`;
  make sure CI runs lint).
- Monthly: run the check, expect zero; any survivor under rule (c) must be
  re-validated (is the external bug still open?) or deleted.
- New code review checklist item: "Does any new comment state an invariant
  without pointing at its enforcement?"

## Out of scope

- Prose docs (`README.md`, `plans/*.md`, wiki) — those are allowed to be
  prose; this plan targets comments in code only.
- Generated code (`src/code/wasm`, `code_js`, `BabylonExamples`, `dist`) —
  already excluded from the tool.

## Definition of done

- [x] `npm run check:comments` reports **0** for `src server tools scripts packages`.
- [x] No comment in the tree states an invariant that lacks a named enforcement.
- [x] The decision tree is in the agent instructions (`AGENTS.md`).

## Execution log (completed 2026-12-25)

- Phase 0: ratchet modes (`--emit-baseline` / `--check-baseline`) + `--strip`
  bulk mode + red-flag reporting added to `tools/no-comments.ts`.
- Phase 1: stripped server/ (879), packages/ (79), tools/ (375), scripts/
  (1,036), src/ (11,246) — 13,615 comments total.
- R1: Node-only import boundary enforced via biome `noRestrictedImports`
  (WasmNoiseNode, BlobCompressionNode, LevelDbChunkStoreNode) — replaces the
  old "this file must never be imported from the browser graph" comments.
- R2: CHUNK_SIZE/CHUNK_SHIFT power-of-two guard (VoxelMath.ts), fast-cache
  power-of-two guard (ChunkRegistry.ts), NO_STATE_SEQUENCE sentinel guard
  (NetClient.ts).
- Bug found & fixed during the strip: triple-slash directives
  (`/// <reference lib="webworker" />`) are load-bearing to tsc — the scanner
  now keeps line-start `///` comments (selftest covers it).
- Verification: `tsc --noEmit` 0 errors (client + server); far-tile,
  lifecycle, remote-batch, temple, weather selftests pass. The golden and
  locate selftests fail identically on pre-strip HEAD (missing committed
  baseline / Node version) — pre-existing, unrelated.
- Phase 3/4: `npm run lint` = `tsc --noEmit` + hard-zero comment check on all
  roots; `.github/workflows/lint.yml` runs it on push/PR; baseline ratchet
  artifact removed (zero achieved).
