/*Performing plugin operations on markdown file contents*/

import { FROZEN_FIELDS_DICT } from './interfaces/field-interface'
import { AnkiConnectNote, AnkiConnectNoteAndID, ParsedNote } from './interfaces/note-interface'
import { FileData } from './interfaces/settings-interface'
import { Note, InlineNote, RegexNote, AbstractNote, isImageOcclusion, TAG_SEP } from './note'
import { compileCustomRegexp } from './setting-to-data'
import { getFileContentHash } from './scan-optimizations'
import * as AnkiConnect from './anki'
import * as c from './constants'
import { FormatConverter } from './format'
import { embeddedLinks, occlusionProblem } from './occlusion'
import type { ScanIssue } from './files-manager'
import {
	buildAddNotes,
	buildChangeDecks,
	buildCreateDecks,
	buildDeleteNotes,
	buildNoteInfo,
	buildNoteUpdates,
	buildUpdateTags,
	groupTargetDecks,
	joinedNoteTags,
	noteTagsFor
} from './requests'
import { CachedMetadata, HeadingCache } from 'obsidian'

const double_regexp: RegExp = /(?:\r\n|\r|\n)((?:\r\n|\r|\n)(?:<!--)?ID: \d+)/g

const NOTE_ID_REGEXP: RegExp = new RegExp(`(?:<!--)?${c.NOTE_ID_PATTERN}`)

function id_to_str(identifier: number, inline: boolean = false, comment: boolean = false): string {
	let result = 'ID: ' + identifier.toString()
	if (comment) {
		result = '<!--' + result + '-->'
	}
	if (inline) {
		result += ' '
	} else {
		result += '\n'
	}
	return result
}

export function string_insert(text: string, position_inserts: Array<[number, string]>): string {
	/*Insert strings in position_inserts into text, at indices.

    position_inserts will look like:
    [(0, "hi"), (3, "hello"), (5, "beep")]
	Positions refer to coordinates in the ORIGINAL string, so a single
	left-to-right pass (O(L)) replaces the old per-insert realloc (O(N*L)).
	Unlike the previous version, the input array is not sorted in place.*/
	const parts: string[] = []
	let cursor = 0
	const sorted_inserts: Array<[number, string]> = [...position_inserts].sort((a, b): number => a[0] - b[0])
	for (const insertion of sorted_inserts) {
		const position = insertion[0]
		const insert_str = insertion[1]
		parts.push(text.slice(cursor, position))
		parts.push(insert_str)
		cursor = position
	}
	parts.push(text.slice(cursor))
	return parts.join('')
}

/**
 * One future Anki ID waiting to be stamped into the Markdown. The kind
 * selects the ID format at write time (inline IDs trail a space, regexp
 * IDs start on a fresh line).
 */
export interface PendingAdd {
	position: number
	kind: 'note' | 'inline' | 'regex'
	/** Where the note starts, for reports. */
	start: number
}

const ISSUE_SNIPPET_LENGTH = 100

/** One line of a note's text, short enough to identify it in a report. */
function issueSnippet(noteText: string): string {
	return noteText.replace(/\s+/g, ' ').trim().slice(0, ISSUE_SNIPPET_LENGTH)
}

/** The first ID line anywhere in a block, for issues about blocks that are not sent. */
function existingIdIn(noteText: string): number | undefined {
	const match = NOTE_ID_REGEXP.exec(noteText)
	return match ? parseInt(match[1], 10) : undefined
}

/** Line-start offsets for O(log L) offset->line lookup across repeated calls on one file. */
export function buildLineOffsets(text: string): number[] {
	const offsets = [0]
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) {
			offsets.push(i + 1)
		}
	}
	return offsets
}

/** 1-based line number of `position` using precomputed `buildLineOffsets(text)`. */
export function lineAtOffset(offsets: readonly number[], position: number): number {
	let lo = 0
	let hi = offsets.length - 1
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1
		if (offsets[mid] <= position) {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	return lo + 1
}

/** Merge overlapping/adjacent half-open intervals for O(log K) point containment checks. */
function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
	if (intervals.length <= 1) {
		return intervals
	}
	const sorted = [...intervals].sort((a, b) => a[0] - b[0])
	const merged: Array<[number, number]> = [sorted[0]]
	for (let i = 1; i < sorted.length; i++) {
		const [start, end] = sorted[i]
		const last = merged[merged.length - 1]
		if (start <= last[1]) {
			if (end > last[1]) {
				last[1] = end
			}
		} else {
			merged.push([start, end])
		}
	}
	return merged
}

