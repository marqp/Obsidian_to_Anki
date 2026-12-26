# Mutation survivors log

Per AGENTS.md contribution rules, a surviving Stryker mutant becomes a new
test or a written justification — never a silent ignore. This file is the
written-justification side of that rule, plus a backlog of concrete kill
ideas for the rest.

- Scope: `stryker.config.mjs` — full engine plus `src/ui/dry-run-modal.ts` (every `src/`
  module except `settings.ts`, which is Obsidian-UI without a full DOM in tests). Extended in
  Wave 5 (PR-15) and again for `dry-run-modal.ts`; previously only `scan-optimizations.ts`,
  `constants.ts`, `note.ts`, `setting-to-data.ts`.
- Last reviewed: 2026-09-17 post-#38, score **94.05** on the scoped run
  (`note.ts` 94.12, `scan-optimizations.ts` 92.38, `setting-to-data.ts`
  96.72; break threshold 60). The pre-extension peak was 92.09 on the
  4-file scope (release 4.0.0 baseline was 80.10); post-PR-15 the full-engine
  number sat at 70.44 because new files shipped with real tests but
  incomplete perTest attribution (see mapping misses). Historical note:
  post-PR-15 per-file scores (requests.ts 100, dry-run.ts 82.96, anki.ts
  85.40, scan-orchestrator.ts 83.33) describe that era, not current state.

## Parity-pinned behaviors (do not "fix")

- `format_note_with_frozen_fields` concatenates `value + frozen[field]` with
  NO `?? ''` fallback: for a field key without a frozen entry this yields the
  literal string `"undefined"` (reachable via the junk key custom regexps can
  produce). PR-10 tried the "defensive" fallback and the `custom-regexp`
  parity fixture caught the wire-format change immediately. Unit-pinned in
  `format.test.ts` ("keeps parity-pinned concat semantics…").

## How to use this file

1. Before touching a line listed here, write the killing test first.
2. When a mutant below is killed, delete its entry in the same commit.
3. Suspected perTest-mapping miss (test exists, mutant still reported)?
   Verify by hand: apply the replacement to a scratch copy, run only the
   suspect test file (`pnpm exec vitest run <file>`), confirm red, restore.
   Worked example (2026-09-16): `note.ts` `TAG_REGEXP_STR` `` `(Tags: .*)` ``
   → ``` `` ``` survived despite `file-scan.test.ts` covering it; manual
   application failed the suite as expected, and a strengthened assertion
   (`not.toContain('s:')`) made the official run kill it. The first
   assertion (`toContain('mytag')`) was too loose — membership survived
   inside a mangled slice.

## Open backlog (scope extended 2026-11-06)

`src/anki-import.ts`, `anki-read.ts`, `html-to-markdown.ts`, `media-records.ts`,
`occlusion.ts`, `occlusion-pull.ts`, `validate.ts`, `api-server.ts` and
`progress-notice.ts` were in neither the coverage gate nor `mutate`, or (the last
two) only in the coverage gate. All nine now are. Line coverage was already ~97%,
so the gate passed at once; the first mutation run left these survivors, none yet
killed or justified one by one:

| Module | Score | Survived | NoCoverage |
|---|---|---|---|
| `html-to-markdown.ts` | 71.15 | 205 | 29 |
| `anki-import.ts` | 80.72 | 64 | 16 |
| `api-server.ts` | 83.06 | 77 | 7 |
| `occlusion.ts` | 81.36 | 51 | 1 |
| `validate.ts` | 75.95 | 37 | 1 |
| `occlusion-pull.ts` | 84.75 | 30 | 4 |
| `anki-read.ts` | 85.65 | 22 | 9 |
| `progress-notice.ts` | 70.97 | 9 | 0 |
| `media-records.ts` | 100 | 0 | 0 |

`src/media-sync.ts` came out of `files-manager.ts` later, as a pure move. Its 8
survivors (score 93.44) are the ones that code had in `files-manager.ts`, on the
same expressions: the `MEDIA_CHECKS_PER_SCAN` slice, the `'report'` check in the
plan, the `''` source paths of `getFirstLinkpathDest`, the size half of the stat
comparison and both `keep` results.

