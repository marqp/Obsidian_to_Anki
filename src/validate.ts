import { AllFile, buildLineOffsets, fencedCodeSpans, lineAtOffset } from './file'
import type { ScanIssue } from './files-manager'
import type { FileData } from './interfaces/settings-interface'
import { escapeRegex, NOTE_ID_PATTERN } from './constants'

type ValidationKind =
	| Extract<
			ScanIssue['kind'],
			| 'cloze-without-deletions'
			| 'occlusion-image-missing'
			| 'unknown-note-type'
			| 'stale-note-id'
			| 'duplicate-note-id'
			| 'invalid-custom-regexp'
	  >
	| 'unterminated-block'
	| 'end-marker-collision'
	| 'literal-field-label'
	| 'missing-back-label'

interface ValidationIssue {
	file: string
	kind: ValidationKind
	/** error: the card is missing or wrong in Anki. warning: worth a look. */
	severity: 'error' | 'warning'
	message: string
	line?: number
	snippet?: string
	noteId?: number
}

export interface ValidationReport {
	filesChecked: number
	blocks: number
	errors: number
	warnings: number
	/** False when Anki was closed: IDs were not checked against it. */
	ankiChecked: boolean
	byKind: Partial<Record<ValidationKind, number>>
	issues: ValidationIssue[]
}

export interface ValidationInput {
	path: string
	text: string
	data: FileData
}

export interface ValidationOptions {
	beginNote: string
	/** Note IDs Anki knows; omitted when Anki cannot be asked. */
	existingIds?: ReadonlySet<number>
}

const ID_PATTERN = new RegExp(`(?:<!--)?${NOTE_ID_PATTERN}`, 'g')
const SNIPPET_LENGTH = 100

function lineAt(text: string, position: number): number {
	return text.slice(0, position).split('\n').length
}

function snippetOf(text: string): string {
	return text.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_LENGTH)
}

function idsIn(text: string): Set<number> {
	return new Set(Array.from(text.matchAll(ID_PATTERN), (match) => parseInt(match[1], 10)))
}

/** Problems visible in the block structure, which the parser reads past silently. */
function structuralIssues(input: ValidationInput, beginNote: string): { issues: ValidationIssue[]; blocks: number } {
	const { path, text, data } = input
	const issues: ValidationIssue[] = []
	const offsets = buildLineOffsets(text)
	const escapedBegin = escapeRegex(beginNote)
	const beginLine = new RegExp(`^${escapedBegin}[ ]*\\r?$`, 'gm')
	const nestedBegin = new RegExp(`^${escapedBegin}[ ]*\\r?$`, 'm')
	const blockSpans: Array<[number, number]> = []
	const allFields = new Set(Object.values(data.fields_dict).flat())
	for (const match of text.matchAll(data.NOTE_REGEXP)) {
		const end = match.index + match[0].length
		blockSpans.push([match.index, end])
		const body = match[1]
		const next = text[end]
		if (next !== undefined && next !== '\n' && next !== '\r') {
			issues.push({
				file: path,
				kind: 'end-marker-collision',
				severity: 'error',
				message:
					'A line starting with the end marker closed this block early, so the text after it is lost. Reword the line.',
				line: lineAtOffset(offsets, end),
				snippet: snippetOf(body)
			})
		}
		const nested = nestedBegin.exec(body)
		if (nested) {
			issues.push({
				file: path,
				kind: 'unterminated-block',
				severity: 'error',
				message: 'This block has no end marker before the next one starts, so the two became one card.',
				line: lineAtOffset(offsets, match.index),
				snippet: snippetOf(body)
			})
		}
		const rawLines = body.split(/\r?\n/)
		const firstNonEmpty = rawLines.findIndex((line) => line.trim() !== '')
		if (firstNonEmpty === -1) {
			continue
		}
		const noteType = rawLines[firstNonEmpty].trim()
		const fields = data.fields_dict[noteType]
		if (!fields) {
			continue
		}
		// Lines without a label stay in the field above, so a Basic block with no
		// "Back:" line puts its answer on the front and makes a card with no back.
		// A block that swallowed the next one is already reported, and its labels prove nothing.
		if (
			!nested &&
			fields[1] === 'Back' &&
			!rawLines.slice(firstNonEmpty + 1).some((line) => line.startsWith('Back:'))
		) {
			issues.push({
				file: path,
				kind: 'missing-back-label',
				severity: 'warning',
				message: `No line starts with "Back:", so the whole block went to ${fields[0]} and the card has no answer. Start the answer with "Back:".`,
				line: lineAtOffset(offsets, match.index),
				snippet: snippetOf(body)
			})
		}
		const foreign = [...allFields].filter((name) => !fields.includes(name))
		const blockStartLine = lineAtOffset(offsets, match.index)
		rawLines.slice(firstNonEmpty + 1).forEach((line, index) => {
			const label = foreign.find((name) => line.startsWith(`${name}:`))
			if (label !== undefined) {
				issues.push({
					file: path,
					kind: 'literal-field-label',
					severity: 'warning',
					message: `"${label}:" is not a field of ${noteType}, so it appears as literal text on the card.`,
					line: blockStartLine + firstNonEmpty + index + 2,
					snippet: snippetOf(line)
				})
			}
		})
	}
	// Two-pointer sweep over sorted non-overlapping blockSpans: O(M + B) instead of O(M * B).
	let spanIdx = 0
	for (const match of text.matchAll(beginLine)) {
		const pos = match.index
		while (spanIdx < blockSpans.length && blockSpans[spanIdx][1] <= pos) {
			spanIdx++
		}
		const inside = spanIdx < blockSpans.length && pos >= blockSpans[spanIdx][0] && pos < blockSpans[spanIdx][1]
		if (!inside) {
			issues.push({
				file: path,
				kind: 'unterminated-block',
				severity: 'error',
				message: 'This block has no end marker, so it is ignored.',
				line: lineAtOffset(offsets, pos),
				snippet: snippetOf(text.slice(pos, pos + SNIPPET_LENGTH))
			})
		}
	}
	return { issues, blocks: blockSpans.length }
}