/** True when `position` falls inside any half-open interval `[start, end)` of `merged`. */
function pointInMergedIntervals(position: number, merged: ReadonlyArray<[number, number]>): boolean {
	let lo = 0
	let hi = merged.length - 1
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		const [start, end] = merged[mid]
		if (position < start) {
			hi = mid - 1
		} else if (position >= end) {
			lo = mid + 1
		} else {
			return true
		}
	}
	return false
}

/**
 * Fast, allocation-light extraction of live Anki note IDs from raw Markdown text.
 * Excludes IDs consumed by explicit DELETE lines and IDs inside closed fenced code blocks.
 * The primary parser does not shield fences, so an ID that identifies a block matched by
 * `blockRegexps` is live wherever the block sits, and an unclosed fence hides nothing:
 * missing a live ID here would delete a note and its review history.
 * Used both by AllFile.getNoteIdsInFile() and FileManager.withoutIdsElsewhere().
 */
export function extractLiveNoteIds(
	content: string,
	emptyRegexp: RegExp,
	blockRegexps: readonly RegExp[] = []
): number[] {
	if (!content.includes('ID: ')) {
		return []
	}
	const deleted = mergeIntervals(spans(emptyRegexp, content))
	const fenced = fencedCodeSpans(content, true)
	const blockIds = fenced.length === 0 ? [] : mergeIntervals(blockRegexps.flatMap((re) => blockIdSpans(re, content)))
	const ids: number[] = []
	for (const match of content.matchAll(new RegExp(NOTE_ID_REGEXP, 'g'))) {
		const position = match.index ?? 0
		if (pointInMergedIntervals(position, deleted)) {
			continue
		}
		if (pointInMergedIntervals(position, fenced) && !pointInMergedIntervals(position, blockIds)) {
			continue
		}
		ids.push(parseInt(match[1], 10))
	}
	return ids
}

/** Spans of the last line of each block's body, the only place the parser reads its ID from. */
function blockIdSpans(pattern: RegExp, text: string): Array<[number, number]> {
	return Array.from(text.matchAll(pattern), (match): [number, number] => {
		const body = (match[1] ?? '').trimEnd()
		const bodyStart = match.index + match[0].indexOf(match[1] ?? '')
		return [bodyStart + body.lastIndexOf('\n') + 1, bodyStart + body.length]
	})
}

/**
 * Line-by-line CommonMark fenced code block spans (` ``` ` or `~~~`, length >= 3).
 * Unlike a non-contextual `/```[\s\S]*?```/g` regex, inline multi-backtick spans
 * (e.g. `` ```` ``` ```` ``) never open a fence and an unclosed fence never pairs
 * with the opening fence of a later block to invert intervening card ranges.
 * `closedOnly` leaves out a fence that is never closed.
 */
export function fencedCodeSpans(text: string, closedOnly = false): Array<[number, number]> {
	const result: Array<[number, number]> = []
	let openChar = ''
	let openLen = 0
	let openStart = -1
	let offset = 0
	const lines = text.split('\n')
	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i]
		const lineEnd = offset + rawLine.length + (i + 1 < lines.length ? 1 : 0)
		const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
		if (openStart === -1) {
			const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
			if (openMatch) {
				const fence = openMatch[1]
				const info = openMatch[2]
				// CommonMark: backtick fence info strings cannot contain backticks.
				if (fence[0] !== '`' || !info.includes('`')) {
					openChar = fence[0]
					openLen = fence.length
					openStart = offset
				}
			}
		} else {
			const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
			if (closeMatch && closeMatch[1][0] === openChar && closeMatch[1].length >= openLen) {
				result.push([openStart, lineEnd])
				openStart = -1
			}
		}
		offset = lineEnd
	}
	if (openStart !== -1 && !closedOnly) {
		result.push([openStart, text.length])
	}
	return result
}

function spans(pattern: RegExp, text: string): Array<[number, number]> {
	/*Return a list of span-tuples for matches of pattern in text.*/
	const output: Array<[number, number]> = []
	const matches = text.matchAll(pattern)
	for (const match of matches) {
		output.push([match.index, match.index + match[0].length])
	}
	return output
}

interface SpanIndex {
	sorted: Array<[number, number]>
	prefixMaxEnd: number[]
}

function buildSpanIndex(rawSpans: ReadonlyArray<[number, number]>): SpanIndex {
	const sorted = [...rawSpans].sort((a, b) => a[0] - b[0])
	const prefixMaxEnd = new Array<number>(sorted.length)
	let maxEnd = -Infinity
	for (let i = 0; i < sorted.length; i++) {
		if (sorted[i][1] > maxEnd) {
			maxEnd = sorted[i][1]
		}
		prefixMaxEnd[i] = maxEnd
	}
	return { sorted, prefixMaxEnd }
}

