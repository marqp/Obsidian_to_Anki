# Three-layer orphan safety without primary-parser fence shielding

The primary card parser intentionally does not shield fenced code blocks (2026-09 NO-GO, to avoid introducing parser regressions across existing vaults). To guarantee that **Orphan** deletion can never destroy live cards—even when a file contains unpaired triple backticks or stale records from deleted files—orphan detection applies three defenses: (1) any **Note ID** in `notes_to_edit` or `notes_to_delete` is exempt from orphan deletion in that scan, (2) `getNoteIdsInFile` uses a line-by-line CommonMark fence scanner instead of a non-contextual regex, and (3) **File Records** for deleted vault files are pruned before computing orphans.

## Considered Options

- **Shield fenced code blocks in the primary parser (`scanPattern`):** Rejected without re-running the full 2026-09 spike matrix because the regression surface outweighs the didactic edge case.
- **Drop fence filtering from `getNoteIdsInFile` entirely:** Rejected because a documentation snippet containing a real Anki ID inside a code block would shield an actual orphan from deletion.

## Consequences

- Layer 2 only hides IDs in *closed* fences that do not identify a whole `START...END` block. Layer 1 covers scanned files only, so a live card in a fence of an unscanned file would otherwise be deleted.
- Fence parsing intentionally exists in orphan ID extraction but not in primary block scanning; future contributors should not "align" them without re-evaluating the spike matrix.
- Pruning dead **File Records** before orphan calculation ensures a deleted file cannot indefinitely pin a removed **Note ID** alive in Anki.