Most are `ConditionalExpression`, `StringLiteral` (user-facing messages no test
pins) and `Regex` (the HTML-to-Markdown rules). Work through one module per
commit, starting with `html-to-markdown.ts`, and shrink this table as you go.

## Accepted survivors (keep, do not "fix")

### perTest-mapping misses (hand-verified red, Stryker reports Survived)

Stryker runs ~7 tests per mutant on average here, and the attribution is
incomplete: several mutants die immediately when their owning suite runs
but survive the official run. Verified by hand (apply replacement to a
scratch copy, run only the suspect file, confirm red, restore):

- `src/anki.ts` L12 error-message template → `""`: `transport.test.ts`
  fails 2 tests by hand. Genuine tests exist; attribution misses them.
- `src/scan-orchestrator.ts` L125 `probe.status === 'ready'` → `false`:
  `scan-orchestrator.test.ts` fails 9 tests by hand. Same verdict covers
  the ready/auto-launch/scanDirs/cancel/no-changes string and branch
  survivors in that file (L135–L225): the owning suite asserts every one
  of those strings and branches.
- `src/dry-run.ts` L125 convert `changes.push` removal: `dry-run.test.ts`
  fails the convert test by hand (`find` returns `undefined`).
- `src/scan-orchestrator.ts` bypassConfirm routing (`if (true)` forcing the
  modal path): `scan-orchestrator.test.ts` fails 3 tests by hand (direct
  sync, bypass, and setting-off routing). Verdict covers the neighboring
  confirm/empty/fallback string and branch survivors in `runPreviewSync`.
- `src/scan-orchestrator.ts` commit-failure notice → `'ok'`: the
  runPreviewSync commit-failure test fails by hand.
- `src/dry-run-view.ts` group-sort comparator (`true ? 1 : 0`): passes the
  view suite by hand too — V8 binary insertion still orders ≤22 distinct
  keys correctly under this inconsistent comparator, so it is unobservable
  at realistic group counts; see equivalent entry below.
- Same signature (assertion exists, mutant survives) for `dry-run.ts`
  L177 tag-compare → `false` (old exact-diff test id 13), L185/L188 deck
  comparison (deck-move test), and `src/anki.ts` L97 FetchTransport
  `if (data.error)` both directions (success + error tests exist).
- `src/dry-run.ts` preflight loop bounds (`<` → `<=`): killed, not missed —
  the exact-boundary test (256 ids → exactly 1 call) fails by hand.
- Protocol: before "fixing" any survivor below, hand-verify first — a red
  run means the test already exists and only the attribution is missing.

### Equivalent mutants (unobservable, keep)

- `src/file.ts` `search()` no-ID path `onUnknownId`/`onEdit: () => undefined`:
  `search_id == false` forces `identifier == null`, so `resolveParsed` never
  reaches those branches. Its `if (!consumed) pop` is reachable (a Cloze with
  no deletion) and killed by `custom-regexp-id.test.ts`.
- `src/file.ts` `resolveParsed` unknown-type branch, `opts.onUnknownType?.()`
  (optional chaining) and its `return true`: only `Note`/`InlineNote` set
  `noNoteType`; a `RegexNote` always has a configured type, so `search()`,
  the one caller without `onUnknownType` and the only one that reads the
  return value, never gets that branch.
- `src/file.ts` `search()` ID path `onNew: warnUnknownId`: `search_id == true`
  implies an ID capture is present, so `parseInt` yields `number|NaN`, never
  `null` (`NaN != null` routes to the unknown path, not `onNew`).
- `src/file.ts` `match.index ?? 0` (search `matchPos`), `tagPos ?? 0`,
  `deckPos ?? 0`: `matchAll`/`match` success always sets `index` — same
  class as the accepted `note.ts:293 result.index ?? 0`.
- `src/format.ts` `cloze_repl` `== undefined` vs `===`: equivalent, the
  `String.replace` callback never yields `null`.
- `src/files-manager.ts` `orphanFileById` first disjunct (`typeof === string`):
  equivalent — indexing a string yields `undefined`, so the `!Array.isArray`
  second disjunct continues anyway. Kept for readability.

