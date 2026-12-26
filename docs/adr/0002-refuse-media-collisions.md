# Refuse basename media collisions instead of overwriting or renaming

Anki stores all **Media Assets** in a single flat folder keyed by basename, whereas an Obsidian vault organizes files in directories. When two distinct vault files compete for the same basename—or a newly referenced vault file shares a basename with an unrecorded file already in Anki—the scan refuses to overwrite silently and reports an actionable **Scan Issue**: a **Media Collision** (`media-collision`) between two vault files, or a **Media Difference** (`media-differs`) when the vault and Anki hold different files under one name.

## Considered Options

- **Prefix uploaded filenames with a path or content hash:** Rejected because renaming alters filenames inside existing Anki collections, breaks deck portability, and forces re-uploads across already-synced notes.
- **Last-writer-wins overwrite:** Rejected because cards in one folder silently display another folder's image, and Anki-only media can be destroyed without warning.

## Consequences

- Media filenames in Anki stay clean and unchanged, at the cost of requiring users to disambiguate colliding vault basenames or settle differences with Anki's copy.
- **Whole-Vault Scans** prune **Media Records** and `Added Media` entries whose vault files no longer exist, preventing deleted files from shadowing future assets of the same name.
