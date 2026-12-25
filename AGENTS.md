# b102 — comment policy

This codebase contains **zero non-directive comments**, and that is enforced
(`npm run check:comments`, part of `npm run lint`). The reasons are in
`plans/plan.md`; this file is the operational rule.

## Do not write comments

When you (AI or human) are about to add a `//` or `/* */` comment, stop and ask:

**Can this be enforced by a lint rule, an assertion, a type, or a test?**

- Architectural / import boundary → lint rule (biome `noRestrictedImports`,
  see `biome.json`).
- Value/range/lifecycle invariant → a runtime assertion at the boundary
  (pattern: `src/code/Lib/VoxelMath.ts` power-of-two guard,
  `src/code/Network/NetClient.ts` sentinel guard).
- "Only these values are legal" → a type (discriminated union, branded const,
  `T | undefined`). Type first, then the compiler finds every violation.
- Behavioral property → a selftest named after the property (`scripts/*-selftest.ts`).

If none of those apply, **do not write the comment**. It will go stale and
nobody reads comments in this repo.

## Hard rules

1. `npm run lint` must stay green — it typechecks **and** fails on any new
   non-directive comment in `src server tools scripts packages`.
2. The only comments allowed:
   - compiler/lint directives: `biome-ignore …`, `eslint-disable …`,
     `@ts-…`, `/// <reference … />`, `@deprecated`, `@license`;
   - syntactic language labels inside strings: `/* wgsl */`, `/* css */`.
3. If a comment you are replacing states an invariant, land the enforcement
   (rule/assert/type/test) in the **same commit** as the deletion.
4. A new comment that states an invariant without naming its enforcement is a
   review failure.
5. Never convert a "why" into a stale "why": if the code changes, the comment
   that used to explain it is deleted with the code.

## Tooling

- `tools/no-comments.ts` — scanner + stripper.
  - `npm run check:comments` — hard zero gate (CI).
  - `tsx tools/no-comments.ts --selftest` — scanner/stripper correctness.
  - `tsx tools/no-comments.ts --file <path>` — strip one file in place.
  - `--check-baseline` / `--emit-baseline` — ratchet mode, kept for staged
    migrations of new code areas.
