# Formatting: Markdown, math, media, links, context

> Based on the [upstream wiki](https://github.com/ObsidianToAnki/Obsidian_to_Anki/wiki)
> (© Pseudonium), updated for this fork's correctness fixes ([ADR 0004](./adr/0004-correctness-over-upstream-legacy-bugs.md)).

## Markdown and HTML

Standard Markdown in fields renders as HTML in Anki. `==highlight==` becomes
`<mark>…</mark>` (outside code spans and before media/link HTML injection).
Outer `<p>…</p>` tags are stripped only when a field renders as a single
paragraph; multi-paragraph fields keep balanced `<p>…</p>` tags.

## Math and code

- Inline math: `$x = 5$` → `\(x = 5\)`
- Display math: `$$z = 10$$` → `\[z = 10\]`

Fenced and inline code spans are masked **before** math conversion, so `$HOME`
or `$1` inside code never turns into LaTeX math, and neither do two single `$` with
code between them (two prices, for example). Math spans are masked before
Markdown/Cloze processing, so `{braces}` inside math never become clozes.

## Images

- Web: `![alt](https://…/img.png)` — copied image address works.
- Local vault embeds: `![[img.png]]`, `![[img.png|caption]]`, or sized
  `![[img.png|300]]` (pure numbers render as `width="300"`). Image extensions
  (`.png`, `.jpg`, `.jpeg`, `.gif`, `.bmp`, `.svg`, `.tiff`, `.webp`) are
  matched case-insensitively.

Media uploads are lazy: files already in `Added Media` that Anki still holds are
skipped unless you clear the Media Cache in settings. A file Anki no longer has
is sent again the next time a scan reads a note citing it. A file that changed
under the same name is [sent again](./parity.md#when-an-image-changes) if Anki
still holds what was sent, and reported as `media-differs` if not. Two different
vault files sharing the same basename are refused as `media-collision` instead of
overwriting each other in Anki's flat media folder ([ADR 0002](./adr/0002-refuse-media-collisions.md)).

## Audio

- Local vault embeds: `![[record.mp3]]` / `![[record.wav]]` (matched
  case-insensitively for `.wav`, `.m4a`, `.flac`, `.mp3`, `.wma`, `.aac`,
  `.webm`, `.mp4`), rendered as `[sound:record.mp3]`.

## Links

Markdown links and `[[wikilinks]]` resolve to Anki links with HTML-escaped
labels. With `Add File Link`, an `obsidian://open?vault=…&file=…` link labeled
`Obsidian - <filename>` is appended to the configured field per note type
(`FILE_LINK_FIELDS`).

## Obsidian tags and context

- `Add Obsidian Tags`: `#tags` in fields (outside `<code>`/`<pre>` and HTML
  attributes) become Anki tags and are removed from field text. Unicode tags
  are supported.
- `Add Context`: appends HTML-escaped `path > Heading > Subheading` (note
  position in the heading tree) to the configured field per note type
  (`CONTEXT_FIELDS`).

Example: `Math/Functions/test.md` with note under `# Overall` → `## Subheading 2`
gives context `Math/Functions/test.md > Overall > Subheading 2`.
