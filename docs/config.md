# Config reference

> Based on the [upstream wiki](https://github.com/ObsidianToAnki/Obsidian_to_Anki/wiki)
> (© Pseudonium), updated for every setting this fork added. Defaults shown are
> the plugin's (`src/defaults-meta.ts` + `src/ui/settings-migration.ts`); the inert
> legacy `obsidian_to_anki_config.ini` sample kept tracked at the repo root is not
> read by the plugin.

Settings open under `Obsidian_to_Anki settings (marqp fork)` with four tabs:
**General** (defaults), **Notes** (note-type table + syntax), **Folders**
(folder rules + ignore globs), **Actions** (regenerate, test, cache clears).
The active tab is kept in memory only — switching vaults or reopening settings
starts on General, and settings are never written on read.

When `data.json` changes on disk from outside Obsidian (a sync service, or an
edit by hand or by an agent), Obsidian 1.5.7 and later tell the plugin, and it
applies the new settings without a reload. The scan state in that file (file
hashes, media records) is not taken from it: the plugin keeps its own and
writes it back at the next save. The schedule and the local API restart only if
their settings changed. An open settings tab still shows the old values until
it is reopened.

## Defaults

| Setting | Default | Effect |
|---|---|---|
| `Scan Directories` | _(empty = whole vault)_ | One path per line; subfolders included; only their `.md` files are read |
| `Tag` | `Obsidian_to_Anki` | Added to every card |
| `Deck` | `Default` | Fallback when no `TARGET DECK` / folder deck applies |
| `Scheduling Interval` | `0` (off) | Auto-scan every N minutes while Obsidian runs |
| `Add File Link` | off | Append `obsidian://` file link to the configured field per note type |
| `Add Context` | off | Append `path > headings` to the configured field per note type |
| `CurlyCloze` | off | `{…}` → `{{cN::…}}` on note types with `Cloze` in the name |
| `CurlyCloze - Highlights to Clozes` | off | `==x==` → `{x}` before CurlyCloze |
| `ID Comments` | on | Wrap IDs in `<!--…-->` |
| `Add Obsidian Tags` | off | `#tags` in fields become Anki tags |
| `Anki API Key` | _(empty)_ | Only if AnkiConnect sets `apiKey`; plaintext, localhost only |
| `Sync to AnkiWeb` | off | `sync` after each scan (needs AnkiWeb login in desktop Anki) |
| `Delete Removed Notes` | **on** | Orphan deletion (see [sync](./sync.md)) |
| `Allow Note Type Changes` | off | `updateNoteModel` conversion; target-model-missing fields discarded by Anki |
| `Auto-launch Anki` | off | One detached spawn if Anki closed, 2 s wait, re-probe once (desktop only) |
| `Confirm Before Sync` | off | Preview modal before Scan Vault / Scan Current File write to Anki |
| `Local API` | off | Loopback HTTP API (bearer token) so tools like the MCP bridge can trigger scans without the Obsidian CLI |
| `Local API Port` | 27180 | Port for the local API (1024-65535) |
| `Local API Token` | _(generated)_ | Bearer token clients must send; created when the API is first enabled |

## Syntax

`Begin Note` (`START`), `End Note` (`END`), `Begin Inline Note` (`STARTI`),
`End Inline Note` (`ENDI`), `Target Deck Line` (`TARGET DECK`, also
`TARGET DECK: X`), `File Tags Line` (`FILE TAGS`, also `FILE TAGS: x`),
`Delete Note Line` (`DELETE`), `Frozen Fields Line` (`FROZEN`).
Markers match whole lines; this fork tolerates CRLF line endings and trailing
spaces after `START`/`END`. Blank or whitespace-only markers are refused in
Settings so a syntax delimiter cannot be accidentally emptied. See [notes](./notes.md).

## Tables and folders

- Note-type table: custom regexp, file-link field (`(None)` disables), and context
  field (`(None)` disables) per model.
- `CUSTOM_REGEXPS`: one regexp per note type (see [regex](./regex.md)).
- `FOLDER_DECKS` / `FOLDER_TAGS`: per-folder deck and inherited tags.
- `IGNORED_FILE_GLOBS` (default `**/*.excalidraw.md`): one glob per line
  (`Template/**`, `**/private/**`, `[Pp]rivate*/**`; test at globster.xyz).

## Buttons

`Regenerate Note Type Table` (re-reads `modelNames`/`modelFieldNames` from Anki and
updates the table), `Test AnkiConnect Connection` (endpoint classification),
`Clear Media Cache` (force re-upload), `Clear File Hash Cache` (force full rescan).
