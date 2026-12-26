# Prioritize correctness over upstream parity for legacy parser and formatter bugs

Upstream `ObsidianToAnki/Obsidian_to_Anki` has been stalled since Feb 2024 and exhibits concrete data-corrupting defects: Windows CRLF (`\r\n`) files fail to parse card blocks, `$...$` inside code fences/inline code is rewritten into math delimiters, `OBS_TAG_REGEXP` strips Markdown headings/numbers/hex colors while missing multiline tags, and multi-paragraph `<p>…</p>` stripping produces unbalanced HTML. This fork fixes these defects and records every observable difference as a known intentional divergence in `tests/parity/CONTRACT.md` rather than preserving broken behavior for strict upstream parity.

## Considered Options

- **Preserve strict upstream parity across parse/format:** Rejected because it leaves Windows vaults, code-heavy flashcards, and multi-paragraph cards permanently broken.
- **Fix only bugs unexercised by existing parity fixtures:** Rejected because correctness would be dictated arbitrarily by historical fixture coverage rather than user impact.

## Consequences

- Any parse/format fix that diverges from the pinned upstream SHA must add a fixture or documented entry in `tests/parity/CONTRACT.md` (and `KNOWN_DIVERGENT` where applicable), keeping divergences deliberate and regression-tested.