/** The real parser, so validation can never disagree with what a scan does. */
function parseWithRealScanner(input: ValidationInput, existingIds: ReadonlySet<number> | undefined): AllFile {
	// Without Anki every ID in the text counts as known: an ID can then only be
	// flagged for being duplicated, not for being missing from a collection
	// nobody could ask.
	const known = existingIds ?? idsIn(input.text)
	const file = new AllFile(input.text, input.path, '', { ...input.data, EXISTING_IDS: new Set(known) }, {})
	file.scanFile()
	return file
}

const PARSER_KINDS: ReadonlySet<string> = new Set([
	'cloze-without-deletions',
	'occlusion-image-missing',
	'unknown-note-type',
	'stale-note-id',
	'duplicate-note-id',
	'invalid-custom-regexp'
])

/** First offset of `ID: noteId` outside closed fenced code blocks and DELETE lines. */
function findLiveNoteIdOffset(text: string, noteId: number, emptyRegexp: RegExp): number {
	const ignore: Array<[number, number]> = [...fencedCodeSpans(text, true)]
	for (const match of text.matchAll(emptyRegexp)) {
		ignore.push([match.index, match.index + match[0].length])
	}
	const pattern = new RegExp(`(?:<!--)?ID: ${noteId}\\b`, 'g')
	for (const match of text.matchAll(pattern)) {
		const pos = match.index ?? 0
		if (!ignore.some(([start, end]) => pos >= start && pos < end)) {
			return pos
		}
	}
	return Math.max(0, text.search(new RegExp(`ID: ${noteId}\\b`)))
}

/**
 * Check card syntax without changing anything and regardless of whether a file
 * changed since its last scan. Works with Anki closed, except for telling IDs
 * Anki no longer knows.
 */
export function validateFiles(inputs: ValidationInput[], options: ValidationOptions): ValidationReport {
	const issues: ValidationIssue[] = []
	const filesById = new Map<number, Array<{ path: string; text: string; emptyRegexp: RegExp }>>()
	let blocks = 0
	for (const input of inputs) {
		const structure = structuralIssues(input, options.beginNote)
		blocks += structure.blocks
		issues.push(...structure.issues)
		const file = parseWithRealScanner(input, options.existingIds)
		for (const issue of file.parseIssues) {
			if (PARSER_KINDS.has(issue.kind)) {
				issues.push({
					file: issue.file,
					kind: issue.kind as ValidationKind,
					severity: 'error',
					message: issue.error,
					line: issue.line,
					snippet: issue.snippet,
					...(issue.noteId === undefined ? {} : { noteId: issue.noteId })
				})
			}
		}
		for (const id of new Set(file.getNoteIdsInFile())) {
			const list = filesById.get(id)
			if (list) {
				list.push({ path: input.path, text: input.text, emptyRegexp: input.data.EMPTY_REGEXP })
			} else {
				filesById.set(id, [{ path: input.path, text: input.text, emptyRegexp: input.data.EMPTY_REGEXP }])
			}
		}
	}
	for (const [noteId, files] of filesById) {
		if (files.length < 2) {
			continue
		}
		const paths = files.map((file) => file.path)
		for (const { path, text, emptyRegexp } of files) {
			const position = findLiveNoteIdOffset(text, noteId, emptyRegexp)
			issues.push({
				file: path,
				kind: 'duplicate-note-id',
				severity: 'error',
				message: `Note ID ${noteId} is used in ${paths.length} files (${paths.join(', ')}), so they overwrite the same Anki note.`,
				line: lineAt(text, position),
				noteId
			})
		}
	}
	const byKind: ValidationReport['byKind'] = {}
	for (const issue of issues) {
		byKind[issue.kind] = (byKind[issue.kind] ?? 0) + 1
	}
	const errors = issues.filter((issue) => issue.severity === 'error').length
	return {
		filesChecked: inputs.length,
		blocks,
		errors,
		warnings: issues.length - errors,
		ankiChecked: options.existingIds !== undefined,
		byKind,
		issues
	}
}
