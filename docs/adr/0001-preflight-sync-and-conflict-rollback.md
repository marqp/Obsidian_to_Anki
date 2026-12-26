# Preflight note reads before updates and best-effort rollback on concurrent edits

Real **Scans** read `notesInfo` (and card deck assignments when needed) before dispatching `updateNote` or `changeDeck`, so a **Model Mismatch** with note-type conversion off remains completely untouched and **Update** counts match **Dry-Run** (including deck-only moves). When a **Concurrent Edit** prevents stamping newly created **Note IDs** into Markdown, the scan reverts the in-memory file text, keeps `file-changed` retryable, and issues a best-effort `deleteNotes` rollback for those freshly created **Notes** so the subsequent retry does not create duplicates.

## Considered Options

- **Keep a single un-preflighted `multi` batch:** Rejected because `updateNote` ran before `notesInfo` was inspected, silently overwriting tags and shared field names on model-mismatched notes while reporting `updated=0`.
- **Retry `file-changed` without Anki rollback:** Rejected because newly created notes whose IDs never reached Markdown would be duplicated on the very next scan.
- **Leave `file-changed` non-retryable:** Rejected because pairing the post-edit file stat with the pre-edit hash silently dropped the user's concurrent edit on subsequent scans.

## Consequences

- If the preflight `notesInfo` read fails, the scan ends before sending anything: updating without it could drop status tags or overwrite a mismatched note.
- A file that cannot be written (deleted or locked mid-sync) is handled like a **Concurrent Edit**, and a deferred update or media chunk that fails is reported, so neither stops the other files from getting their **Note IDs**.
- Scans with existing-note edits perform one bounded `notesInfo` preflight before mutating Anki, keeping `API_VERSION` unchanged (`4`) while guaranteeing Dry-Run ↔ Scan parity.
- Rollback only ever deletes **Note IDs** minted during the same scan (zero review history); if Anki is unreachable during rollback, the error is logged and the original `file-changed` issue still warns the user.
