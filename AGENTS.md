# AGENTS.md

Canonical contributor guide for AI agents and humans working on this repo.
`CLAUDE.md` is a pointer to this file — edit here, not there.

Actively developed community fork of `ObsidianToAnki/Obsidian_to_Anki` (upstream stalled
since Feb 2024). Same plugin ID (`obsidian-to-anki-plugin`), drop-in replacement
via BRAT. Fork remote: `marqp/Obsidian_to_Anki`. Card syntax stays upstream-compatible;
behavior intentionally diverged (orphan deletion, updateNote, dry-run — see README
[Fork additions], `GLOSSARY.md` for canonical domain terminology, and `docs/adr/`
for architectural decision records).

## Stack

- **pnpm 11.21 only** (`packageManager` pinned). No `package-lock.json`. `pnpm-workspace.yaml`
  holds `allowBuilds` and the Stryker `patchedDependencies` entry (required — without it
  `pnpm install` silently skips the vitest-runner patch and mutation scores don't reproduce).
- **Node 22**, **TypeScript `strict: true`** (`tsconfig.json` covers `main.ts` + `src/`;
  `tsconfig.test.json` typechecks `tests/unit/`, `tests/parity/`, and `tests/mocks/`).
- **Vitest 5** unit/regression tests + **v8 coverage gate** (70% lines/functions over
  every engine module in `src/` plus `src/ui/dry-run-modal.ts`, excluding only `settings.ts`,
  which is Obsidian-UI without a full DOM in tests), enforced by `pnpm test`.
- **ESLint 10 flat** (`no-explicit-any: error`) + **Prettier** (`useTabs: true`).
- **StrykerJS** mutation testing, nightly + `src/**` / `tests/unit/**` PRs (`mutation.yml`), break threshold 60. PRs reuse
  earlier results for unchanged code (`incremental`, cached in the workflow); the nightly run uses `--force`.
- **esbuild** bundles `main.ts` → `main.js` (`esbuild.config.mjs`, CJS, browser platform, `es2022` target).
- E2E: **Descoped from automated CI** (legacy WebdriverIO + Docker suite restricted to manual `workflow_dispatch`; core quality enforced by Vitest, Parity harness, and Stryker).
- **No Python CLI.** The standalone `obsidian_to_anki.py` was removed (decision:
  hand-synced dual engine); the TS plugin is the single engine. Only
  `obsidian_to_anki_config.ini` (sample) and `obsidian_to_anki_data.json`
  (empty seed) remain tracked as inert legacy files — see contribution rules.

## Local API + MCP (agent access without the Obsidian CLI)

`src/api-server.ts` is an opt-in (`Local API`, off by default) loopback HTTP API; `mcp/obsidian-anki-mcp.mjs`
is a dependency-free stdio MCP bridge over it (see `mcp/README.md`). Rules: bind `127.0.0.1` only, bearer token
on every request, keep `api-server.ts` free of `obsidian` imports, and never send the token to a non-loopback URL.
Scans return a structured `ScanReport` (`src/scan-orchestrator.ts`); change its shape only together with
`API_VERSION` and the bridge's `EXPECTED_API_VERSION`. `src/anki-read.ts` is read-only by contract (a test
pins it): Markdown owns the cards, so no API route edits a note in Anki. New note problems found while parsing
go in `AllFile.parseIssues`, so scans, dry-runs and `POST /validate` all report them. Decide in
`RETRYABLE_ISSUES` whether a new issue kind should keep its file "changed" for the next scan.

## Obsidian CLI workflow (manual, agent-friendly)

The plugin needs no protocol handler: the official `obsidian` CLI can execute any
registered command by ID (confirm prefix with `obsidian commands filter=anki`).

```bash
obsidian "vault=My Vault" command id="obsidian-to-anki-plugin:anki-scan-vault"
```

- The app must be running (first command auto-launches it); Anki + AnkiConnect must be up —
  pre-check with `curl -sf localhost:8765` because scan failures surface as Notices, not CLI errors.
  This applies to dry-run too: it needs live `notesInfo`/`cardsInfo` for the exact diff, so it is
  not an offline command.
- Every scan ends with a machine-readable line on the app console for agents/log scraping:
  `[Obsidian_to_Anki] scan complete: files_changed=2/120 added=5 updated=1 deleted=0`.