/** Exact O(log K) equivalent of `spans.some(el => span[0] >= el[0] - 1 && span[1] <= el[1] + 1)`. */
function containedInIndex(span: [number, number], index: SpanIndex): boolean {
	const { sorted, prefixMaxEnd } = index
	if (sorted.length === 0) {
		return false
	}
	const maxStart = span[0] + 1
	const minEnd = span[1] - 1
	let lo = 0
	let hi = sorted.length - 1
	let right = -1
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		if (sorted[mid][0] <= maxStart) {
			right = mid
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	for (let i = right; i >= 0 && prefixMaxEnd[i] >= minEnd; i--) {
		if (sorted[i][1] >= minEnd) {
			return true
		}
	}
	return false
}

function contained_in(span: [number, number], spans: Array<[number, number]>): boolean {
	/*Return whether span is contained in spans (+- 1 leeway)*/
	return spans.some((element) => span[0] >= element[0] - 1 && span[1] <= element[1] + 1)
}

function* findignore(
	pattern: RegExp,
	text: string,
	ignore_spans: Array<[number, number]>,
	index?: SpanIndex,
	tailStart?: number
): IterableIterator<RegExpMatchArray> {
	const matches = text.matchAll(pattern)
	for (const match of matches) {
		const span: [number, number] = [match.index, match.index + match[0].length]
		if (index !== undefined && tailStart !== undefined) {
			if (containedInIndex(span, index)) {
				continue
			}
			let hitTail = false
			for (let i = tailStart; i < ignore_spans.length; i++) {
				const el = ignore_spans[i]
				if (span[0] >= el[0] - 1 && span[1] <= el[1] + 1) {
					hitTail = true
					break
				}
			}
			if (!hitTail) {
				yield match
			}
		} else if (!contained_in(span, ignore_spans)) {
			yield match
		}
	}
}

/**
 * Order custom patterns longest-first so overlapping customs are claimed by
 * the most specific pattern (SR inlineSeparators precedent). Without this,
 * insertion order decides and both the short and long pattern add duplicate
 * notes. Stable for ties; single-pattern scans (including the parity
 * fixture) are unaffected. Deliberately NOT an inline-code guard: single
 * backtick spans and fences are already shielded via OBS_CODE_REGEXP /
 * OBS_DISPLAY_CODE_REGEXP pushes in add_spans_to_ignore, and odd-backtick
 * counting would only cover exotic multi-backtick arrangements.
 */
function longestFirst(entries: Array<[string, string]>): Array<[string, string]> {
	return [...entries].sort((a, b) => b[1].length - a[1].length)
}

abstract class AbstractFile {
	file: string
	path: string
	url: string
	original_file: string
	data: FileData
	file_cache: CachedMetadata

	frozen_fields_dict: FROZEN_FIELDS_DICT = {}
	target_deck = ''
	global_tags = ''
	deckMap: Array<{ position: number; deck: string }> = []
	note_edit_deck_map: Array<{ card_ids: number[]; deck: string }> = []
	frontmatter_has_deck = false

	notes_to_add: AnkiConnectNote[] = []
	notes_to_edit: AnkiConnectNoteAndID[] = []
	notes_to_delete: number[] = []
	all_notes_to_add: AnkiConnectNote[] = []

	note_ids: Array<number | null> = []
	card_ids: number[] = []
	tags: string[] = []

	formatter: FormatConverter

	constructor(file_contents: string, path: string, url: string, data: FileData, file_cache: CachedMetadata) {
		this.data = data
		this.file = file_contents
		this.path = path
		this.url = url
		this.original_file = this.file
		this.file_cache = file_cache
		this.formatter = new FormatConverter(file_cache, this.data.vault_name)
	}

	setup_frozen_fields_dict() {
		const frozen_fields_dict: FROZEN_FIELDS_DICT = {}
		for (const [note_type, fields] of Object.entries(this.data.fields_dict)) {
			const temp_dict: Record<string, string> = {}
			for (const field of fields) {
				temp_dict[field] = ''
			}
			frozen_fields_dict[note_type] = temp_dict
		}
		for (const match of this.file.matchAll(this.data.FROZEN_REGEXP)) {
			const [note_type, fields]: [string, string] = [match[1], match[2]]
			const virtual_note = note_type + '\n' + fields
			const parsed_fields: Record<string, string> = new Note(
				virtual_note,
				this.data.fields_dict,
				this.data.curly_cloze,
				this.data.highlights_to_cloze,
				this.formatter
			).getFields()
			frozen_fields_dict[note_type] = parsed_fields
		}
		this.frozen_fields_dict = frozen_fields_dict
	}

	setup_target_deck() {
		// Check if a TARGET DECK line exists in YAML frontmatter (between first --- and second ---).
		// If so, lock the entire file to that deck and ignore any body TARGET DECK lines.
		// Otherwise, build a position→deck map from all body TARGET DECK lines.
		this.deckMap = []
		this.frontmatter_has_deck = false

		const firstMatch = this.file.match(this.data.DECK_REGEXP)
		if (!firstMatch) {
			this.target_deck = this.data.template['deckName']
			return
		}

		// Detect YAML frontmatter at start of file (tolerating optional UTF-8 BOM and CRLF).
		const fmMatch = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(this.file)
		const deckPos: number = firstMatch.index ?? 0
		const firstMatchInFrontmatter = fmMatch !== null && deckPos > 0 && deckPos < fmMatch[0].length

		if (firstMatchInFrontmatter) {
			// Frontmatter lock: all cards go to the frontmatter deck, body lines ignored
			this.frontmatter_has_deck = true
			this.target_deck = firstMatch[1]
			this.deckMap = [{ position: 0, deck: firstMatch[1] }]
			return
		}

		// No frontmatter lock: build position→deck map from all body TARGET DECK lines
		this.target_deck = firstMatch[1]
		const deckRegexGlobal = new RegExp(this.data.DECK_REGEXP.source, 'gm')
		for (const match of this.file.matchAll(deckRegexGlobal)) {
			this.deckMap.push({ position: match.index, deck: match[1] })
		}
	}

	getDeckForPosition(position: number): string {
		if (this.frontmatter_has_deck) {
			return this.target_deck
		}
		let result = this.target_deck
		for (const entry of this.deckMap) {
			if (entry.position < position) {
				result = entry.deck
			} else {
				break
			}
		}
		return result
	}

	setup_global_tags() {
		const result = this.file.match(this.data.TAG_REGEXP)
		this.global_tags = result ? result[1] : ''
	}

	getHash(): string {
		return getFileContentHash(this.file)
	}

	/**
	 * Note IDs present in the file text, used for orphan tracking.
	 * IDs consumed by an explicit DELETE line are excluded: those notes are
	 * being removed on purpose, so they must not count as "still present".
	 * IDs inside closed fenced code blocks are excluded too: a doc example such as
	 * ```<!--ID: 999-->``` must not shield a phantom note from deletion. The ID of a
	 * whole START...END block counts even there, because the parser syncs that block.
	 * (Parser shielding itself is a deliberate NO-GO — see AGENTS.md.)
	 */
	getNoteIdsInFile(): number[] {
		return extractLiveNoteIds(this.file, this.data.EMPTY_REGEXP, [this.data.NOTE_REGEXP, this.data.INLINE_REGEXP])
	}

	abstract scanFile(): void

	scanDeletions() {
		const fenced = fencedCodeSpans(this.file, true)
		for (const match of this.file.matchAll(this.data.EMPTY_REGEXP)) {
			if (!pointInMergedIntervals(match.index, fenced)) {
				this.notes_to_delete.push(parseInt(match[1]))
			}
		}
	}

	getContextAtIndex(position: number): string {
		const result: string = this.path
		let currentContext: HeadingCache[] = []
		const headings = this.file_cache.headings
		if (!headings || headings.length === 0) {
			return result
		}
		for (const currentHeading of headings) {
			if (position < currentHeading.position.start.offset) {
				//We've gone past position now with headings, so let's return!
				break
			}
			let insert_index: number = 0
			for (const contextHeading of currentContext) {
				if (currentHeading.level > contextHeading.level) {
					insert_index += 1
					continue
				}
				break
			}
			currentContext = currentContext.slice(0, insert_index)
			currentContext.push(currentHeading)
		}
		const escapeSegment = (segment: string): string =>
			segment.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
		const heading_strs: string[] = []
		for (const contextHeading of currentContext) {
			heading_strs.push(escapeSegment(contextHeading.heading))
		}
		const result_arr: string[] = [escapeSegment(result)]
		result_arr.push(...heading_strs)
		return result_arr.join(' > ')
	}

	abstract writeIDs(): void

	removeEmpties() {
		const fenced = fencedCodeSpans(this.file, true)
		const removed = spans(this.data.EMPTY_REGEXP, this.file).filter(
			([start]) => !pointInMergedIntervals(start, fenced)
		)
		let text = ''
		let cursor = 0
		for (const [start, end] of removed) {
			text += this.file.slice(cursor, start)
			cursor = end
		}
		this.file = text + this.file.slice(cursor)
	}

	getCreateDecks(): AnkiConnect.AnkiConnectRequest {
		return buildCreateDecks(this.all_notes_to_add)
	}

	getAddNotes(): AnkiConnect.AnkiConnectRequest {
		return buildAddNotes(this.all_notes_to_add)
	}

	getDeleteNotes(): AnkiConnect.AnkiConnectRequest {
		return buildDeleteNotes(this.notes_to_delete)
	}

	/**
	 * Build the update batch for existing notes. `useUpdateNote` consolidates
	 * fields and tags into one action per note (AnkiConnect >= updateNote);
	 * false keeps the legacy updateNoteFields-only batch.
	 */
	getNoteUpdates(useUpdateNote: boolean, skipIds?: ReadonlySet<number>): AnkiConnect.AnkiConnectRequest {
		return buildNoteUpdates(this.notes_to_edit, useUpdateNote, (parsed) => this.noteTagsFor(parsed), skipIds)
	}

	/** Tags an existing note should carry in Anki: note tags plus file-level tags. */
	noteTagsFor(parsed: AnkiConnectNoteAndID): string[] {
		return noteTagsFor(parsed.note.tags, this.global_tags)
	}

	getNoteInfo(): AnkiConnect.AnkiConnectRequest {
		return buildNoteInfo(this.notes_to_edit)
	}

	getChangeDecks(): AnkiConnect.AnkiConnectRequest {
		return buildChangeDecks(this.getTargetDeckByCardGrouped())
	}

	/**
	 * Where the real scan would move each card: card ID → target deck.
	 * Shared by the real scan (requests_2) and the dry-run diff so both agree
	 * on what "the deck should be" means. A real scan passes nothing and uses
	 * what parse_requests_1 recorded; the dry-run passes its own notesInfo read.
	 */
	getTargetDeckByCard(
		cardIds: number[] = this.card_ids,
		noteDecks: Array<{ card_ids: number[]; deck: string }> = this.note_edit_deck_map
	): Map<number, string> {
		const byCard = new Map<number, string>()
		const grouped = groupTargetDecks(this.frontmatter_has_deck, this.target_deck, cardIds, noteDecks)
		for (const [deck, deckCardIds] of grouped) {
			for (const cardId of deckCardIds) {
				byCard.set(cardId, deck)
			}
		}
		return byCard
	}

	private getTargetDeckByCardGrouped(): Map<string, number[]> {
		return groupTargetDecks(this.frontmatter_has_deck, this.target_deck, this.card_ids, this.note_edit_deck_map)
	}

	getUpdateTags(skipIds?: ReadonlySet<number>): AnkiConnect.AnkiConnectRequest {
		return buildUpdateTags(
			this.notes_to_edit,
			(parsed) => joinedNoteTags(parsed.note.tags, this.global_tags),
			skipIds
		)
	}
}

export class AllFile extends AbstractFile {
	ignore_spans: [number, number][] = []
	custom_regexps: Record<string, string>
	inline_notes_to_add: AnkiConnectNote[] = []
	regex_notes_to_add: AnkiConnectNote[] = []
	/**
	 * Where each future Anki ID must be stamped, in add order (regular notes,
	 * then inline, then custom-regexp). writeIDs zips this positionally with
	 * note_ids, replacing the three parallel id_indexes arrays and their
	 * offset arithmetic.
	 */
	pendingAdds: PendingAdd[] = []
	/** Notes this file cannot sync as written; reported, never sent to Anki. */
	parseIssues: ScanIssue[] = []
	private editedIds = new Set<number>()
	/** Offset of the block carrying each edited note ID. */
	private editStarts = new Map<number, number>()
	/** Lazily computed line-start offsets for O(log L) lineAt lookups. */
	private lineOffsets?: number[]

	private lineOf(position: number): number {
		if (this.lineOffsets === undefined) {
			this.lineOffsets = buildLineOffsets(this.file)
		}
		return lineAtOffset(this.lineOffsets, position)
	}

	constructor(file_contents: string, path: string, url: string, data: FileData, file_cache: CachedMetadata) {
		super(file_contents, path, url, data, file_cache)
		this.custom_regexps = data.custom_regexps
	}

	add_spans_to_ignore() {
		this.ignore_spans = []
		const hasCustomRegexps = Object.values(this.custom_regexps).some((r) => Boolean(r && r.trim()))
		if (!hasCustomRegexps) {
			return
		}
		this.ignore_spans.push(...spans(this.data.FROZEN_REGEXP, this.file))
		const deckRegexGlobal = new RegExp(this.data.DECK_REGEXP.source, 'gm')
		for (const match of this.file.matchAll(deckRegexGlobal)) {
			this.ignore_spans.push([match.index, match.index + match[0].length])
		}
		const tag_result = this.file.match(this.data.TAG_REGEXP)
		if (tag_result) {
			const tagPos: number = tag_result.index ?? 0
			this.ignore_spans.push([tagPos, tagPos + tag_result[0].length])
		}
		this.ignore_spans.push(...spans(this.data.NOTE_REGEXP, this.file))
		this.ignore_spans.push(...spans(this.data.INLINE_REGEXP, this.file))
		this.ignore_spans.push(...spans(c.OBS_INLINE_MATH_REGEXP, this.file))
		this.ignore_spans.push(...spans(c.OBS_DISPLAY_MATH_REGEXP, this.file))
		this.ignore_spans.push(...spans(c.OBS_CODE_REGEXP, this.file))
		this.ignore_spans.push(...spans(c.OBS_DISPLAY_CODE_REGEXP, this.file))
	}

	setupScan() {
		this.setup_frozen_fields_dict()
		this.setup_target_deck()
		this.setup_global_tags()
		this.add_spans_to_ignore()
		this.notes_to_add = []
		this.inline_notes_to_add = []
		this.regex_notes_to_add = []
		this.pendingAdds = []
		this.parseIssues = []
		this.editedIds = new Set()
		this.editStarts = new Map()
		this.notes_to_edit = []
		this.notes_to_delete = []
		this.note_edit_deck_map = []
	}

	/**
	 * Shared add-vs-edit classification for scanPattern and search(): a block
	 * with a problem is never sent, then a block with no ID is new, one with
	 * an ID Anki does not have is stale, and the rest are edits. Callers
	 * differ only in what each outcome does, so each branch is a callback.
	 * Returns false only for a missing cloze, letting search() undo its
	 * ignore-span bookkeeping for non-notes.
	 */
	private resolveParsed(
		parsed: ParsedNote,
		opts: {
			onNew: (identifier: number | null) => void
			onUnknownId: (identifier: number | null) => void
			onEdit: () => void
			onClozeError?: () => void
			onUnknownType?: () => void
		}
	): boolean {
		if (parsed.problem === 'missing-cloze') {
			opts.onClozeError?.()
			return false
		}
		if (parsed.problem === 'unknown-type') {
			opts.onUnknownType?.()
			return true
		}
		if (parsed.identifier == null) {
			opts.onNew(parsed.identifier)
			return true
		}
		if (!this.data.EXISTING_IDS.has(parsed.identifier)) {
			opts.onUnknownId(parsed.identifier)
			return true
		}
		opts.onEdit()
		return true
	}

	/** 1-based line of the block behind `all_notes_to_add[index]`. */
	addedNoteLine(index: number): number | undefined {
		const start = this.pendingAdds[index]?.start
		return start === undefined ? undefined : this.lineOf(start)
	}

	/** 1-based line of the block carrying this note ID (the last one, if repeated). */
	editedNoteLine(noteId: number): number | undefined {
		const start = this.editStarts.get(noteId)
		return start === undefined ? undefined : this.lineOf(start)
	}

	private addParseIssue(
		kind: ScanIssue['kind'],
		position: number,
		noteText: string,
		error: string,
		noteId?: number
	): void {
		this.parseIssues.push({
			file: this.path,
			kind,
			error,
			line: this.lineOf(position),
			snippet: issueSnippet(noteText),
			...(noteId === undefined ? {} : { noteId })
		})
	}

	/**
	 * An occlusion with no image has nothing to draw on, so it is not sent: a new
	 * note is not created, and a note with an ID keeps what it has in Anki. Its ID
	 * stays in the text, so it does not count as removed.
	 */
	private refuseMissingImage(parsed: ParsedNote, noteText: string, position: number): boolean {
		const { mediaExists } = this.data
		if (mediaExists === undefined || !isImageOcclusion(parsed.note.modelName) || parsed.problem !== undefined) {
			return false
		}
		const missing = embeddedLinks(noteText).filter((link) => !mediaExists(link))
		if (missing.length === 0) {
			return false
		}
		// This issue names them, so the media step need not report them again.
		missing.forEach((link) => this.formatter.detectedMedia.delete(link))
		this.addParseIssue(
			'occlusion-image-missing',
			position,
			noteText,
			`Image Occlusion note was not sent to Anki: not in the vault: ${missing.join(', ')}. The next scan tries again.`,
			existingIdIn(noteText)
		)
		return true
	}

	scanPattern(
		pattern: RegExp,
		createNote: (text: string) => AbstractNote,
		notesToAdd: AnkiConnectNote[],
		kind: 'note' | 'inline'
	) {
		for (const note_match of this.file.matchAll(pattern)) {
			const [note, position]: [string, number] = [
				note_match[1],
				note_match.index + note_match[0].indexOf(note_match[1]) + note_match[1].length
			]
			const parsed = createNote(note).parse(
				this.getDeckForPosition(note_match.index),
				this.url,
				this.frozen_fields_dict,
				this.data,
				this.data.add_context ? this.getContextAtIndex(note_match.index) : ''
			)
			if (this.refuseMissingImage(parsed, note, note_match.index)) {
				continue
			}
			this.resolveParsed(parsed, {
				onNew: () => {
					parsed.note.tags.push(...this.global_tags.split(TAG_SEP))
					notesToAdd.push(parsed.note)
					this.pendingAdds.push({ position, kind, start: note_match.index })
				},
				onUnknownType: () => {
					console.warn('Did not recognise note type ', parsed.note.modelName, ' in file ', this.path)
					this.addParseIssue(
						'unknown-note-type',
						note_match.index,
						note,
						`Unknown note type "${parsed.note.modelName}": the note was not sent to Anki. If the type is new, refresh the note type table in the plugin settings.`
					)
				},
				onUnknownId: (identifier) => {
					console.warn('Note with id', identifier, ' in file ', this.path, ' does not exist in Anki!')
					this.addParseIssue(
						'stale-note-id',
						note_match.index,
						note,
						`Note ${identifier} does not exist in Anki, so this block was not synced. Remove its ID line to create the note again.`,
						identifier ?? undefined
					)
				},
				onClozeError: () => {
					this.addParseIssue(
						'cloze-without-deletions',
						note_match.index,
						note,
						isImageOcclusion(parsed.note.modelName)
							? `Image Occlusion note was not sent to Anki: ${occlusionProblem(Object.values(parsed.note.fields))}.`
							: 'Cloze note has no cloze deletions, so it was not sent to Anki. Add a deletion or change its type.',
						existingIdIn(note)
					)
				},
				onEdit: () => {
					const noteId = parsed.identifier as number
					if (this.editedIds.has(noteId)) {
						this.addParseIssue(
							'duplicate-note-id',
							note_match.index,
							note,
							`Note ID ${noteId} is used by more than one block in this file, so they overwrite the same Anki note. Remove the ID line from the block that should become its own card.`,
							noteId
						)
					}
					this.editedIds.add(noteId)
					this.editStarts.set(noteId, note_match.index)
					this.notes_to_edit.push(parsed)
				}
			})
		}
	}

	scanNotes() {
		this.scanPattern(
			this.data.NOTE_REGEXP,
			(note) =>
				new Note(
					note,
					this.data.fields_dict,
					this.data.curly_cloze,
					this.data.highlights_to_cloze,
					this.formatter
				),
			this.notes_to_add,
			'note'
		)
	}

	scanInlineNotes() {
		this.scanPattern(
			this.data.INLINE_REGEXP,
			(note) =>
				new InlineNote(
					note,
					this.data.fields_dict,
					this.data.curly_cloze,
					this.data.highlights_to_cloze,
					this.formatter
				),
			this.inline_notes_to_add,
			'inline'
		)
	}

	search(note_type: string, regexp_str: string) {
		//Search the file for regex matches
		//ignoring matches inside ignore_spans,
		//and adding any matches to ignore_spans.
		const reportUnknownId = (identifier: number | null, position: number, noteText: string): void => {
			console.warn('Note with id', identifier, ' in file ', this.path, ' does not exist in Anki!')
			this.addParseIssue(
				'stale-note-id',
				position,
				noteText,
				`Note ${identifier} does not exist in Anki, so this block was not synced. Remove its ID line to create the note again.`,
				identifier ?? undefined
			)
		}
		const compiled = this.data.compiled_custom_regexps?.get(note_type) ?? compileCustomRegexp(regexp_str)
		if (compiled.error !== undefined) {
			console.warn(`Invalid custom regexp for "${note_type}" in file ${this.path}:`, compiled.error)
			this.addParseIssue(
				'invalid-custom-regexp',
				0,
				regexp_str,
				`Invalid custom regular expression for "${note_type}": ${compiled.error}`
			)
			return
		}
		for (const { searchId: search_id, searchTags: search_tags, regexp } of compiled.variants) {
			const spanIndex = buildSpanIndex(this.ignore_spans)
			const tailStart = this.ignore_spans.length
			for (const match of findignore(regexp, this.file, this.ignore_spans, spanIndex, tailStart)) {
				const matchPos: number = match.index ?? 0
				this.ignore_spans.push([matchPos, matchPos + match[0].length])
				const parsed: ParsedNote = new RegexNote(
					match,
					note_type,
					this.data.fields_dict,
					search_tags,
					search_id,
					this.data.curly_cloze,
					this.data.highlights_to_cloze,
					this.formatter
				).parse(
					this.getDeckForPosition(matchPos),
					this.url,
					this.frozen_fields_dict,
					this.data,
					this.data.add_context ? this.getContextAtIndex(matchPos) : ''
				)
				if (this.refuseMissingImage(parsed, match[0], matchPos)) {
					continue
				}
				if (search_id) {
					const consumed = this.resolveParsed(parsed, {
						onNew: (identifier) => reportUnknownId(identifier, matchPos, match[0]),
						onUnknownId: (identifier) => reportUnknownId(identifier, matchPos, match[0]),
						onUnknownType: () => {
							console.warn('Did not recognise note type ', parsed.note.modelName, ' in file ', this.path)
							this.addParseIssue(
								'unknown-note-type',
								matchPos,
								match[0],
								`Unknown note type "${parsed.note.modelName}": the note was not sent to Anki. If the type is new, refresh the note type table in the plugin settings.`
							)
						},
						onClozeError: () => {
							if (parsed.identifier != null && this.data.EXISTING_IDS.has(parsed.identifier)) {
								this.addParseIssue(
									'cloze-without-deletions',
									matchPos,
									match[0],
									isImageOcclusion(parsed.note.modelName)
										? `Image Occlusion note was not sent to Anki: ${occlusionProblem(Object.values(parsed.note.fields))}.`
										: 'Cloze note has no cloze deletions, so it was not sent to Anki. Add a deletion or change its type.',
									parsed.identifier
								)
							}
						},
						onEdit: () => {
							const noteId = parsed.identifier as number
							if (this.editedIds.has(noteId)) {
								this.addParseIssue(
									'duplicate-note-id',
									matchPos,
									match[0],
									`Note ID ${noteId} is used by more than one block in this file, so they overwrite the same Anki note. Remove the ID line from the block that should become its own card.`,
									noteId
								)
							}
							this.editedIds.add(noteId)
							this.editStarts.set(noteId, matchPos)
							this.notes_to_edit.push(parsed)
						}
					})
					if (!consumed) {
						// This means it wasn't actually a note! So we should remove it from ignore_spans
						this.ignore_spans.pop()
					}
					continue
				}
				// Without an ID group every match is a fresh note, unless it
				// is a Cloze with no deletion: that one is not a note at all.
				const consumed = this.resolveParsed(parsed, {
					onNew: () => {
						parsed.note.tags.push(...this.global_tags.split(TAG_SEP))
						this.regex_notes_to_add.push(parsed.note)
						this.pendingAdds.push({
							position: matchPos + match[0].length,
							kind: 'regex',
							start: matchPos
						})
					},
					onUnknownType: () => {
						console.warn('Did not recognise note type ', parsed.note.modelName, ' in file ', this.path)
						this.addParseIssue(
							'unknown-note-type',
							matchPos,
							match[0],
							`Unknown note type "${parsed.note.modelName}": the note was not sent to Anki. If the type is new, refresh the note type table in the plugin settings.`
						)
					},
					onUnknownId: () => undefined,
					onEdit: () => undefined
				})
				if (!consumed) {
					// This means it wasn't actually a note! So we should remove it from ignore_spans
					this.ignore_spans.pop()
				}
			}
		}
	}

	scanFile() {
		this.setupScan()
		this.scanNotes()
		this.scanInlineNotes()
		for (const [note_type, regexp_str] of longestFirst(Object.entries(this.custom_regexps))) {
			if (regexp_str) {
				this.search(note_type, regexp_str)
			}
		}
		this.all_notes_to_add = this.notes_to_add.concat(this.inline_notes_to_add).concat(this.regex_notes_to_add)
		this.scanDeletions()
	}

	fix_newline_ids() {
		this.file = this.file.replace(double_regexp, '$1')
	}

	writeIDs() {
		// note_ids runs in add order (regular, inline, regexp), exactly the
		// order pendingAdds was appended in, so a positional zip replaces the
		// old offset arithmetic (index, index + notes_to_add.length, ...).
		const inserts: Array<[number, string]> = []
		this.pendingAdds.forEach((add: PendingAdd, index: number) => {
			const identifier: number | null = this.note_ids[index]
			if (!identifier) {
				return
			}
			if (add.kind === 'inline') {
				inserts.push([add.position, id_to_str(identifier, true, this.data.comment)])
			} else if (add.kind === 'regex') {
				inserts.push([add.position, '\n' + id_to_str(identifier, false, this.data.comment)])
			} else {
				inserts.push([add.position, id_to_str(identifier, false, this.data.comment)])
			}
		})
		if (inserts.length === 0) {
			return
		}
		this.file = string_insert(this.file, inserts)
		this.fix_newline_ids()
	}
}
