# Obsidian_to_Anki — user docs

> Based on the [upstream wiki](https://github.com/ObsidianToAnki/Obsidian_to_Anki/wiki)
> (© Pseudonium), rewritten and updated for this fork (`marqp/Obsidian_to_Anki`).
> Card syntax stays upstream-compatible; behavior intentionally diverged —
> see [Fork additions](../README.md#fork-additions).

## Setup

- [setup.md](./setup.md) — Anki + AnkiConnect + plugin install (BRAT) + first run.
- [usage.md](./usage.md) — commands, scan flow, dry-run, CLI/headless.

## Writing cards

- [notes.md](./notes.md) — block syntax, fields, inline notes, cloze, frozen fields.
- [decks-tags.md](./decks-tags.md) — `TARGET DECK`, `FILE TAGS`, per-note tags, folder rules.
- [formatting.md](./formatting.md) — Markdown, math, images, audio, links, context.
- [regex.md](./regex.md) — custom regexps with built-in style templates.

## Sync behavior

- [sync.md](./sync.md) — IDs, updating, deleting (explicit `DELETE` + orphan deletion), data file.
- [parity.md](./parity.md) — the full dry-run: check that the vault and Anki match, and fix what differs.
- [config.md](./config.md) — every setting with default, what it does, when to change it.
- [troubleshooting.md](./troubleshooting.md) — symptoms first, causes, exact fixes.

## Automation, Import & Architecture

- [mcp/README.md](../mcp/README.md) — Local HTTP API, stdio MCP bridge, read-only queries, Anki-to-Obsidian import, and Image Occlusion mask pull.
- [GLOSSARY.md](../GLOSSARY.md) — canonical domain vocabulary for this codebase.
- [docs/adr/](./adr/0001-preflight-sync-and-conflict-rollback.md) — architectural decision records (0001–0004).