- `src/dry-run-view.ts` L43 group-sort comparator (`<`→`<=`, `>`→`>=`,
  `>`→`<=`): group keys are map keys, hence always distinct — the variants
  preserve strict weak ordering on distinct strings. Ordering itself is
  pinned by the reversed 4-group test (any order-changing mutant, e.g. the
  `noteId ?? 0` removal, dies). Deliberately locale-independent code-unit
  comparison, not `localeCompare`.

- `src/defaults-meta.ts` L104 `[...meta.value]` → `[]`: the only array
  value in the table is already empty, so the spread is unobservable.
  Becomes observable (and killed) the day a non-empty array default lands.
- `src/dry-run.ts` L103 `if (identifier == null) continue` removal: falls
  through to the `!anki` guard on the next line, which skips identically.
- `src/dry-run.ts` deck stats (`?.type` → `.type`): the `deck === undefined`
  guard above implies `cardInfoById` presence — both maps are built in the
  same `cardInfos` loop, so direct access cannot throw. Verified by hand
  (mutant passes the suite).
- `src/files-manager.ts` `mediaUploads` initializer → junk: `requests_1`
  reassigns it before every parse, so the initializer value is unobservable.
- `src/files-manager.ts` media results loop bound (`<` → `<=`): the extra
  iteration reads `undefined` and the `item &&` guard skips it — equivalent
  under the guard, which exists for daemons returning ragged entries (the
  stray-entry test pins the `?? ''` fallback instead).
- `src/files-manager.ts` `readAddResults` batch-level `?? []` (both the
  parsed and the failed-batch fallback) → `["Stryker was here"]`: the stray
  entry is read as the first file's response, has no `error` or `result`,
  and the per-file `?? []` turns it into an empty list — the same file with
  no IDs that `[]` leaves. The null cases themselves are pinned by the four
  "survives …" tests in `scan-issues.test.ts` (red without the fallbacks).
- `src/dry-run.ts` deck-sort comparator (`<=`/`>=`/branch variants): deck
  names are map keys, hence distinct — same strict-weak-ordering argument
  as the view comparator above; a 3-deck unsorted fixture pins the order.
- `src/anki.ts` `withRequestTimeout` (`if (true)` variant): the timer is
  always assigned before the race, so unconditional clearing is identical;
  the `if (false)`/removal variants die via the clearTimeout spy.
- `src/dry-run.ts` single vs multi-tag sets: `.some()` vs `.every()` is now
  distinguished by the positional-divergence fixture in `dry-run.test.ts`
  ("separates positional tag divergence across multi-tag sets", verified red
  by hand-applying the `.every()` mutant: 5 tests fail). Resolved, no backlog.
- `src/note.ts` L340/L341, L207/L220, L244, L281, L293 entries from the
  pre-extension scope are unchanged (see below).
- `src/note.ts` `InlineNote.getSplitText` body (`split(' ')` → `split("")`):
  survives because `getFields` re-splits `this.text` itself — the override
  exists only for the abstract contract. Verified by hand (mutant passes
  the suite); removing the method breaks the `Note` override typecheck, so
  the body stays with the unused-contract comment.
- `src/scan-optimizations.ts` L132/L134/L181 block/initializer variants
  (`if (false) return []`, `new Array()`): the empty-input short-circuit is
  equivalent to mapping over `[]`, and `new Array(n)` vs `new Array()`
  converge after indexed assignment; `yieldToEventLoop` removal is
  timing-only. Accepted as unobservable (pre-existing entry).
- `src/setting-to-data.ts` L58 trailing `[ ]*` removal and L77
  `?? true` → `?? ""`: the trailing-space tolerance is parity-pinned by the
  `trailing-spaces` CONTRACT fixture (harness, not unit), and the
  `delete_removed_notes` truthiness default is pinned by the missing-key
  test. Unit mutants on the fragment survive perTest attribution; the
  behavior is covered at the parity/suite level.

### src/note.ts (defensive guards — keep)

- L205/L218 `lastLine === undefined` guards: `String.split` never yields an
  empty array, so the guard is unreachable via the public API. Keep as
  defensive code (also covers the NoCoverage twin on L205).
- L242 `if (!this.field_names) return {}`: `field_names` is always an array
  (default `[]`). Defensive; unreachable.
