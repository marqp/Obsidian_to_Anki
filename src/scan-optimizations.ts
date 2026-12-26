import { createHash } from 'crypto'
import type { FileData, ParsedSettings } from './interfaces/settings-interface'
import { NOTE_ID_PATTERN } from './constants'

/** How long a scan may hold Obsidian's thread before it lets a frame be drawn. */
export const FRAME_BUDGET_MS = 16

export interface FileHashEntry {
	hash: string
	mtime?: number
	size?: number
	/** Note IDs this file carried at the end of the last scan (orphan tracking). */
	noteIds?: number[]
}

export type FileHashes = Record<string, string | FileHashEntry>

/**
 * Drop hash records for paths that no longer exist in the vault (deleted or
 * renamed files). The map otherwise grows forever and is rewritten whole to
 * data.json on every scan. Returns the number of records removed.
 */
export function pruneFileHashes(hashes: FileHashes, pathExists: (path: string) => boolean): number {
	let removed = 0
	for (const path of Object.keys(hashes)) {
		if (!pathExists(path)) {
			delete hashes[path]
			removed++
		}
	}
	return removed
}

/**
 * MD5 of the text's UTF-8 bytes, in hex: the value stored in `File Hashes`.
 * Records written by the old ts-md5 hash match it, so no file is rescanned.
 */
export function getFileContentHash(content: string): string {
	return createHash('md5').update(content, 'utf8').digest('hex')
}

export function getStoredHash(entry: string | FileHashEntry | undefined): string | undefined {
	if (!entry) return undefined
	return typeof entry === 'string' ? entry : entry.hash
}

/**
 * Note IDs still referenced by Markdown across the vault.
 *
 * A note is orphaned when a scanned file used to carry its ID and no longer
 * does, AND no other file references it (current scan) or referenced it at its
 * last scan (stored). That keeps cut/paste between files and renames safe.
 * Only IDs that Anki currently reports (existingIds) are ever returned, so we
 * never issue deletes for notes that are already gone.
 */
export function findOrphanedNoteIds(
	storedIdsByPath: Record<string, number[]>,
	currentIdsByPath: Record<string, number[]>,
	existingIds: ReadonlySet<number>
): number[] {
	const changedPaths = Object.keys(currentIdsByPath)
	const changedSet = new Set(changedPaths)

	const referenced = new Set<number>()
	for (const path of changedPaths) {
		for (const id of currentIdsByPath[path]) {
			referenced.add(id)
		}
	}
	for (const path of Object.keys(storedIdsByPath)) {
		if (changedSet.has(path)) {
			continue
		}
		for (const id of storedIdsByPath[path]) {
			referenced.add(id)
		}
	}

	const orphans = new Set<number>()
	for (const path of changedPaths) {
		const stored = storedIdsByPath[path]
		if (!stored) {
			// No prior record (new or renamed file): first scan only records.
			continue
		}
		const current = new Set(currentIdsByPath[path])
		for (const id of stored) {
			if (!current.has(id) && !referenced.has(id) && existingIds.has(id)) {
				orphans.add(id)
			}
		}
	}
	return Array.from(orphans)
}

export const ANKI_ID_LINE_REGEXP = new RegExp(`(?:<!--)?${NOTE_ID_PATTERN}`)

/**
 * Extract the Anki note ID from a line of text. Returns null when the line
 * carries no ID (cursor not on a card, comments, headings, etc.).
 */
export function extractNoteIdFromLine(line: string): number | null {
	const match = line.match(ANKI_ID_LINE_REGEXP)
	if (!match) {
		return null
	}
	return parseInt(match[1], 10)
}

/**
 * Find the first Anki note ID in file content. Fallback for the GUI commands
 * when the cursor line has no ID.
 */
export function findFirstNoteId(content: string): number | null {
	for (const line of content.split('\n')) {
		const id = extractNoteIdFromLine(line)
		if (id !== null) {
			return id
		}
	}
	return null
}

/**
 * Fast-path negative check: returns true ONLY if mtime AND size match the cache.
 * If true, the file content cannot have changed, avoiding disk reads entirely.
 */
export function isStatUnchanged(
	stat: { mtime: number; size: number } | undefined,
	cachedEntry: string | FileHashEntry | undefined
): cachedEntry is FileHashEntry {
	if (!stat || !cachedEntry || typeof cachedEntry === 'string') {
		return false
	}
	return cachedEntry.mtime === stat.mtime && cachedEntry.size === stat.size
}

export function isFileUnchanged(path: string, content: string, fileHashes: FileHashes): boolean {
	if (!Object.prototype.hasOwnProperty.call(fileHashes, path)) {
		return false
	}
	const storedHash = getStoredHash(fileHashes[path])
	return storedHash !== undefined && getFileContentHash(content) === storedHash
}

/**
 * Executes an async mapper function with bounded concurrency.
 */
export async function mapConcurrent<T, R>(
	items: T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
	if (items.length === 0) return []
	const limit = Math.max(1, Math.min(concurrency, items.length))
	const results: R[] = new Array(items.length)
	let nextIndex = 0

	const workers = Array.from({ length: limit }, async () => {
		while (nextIndex < items.length) {
			const current = nextIndex++
			results[current] = await fn(items[current], current)
		}
	})

	await Promise.all(workers)
	return results
}

/**
 * Build the small amount of state that differs per file while sharing the
 * read-only dictionaries, regular expressions, and Anki note ID set.
 */
export function createFileData(data: ParsedSettings, deckName: string, tags: string[]): FileData {
	return {
		fields_dict: data.fields_dict,
		custom_regexps: data.custom_regexps,
		...(data.compiled_custom_regexps === undefined
			? {}
			: { compiled_custom_regexps: data.compiled_custom_regexps }),
		file_link_fields: data.file_link_fields,
		context_fields: data.context_fields,
		template: {
			...data.template,
			deckName,
			fields: { ...data.template.fields },
			options: { ...data.template.options },
			tags: [...tags]
		},
		EXISTING_IDS: data.EXISTING_IDS,
		vault_name: data.vault_name,
		FROZEN_REGEXP: data.FROZEN_REGEXP,
		DECK_REGEXP: data.DECK_REGEXP,
		TAG_REGEXP: data.TAG_REGEXP,
		NOTE_REGEXP: data.NOTE_REGEXP,
		INLINE_REGEXP: data.INLINE_REGEXP,
		EMPTY_REGEXP: data.EMPTY_REGEXP,
		curly_cloze: data.curly_cloze,
		highlights_to_cloze: data.highlights_to_cloze,
		comment: data.comment,
		add_context: data.add_context,
		add_obs_tags: data.add_obs_tags
	}
}

export async function yieldToEventLoop(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

/**
 * A yield point for one scan. It lets Obsidian draw and take input once the scan
 * has held the thread for `budgetMs`, which a fixed number of files cannot do:
 * a hundred files the hash skips take a few milliseconds, a hundred to format can
 * take a second. Resolves to whether it yielded. Each scan makes its own.
 */
export function createYielder(
	budgetMs = FRAME_BUDGET_MS,
	now: () => number = () => performance.now()
): () => Promise<boolean> {
	let last = now()
	return async () => {
		if (now() - last < budgetMs) {
			return false
		}
		await yieldToEventLoop()
		last = now()
		return true
	}
}