- Dry-run preview (no writes): `obsidian "vault=My Vault" command id="obsidian-to-anki-plugin:anki-dry-run"`
  emits `[Obsidian_to_Anki] dry-run complete: ... would_add=5 would_update=1 would_delete=0 would_convert=1`
  plus one JSON line with per-file changes. `would_update` counts notes whose fields, tags
  (order-insensitive) or card decks differ — it mirrors the real scan's semantics.
  New plugin features (orphan deletion, dry-run, auto-launch, note-type conversion) are
  user-facing behavior documented in README [Fork additions]; keep both docs in sync
  when behavior changes. Behavior changes also update the matching page under `docs/`
  (user docs, adapted from the upstream wiki); new settings update `docs/config.md`.

## Anki availability (fail-fast, desktop-only)

- Scans and dry-runs classify the endpoint via `probeAnkiStatus()` (`ready`, `needs-key`,
  `denied-origin`, `closed`, `starting-or-busy`, `busy-port`) and log
  `[Obsidian_to_Anki] anki status: <reason>` before continuing or aborting. No long polling anywhere.
- Opt-in "Auto-launch Anki" fires one detached spawn (resolved per-platform in
  `resolveAnkiLaunchTarget`), waits 2s, re-probes once, then aborts with "run the scan again".
  Default off; desktop-only (`isDesktopOnly: true` — no mobile plans).
- `child_process`/`fs` stay in `src/anki-launch.ts`. Besides them the engine uses only `path`
  and `crypto` (hashes in `scan-optimizations.ts`, `media-records.ts`), plus `http` in the opt-in
  `api-server.ts`. All are Node builtins, external in `esbuild.config.mjs` and available in
  Obsidian's desktop renderer; add no other. `ts-md5` is a devDependency only because the
  parity harness builds the pinned upstream, which imports it.

## Commands

```bash
pnpm install --frozen-lockfile
pnpm run dev        # esbuild watch
pnpm run build      # tsc6 --noEmit && esbuild production bundle (gitignored artifact)
pnpm test           # vitest + coverage gate (default gate)
pnpm run test:unit  # vitest without coverage (fast loop)
pnpm run typecheck:tests # tsc6 -p tsconfig.test.json --noEmit
pnpm run lint       # 0 errors, 0 warnings
pnpm run format:check
pnpm run test:mutation  # needs the pnpm patch applied; ~11 min in CI when nothing can be reused; --force tests everything
pnpm run test:parity  # fork-vs-upstream parse parity (auto-manages temp worktree locally)
pnpm run test:bench   # engine performance benchmarks
pnpm run lint:knip   # dead exports/files/deps (also a CI step)
pnpm exec tsc6 --noEmit
```

CI (`ci.yml`, pnpm): version sync (`manifest.json` + `package.json` + `versions.json`) → tsc6 + tsc7 + typecheck:tests → lint → knip → format:check → test → build.

## Architecture boundaries (do not break)

- **Code highlighting is a curated hljs subset** (`src/highlight.ts`: core + 24
  languages + curated auto-detect). Do not re-import `showdown-highlight` or the
  full `highlight.js` entry in `src/` — that regresses the bundle from ~370 KB
  to 1.35 MB (193 grammars). `showdown-highlight` exists as a devDependency
  solely so the pinned upstream builds in `tests/parity`; registered-language
  output is parity-pinned, auto-detect divergences are documented in
  `tests/parity/CONTRACT.md`.

- **`obsidian` is types-only.** Unit tests alias it to `tests/mocks/obsidian.ts`
  (`vitest.config.mjs`). Never import Obsidian runtime APIs in code covered by unit tests.
- **Anki transport is injected.** Production uses `ObsidianRequestUrlTransport`
  (`requestUrl`); tests use `FetchTransport` via `setTransport()`. Never reintroduce `XMLHttpRequest`.
- **`FileHashes` accepts legacy `string` entries.** `getStoredHash`/`isStatUnchanged` handle both
  shapes — new writes are always `{ hash, mtime, size, noteIds }`. `noteIds` powers orphan
  deletion ("Delete Removed Notes", on by default): a note is only deleted when its ID vanished
  from a file that had a stored record, no other tracked file references it, an explicit DELETE
  line didn't already consume it, and Anki still reports the ID. First scans, new files and
  renames never delete because they have no stored record.
- **`multi` response `slice(1)` is intentional.** Index 0 is the `createDeck` batch result, which
  needs no processing. The single `as unknown as Requests1Result` in `parse_requests_1` is the
  documented wire trust boundary — don't scatter more casts around it.
