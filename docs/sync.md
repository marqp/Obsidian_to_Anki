# Sync: IDs, updating, deleting, data file

> Based on the [upstream wiki](https://github.com/ObsidianToAnki/Obsidian_to_Anki/wiki)
> (© Pseudonium), updated for this fork (orphan deletion, `updateNote`,
> `noteIds` tracking). Markdown files are canonical — Anki follows them.

## IDs

First successful add stamps the block:

```text
START
Basic
This is a test.
Back: Test successful!
<!--ID: 1566052191670-->
END
```

`ID Comments` (on) wraps in `<!--…-->` so preview mode stays clean.
Re-scans match by ID: same ID = update in place, scheduling preserved.
Unknown ID (deleted manually in Anki) → warning `Note with id … does not exist
in Anki!`, skipped. Remove the stale ID line to re-add as new.

Card text can look like an ID. A number of up to 9 digits is text when:

- it is glued to a word, as in `COVID: 19`; or
- it follows other text on the last line of a block or of a custom-regexp note, as in
  `Back: Patient ID: 19`.

A commented ID (`<!--ID: …-->`) or one with 10 or more digits always counts, even if its
line was joined to the text above. In an inline note, where the ID shares the line with
the text, `Patient ID: 19` is still read as an ID, so reword it there.

A scan that adds more than 150 notes sends them in parts of about 150 and
writes each part's IDs before sending the next; a single file is never split.
If a request fails or times out, the files of the parts already sent keep their
IDs, so the next scan updates those notes instead of adding them again. Only the
notes of the part that failed can come back as duplicates.

Updates and deletes also go in parts of 150, and media in parts of 50 files. If one of
those parts fails, the scan reports it, and its files are tried again next time.

## Updating

Edit fields/tags in Markdown, re-scan. Field+tag updates go through one
`updateNote` call when the daemon supports it (probed per scan, legacy
`updateNoteFields`/`updateNoteTags` fallback otherwise).

An update replaces the note's tags with those in Markdown, except `leech` and
`marked`: Anki sets them while you study, so a scan keeps them. Removing either
one is done in Anki, unless it is also written in the note's `Tags:` line.

Note-type change (`Basic` → `Cloze` on the same ID) only converts with
`Allow Note Type Changes` on (default off, `updateNoteModel`); Anki discards
fields absent from the new model, so dry-run first. With the toggle off you get
a warning naming both types.

## Deleting

Explicit:

```text
DELETE
ID: 123456789
```

Separate from other blocks with blank lines, or `DELETE` reads as card text.
A `DELETE` inside a closed fenced code block is an example: it deletes nothing.

**Orphan deletion (fork, `Delete Removed Notes`, on by default):** removing a
`START…END` block deletes its card on the next scan — no `DELETE` line needed.
Safety rules: only IDs that vanished from a file with a stored record, not
referenced by any other tracked file, absent from every other Markdown file in
the vault, not consumed by an explicit `DELETE`, and still reported by Anki.
First scans, new files, and renames only record — never delete.

So you can move a block between files and scan only one of them, in any order.
To delete a card, remove its block everywhere: a copy in any other file, even
outside `Scan Directories`, keeps the card in Anki. IDs inside fenced code blocks
do not count.

## Data file

Plugin `data.json` stores:

- `Added Media`: filenames already uploaded (skip re-upload while Anki still has them).
- `Media Records`: per link `{ path, hash, mtime, size }`, the SHA-256 of what Anki
  was last known to hold, so a changed file
  [can be sent again](./parity.md#when-an-image-changes). `hash` is null when that is
  unknown. Same mtime+size → skip without reading.
- `File Hashes`: per file `{ hash, mtime, size, noteIds }`. Same
  mtime+size → skip without reading; same hash → skip without parsing.
  Legacy plain-string hashes still read.
- `fields_dict`: Anki model → field names snapshot.

Deleting the data file (or `Clear File Hash Cache`) forces a full rescan;
IDs in Markdown still match, so nothing duplicates.