- L281 `.trim()` on the tags slice: masked downstream by design —
  `formatNoteFields` trims every field before formatting, so the trim here
  is defense in depth. Removing it would be behavior-neutral today and
  brittle tomorrow; keep.
- L293 `result.index ?? 0`: `String.match` always sets `index` on success,
  so the fallback is dead; `index > 0` is unreachable in valid flows
  (ID/tags are always trailing when present). Keep.

## Resolved backlogs (done in #38 — kept as history)

### src/scan-optimizations.ts (`scan-optimizations.test.ts`)

- L21 `if (!entry) return undefined` → pinned (`getStoredHash(undefined)`
  is `undefined`).
- L110 legacy string entries → pinned (treated as plain hashes; never a
  stat hit).
- L117 `hasOwnProperty` guard (×2) → pinned (absent path returns `false`;
  present-changed returns `false`).
- L161 template-fields copy → pinned (deep-equal but not shared; mutating
  the copy leaves the source intact).
- L132/L134/L181: accepted as unobservable (empty-input short-circuit is
  equivalent to mapping over `[]`; `new Array(n)` vs `new Array()`
  converge after indexed assignment; `yieldToEventLoop` removal is
  timing-only).

### src/setting-to-data.ts (`setting-to-data.test.ts`)

- `^` anchors → pinned (mid-line `TARGET DECK`/`FILE TAGS`/`START` do not
  match).
- `m` flags on the anchored trio → pinned as designed (`NOTE`/`DECK`/`TAG`
  are `multiline: true`); `FROZEN`/`DELETE` have no `^` anchor by
  construction, so `multiline: false` is correct there (their multiline use
  is via explicit `\n` in the pattern).
- `Delete Removed Notes` missing → pinned (`?? true`).
- Empty-string tokens → pinned (empty `Begin Note` breaks NOTE matching);
  regexp source literals and `gm`/`g` flags pinned.

### src/note.ts NoCoverage — done in #38 (`note.test.ts`)

- L101 `'<br>'` separator: pinned by the context-append test in
  `note.test.ts` (asserts the literal `A<br>Some context`).
- L340/L341 `this.match.pop() ?? ''` fallbacks (new in PR-10, replacing the
  `!` assertions): unreachable under the `search()` flag contract (the group
  exists when the flag is on), so no test can distinguish the fallback;
  `parseInt('') -> NaN` is the pinned equivalent. Keep as defensive code.
- L362 `url = ''` default: pinned by calling `parse` without the url
  argument and asserting no `obsidian://` link is injected.
- `delete` field (was L149) and its write removed: write-only, no readers
  in `src/`, `main.ts` or tests. Removed with full suite green.
- `InlineNote.getSplitText` kept with an unused-contract comment: `getFields`
  re-splits `this.text` itself, but the abstract method requires the
  override for `Note`'s load-bearing one to typecheck.

## Out of scope for this log

- `settings.ts` stays out of both gates (Obsidian-UI, 47% lines, no DOM in
  tests). Deliberate, documented in `vitest.config.mjs`.
- `file.ts`, `files-manager.ts`, `format.ts` had pre-existing parse-heavy
  gaps when the scope was extended (then 54.43/48.71/47.79 with 64/61/44
  NoCoverage mutants). Closed by the K1–K19 kill-sets and the A5
  longest-first work (#36, #37): custom-regexp paths
  (`custom-regexp-id.test.ts`, `custom-regexp-shielding.test.ts`),
  orphan/media branches (`orphan-integration.test.ts`, `media-batch.test.ts`),
  cloze branches (`format.test.ts`), plus the intentional `custom-overlap`
  divergence in `tests/parity/CONTRACT.md`. Residual per-file scores live in
  the Stryker report; no open backlog here.
- Mini-bug found while writing the kill-set (not a mutant): `RegexNote`
  with more captures than fields creates a junk `'undefined'` key
  (`note.ts` `getFields` loop bounds only on `captures`). Deliberately NOT
  fixed: the parity fixture `custom-regexp` pins the upstream-identical
  output including the junk key's `"undefined"` concat value (see
  "Parity-pinned behaviors" above). A fix would be a wire-format change
  needing an explicit CONTRACT.md divergence entry.