- **New notes past `ADD_CHUNK_NOTES` (150) go in chunks before the main `multi`.** Anki keeps
  adding after a request times out, and a note whose ID never reached the Markdown is added
  again next scan. So `sendAddsInChunks` writes each chunk's IDs to its files before sending the
  next, and the main batch then carries an empty add per file. A file is never split. Smaller
  scans keep the single `multi` (the shape most unit tests mock).
- **`params` is `Record<string, unknown>`.** Narrow with `Array.isArray`, never `as any`.
- **Late AnkiConnect actions are gated by `apiReflect`, not `version`.** `updateNote`/`updateNoteModel`
  shipped while the API version stayed frozen at 6; `detectSupportedActions()` probes once per scan
  and callers fall back to the legacy `updateNoteFields`/`updateNoteTags` path when unsupported.
  Note-type conversion (`updateNoteModel`) is opt-in via "Allow Note Type Changes" — Anki silently
  discards fields absent from the new model.
- **No Tailwind CSS.** The plugin injects CSS into Obsidian's shared Electron
  DOM: Tailwind's global preflight reset breaks host typography/layout, bare
  utility classes (`.flex`, `.modal`) collide with core and community plugins,
  and fixed colors ignore community themes. UI uses the Obsidian `Modal`/`Setting`
  API plus hand-written CSS prefixed `o2a-` with native theme variables
  (`var(--background-primary)`, `var(--text-normal)`, `var(--interactive-accent)`).
- **No parser shielding on primary scans (deliberate NO-GO, spike 2026-09).** A `START...END`
  block inside a fenced code block still parses as a card — fixing that would require span
  filtering in `scanPattern` + symmetric filtering in `getNoteIdsInFile`, for a
  didactic edge case no fixture covers. Measured span-build cost was
  negligible (~0.12ms/file), so cost was not the blocker — regression surface was. The one
  exception: `getNoteIdsInFile` ignores IDs inside closed fenced code blocks, so a doc example like
  ` ```<!--ID: 999-->``` ` can never shield a phantom note from orphan deletion. The ID of a whole
  `START...END` block still counts there, because the parser syncs that block. `scanDeletions` and `removeEmpties`
  likewise skip a DELETE line inside a closed fence. Do not
  re-propose primary-scan shielding without re-running the spike matrix (fence-in-card,
  card-in-fence, unclosed fence, inline `::`, E2E fixture audit).

## tests/ map (generated vs. source)

- **Fixtures (commit):** `tests/unit/`, `tests/mocks/`.
- **Parity harness (fork vs pinned upstream, no Anki/Docker):** `tests/parity/` builds both
  engines from source (upstream via `git worktree` at the SHA in `tests/parity/config.json`,
  per-side `settingToData` so each runs its genuine regexes) and diffs canonical outputs
  over `tests/parity/fixtures/` (`pnpm run test:parity`, own CI job). Contract and known
  intentional divergences live in `tests/parity/CONTRACT.md`.

## Contribution rules

- Zero `any`, zero `eslint-disable`, zero `!` in `src/`.
- No `for..in` over arrays. No shared mutable module state except the `activeTransport` singleton.
- Settings UI must not mutate `settings` on read (no `dict[path] = ""` side effects on open).
- Coverage must not drop below the gate; surviving Stryker mutants become a new test or a written
  justification — never a silent ignore.
- Keep commits sliced (tooling → strict/typing → tests → features). Never mix a Prettier reformat
  with functional changes in one commit.
- **Do not move the legacy root files.** `obsidian_to_anki_config.ini` (sample) and
  `obsidian_to_anki_data.json` (empty seed) stay tracked on purpose as inert
  leftovers of the removed Python CLI — same paths, no consumers in code.
- `Images/` has external hotlinks; `versions.json` is
  required by the Obsidian release flow. Leave both alone.

## Gotchas

- AnkiConnect lives at `127.0.0.1:8765`.
- `getActiveFile()` returns `TFile | null` — `scanVault` accepts null.
- `tests/mocks/obsidian.ts` also shims `document` for Node — extend it, don't work around it.
- Release flow (`obsidian-release.yml`): tag → full verify & build → attest (`main.js`,
  `manifest.json`, `styles.css`, and release `.zip` via `actions/attest@v4`; verify with
  `gh attestation verify main.js --repo marqp/Obsidian_to_Anki`) → draft GitHub release with
  `main.js`, `manifest.json`, `styles.css`, and `.zip`. Keep `package.json`, `manifest.json`,
  and `versions.json` in sync.
