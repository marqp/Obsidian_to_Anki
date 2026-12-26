/*Class for managing a list of files, and their Anki requests.*/
import { ParsedSettings, FileData } from './interfaces/settings-interface'
import { AnkiConnectNoteAndID } from './interfaces/note-interface'
import { App, TFile, TFolder, TAbstractFile, CachedMetadata, FileSystemAdapter } from 'obsidian'
import { obsidianNoticePort, type NoticePort } from './notices'
import { AllFile, extractLiveNoteIds } from './file'
import {
	clozeCardsEmptied,
	isContentMismatch,
	noteTypeMismatch,
	occlusionMasksReplaced,
	type AnkiNoteInfo
} from './dry-run'
import { ANKI_STATUS_TAGS } from './requests'
import type { ValidationInput } from './validate'
import * as AnkiConnect from './anki'
import { basename } from 'path'
import multimatch from 'multimatch'
import {
	createFileData,
	findOrphanedNoteIds,
	getStoredHash,
	isFileUnchanged,
	isStatUnchanged,
	mapConcurrent,
	FileHashes,
	FRAME_BUDGET_MS,
	createYielder
} from './scan-optimizations'
import { hashBytes, MEDIA_CHECKS_PER_SCAN, pruneMediaState, type MediaRecords } from './media-records'
import {
	compareFailedIssue,
	compareMedia,
	decideMedia,
	mediaDiffersIssue,
	planChangedMedia,
	staleMedia,
	type MediaCandidate,
	type MediaDecision,
	type MediaPlan
} from './media-sync'

/** Re-exported from src/notices.ts for existing importers. */
export type { NoticePort } from './notices'

interface addNoteResponse {
	result: number
	error: string | null
}

interface notesInfoResponse {
	result: Array<{
		noteId: number
		modelName: string
		tags: string[]
		fields: Record<
			string,
			{
				order: number
				value: string
			}
		>
		cards: number[]
	}>
	error: string | null
}

interface Requests1Result {
	// AnkiConnect answers a failed action with result null, so the whole batch
	// and each file's entry can be null.
	0: {
		error: string | null
		result: Array<{
			result: addNoteResponse[] | null
			error: string | null
		}> | null
	}
	1: {
		error: string | null
		result: notesInfoResponse[]
	}
	2: {
		error: string | null
		result: string[]
	}
	3: unknown
	4: unknown
	5: {
		error: string | null
		result: Array<{
			error: string | null
		}>
	}
}

/**
 * The requests_1 batch with names instead of positional indexes, so
 * reordering the batch in requests_1() can no longer silently desync
 * parse_requests_1(). Built once from the raw wire shape (the single cast
 * stays the documented trust boundary). Entries 3/4 (updates, deletes) stay
 * `unknown` and are read defensively by actionErrors().
 */
interface Requests1Batch {
	addedIds: Requests1Result[0]
	notesInfo: Requests1Result[1]
	tagList: Requests1Result[2]
	updates: Requests1Result[3]
	deletes: Requests1Result[4]
	media: Requests1Result[5]
}

/** A single note/batch failure collected during parse_requests_1. */
export interface ScanIssue {
	/** File whose note failed ('' for batch-level failures). */
	file: string
	/** Machine-stable category; the console summary groups by it. */
	kind:
		| 'add-notes'
		| 'add-notes-file'
		| 'add-note'
		| 'notes-info'
		| 'note-info-file'
		| 'tag-list'
		| 'media'
		| 'media-missing'
		| 'media-differs'
		| 'media-collision'
		| 'file-changed'
		| 'update-note'
		| 'delete-note'
		| 'change-deck'
		| 'update-tags'
		| 'convert-note'
		| 'note-type-mismatch'
		| 'cloze-card-emptied'
		| 'occlusion-masks-replaced'
		| 'ankiweb-sync'
		| 'cloze-without-deletions'
		| 'occlusion-image-missing'
		| 'unknown-note-type'
		| 'stale-note-id'
		| 'duplicate-note-id'
		| 'invalid-custom-regexp'
	/** The AnkiConnect error message (never the full payload). */
	error: string
	/** 1-based line of the note, when the problem belongs to one block. */
	line?: number
	/** Start of the note's text, to identify it without opening the file. */
	snippet?: string
	/** The Anki note involved, when it has one. */
	noteId?: number
}

/**
 * Everything the scan needs from the Obsidian side, behind one interface so
 * the pipeline can run against fakes in unit tests (no App/Electron). The
 * production adapter wraps App; see vaultPortFromApp.
 */
export interface VaultPort {
	read(file: TFile): Promise<string>
	/** Optional cached read (Obsidian Vault.cachedRead); falls back to read() when absent. */
	cachedRead?(file: TFile): Promise<string>
	readBinary(file: TFile): Promise<ArrayBuffer>
	/** Every Markdown file in the vault, including those outside the scan. */
	markdownFiles(): TFile[]
	/** Atomic read-modify-write; `fn` receives the file's current content. */
	process(file: TFile, fn: (data: string) => string): Promise<string>
	getCache(path: string): CachedMetadata
	getFirstLinkpathDest(linkpath: string, sourcePath: string): TFile | null
	/** Absolute filesystem path for a vault file (desktop adapter only). */
	getFullPath(path: string): string
	/** Optional existence check for pruning deleted File Records before orphan detection. */
	pathExists?(path: string): boolean
}

/** Notice surface used by the scan; injectable so tests never touch the UI. */
// (Moved to src/notices.ts; re-exported above for existing importers.)

function vaultPortFromApp(app: App): VaultPort {
	return {
		read: (file) => app.vault.read(file),
		...(typeof app?.vault?.cachedRead === 'function'
			? { cachedRead: (file: TFile) => app.vault.cachedRead(file) }
			: {}),
		readBinary: (file) => app.vault.readBinary(file),
		markdownFiles: () => app.vault.getMarkdownFiles(),
		process: (file, fn) => app.vault.process(file, fn),
		getCache: (path) => app.metadataCache.getCache(path) ?? {},
		getFirstLinkpathDest: (linkpath, sourcePath) => app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath),
		getFullPath: (path) => (app.vault.adapter as FileSystemAdapter).getFullPath(path),
		...(typeof app?.vault?.getAbstractFileByPath === 'function'
			? { pathExists: (path: string) => app.vault.getAbstractFileByPath(path) !== null }
			: {})
	}
}

/** Anki and the disk can each change a name's case and Unicode form. */
function mediaKey(link: string): string {
	return basename(link).normalize('NFC').toLowerCase()
}

/** Message text for a ScanIssue (mirrors the transport's error rendering). */
function issueMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/**
 * Failures a later scan can repair by trying again, so the file must stay
 * "changed". The rest (a note Anki can never accept as written, a missing
 * media file, a failed cloud sync) would only repeat until the user acts.
 */
const RETRYABLE_ISSUES: ReadonlySet<ScanIssue['kind']> = new Set<ScanIssue['kind']>([
	'add-notes',
	'add-notes-file',
	'add-note',
	'notes-info',
	'note-info-file',
	'media',
	'file-changed',
	'update-note',
	'delete-note',
	'change-deck',
	'update-tags',
	'convert-note',
	// The fix is outside the file: adding the image changes nothing a hash would see.
	'occlusion-image-missing'
])

/**
 * Anki keeps adding notes after a request times out, and a note whose ID never
 * reaches the Markdown is added again by the next scan. So a scan that adds more
 * than this sends its new notes in requests of about this size, and writes each
 * request's IDs to the files before it sends the next one.
 */
const ADD_CHUNK_NOTES = 150
const UPDATE_CHUNK_NOTES = 150
const DELETE_CHUNK_NOTES = 150
const MEDIA_CHUNK_FILES = 50
const READ_BATCH_SIZE = 32
const MEDIA_COMPARE_CONCURRENCY = 5

/** One createDeck per deck the new notes of `files` go to. */
function createDecksFor(files: AllFile[]): AnkiConnect.AnkiConnectRequest {
	const decks = new Set<string>()
	for (const file of files) {
		for (const note of file.all_notes_to_add) {
			if (note.deckName) {
				decks.add(note.deckName)
			}
		}
	}
	return AnkiConnect.multi([...decks].map((deck) => AnkiConnect.createDeck(deck)))
}

/** Indexes of the files with notes to add, grouped to about `budget` notes each. A file is never split. */
function addChunks(files: AllFile[], budget: number): Array<{ indexes: number[]; notes: number }> {
	const chunks: Array<{ indexes: number[]; notes: number }> = []
	files.forEach((file, index) => {
		const count = file.all_notes_to_add.length
		if (count === 0) {
			return
		}
		const last = chunks[chunks.length - 1]
		if (last && last.notes + count <= budget) {
			last.indexes.push(index)
			last.notes += count
		} else {
			chunks.push({ indexes: [index], notes: count })
		}
	})
	return chunks
}

/** Every error inside one `multi` result, however deeply its batches nest. */
function actionErrors(entry: unknown): string[] {
	if (typeof entry !== 'object' || entry === null) {
		return []
	}
	const { error, result } = entry as { error?: unknown; result?: unknown }
	const errors = error == null ? [] : [issueMessage(error)]
	if (Array.isArray(result)) {
		errors.push(...result.flatMap(actionErrors))
	}
	return errors
}

/** The per-action results of a `multi` result ([] when it failed as a whole). */
function actionResults(entry: unknown): unknown[] {
	const result = typeof entry === 'object' && entry !== null ? (entry as { result?: unknown }).result : undefined
	return Array.isArray(result) ? result : []
}

/** Who a follow-up action in requests_2 was for. */
interface ActionTarget {
	file: string
	noteId?: number
}

/** True when a changeDeck payload (or a multi wrapping them) actually moves cards. */
function deckHasCards(deck: AnkiConnect.AnkiConnectRequest): boolean {
	const cards = deck.params['cards']
	if (Array.isArray(cards)) {
		return cards.length > 0
	}
	const actions = deck.params['actions']
	return (
		Array.isArray(actions) &&
		actions.some((action) => {
			const nested = (action as AnkiConnect.AnkiConnectRequest).params?.['cards']
			return Array.isArray(nested) && nested.length > 0
		})
	)
}

export interface ScanProgress {
	/** Files fully processed (read + hash-verified + scanned). */
	done: number
	/** Total candidate files (after stat fast-path; 0 when unknown). */
	total: number
	/** Current phase: discovery (stat filter/reads) or scan (parse). */
	phase: 'discover' | 'scan'
}

export interface ScanControl {
	/** Called after each yield point; cooperative only, never blocks. */
	onProgress?: (progress: ScanProgress) => void
	/** Polled at each yield point; when true the scan stops at the next boundary. */
	isCancelled?: () => boolean
	/**
	 * Reads every file, even those the stored hashes call unchanged. For a dry-run
	 * that compares the whole vault with Anki: a real scan must not use it, since it
	 * would rewrite and resend files that did not change.
	 */
	everyFile?: boolean
	/** Dry-run only: add the text Anki holds and the text the scan would write to each update. */
	includeDiff?: boolean
}

/** Thrown at yield boundaries when ScanControl.isCancelled() returns true. */
export class ScanCancelledError extends Error {
	constructor() {
		super('Scan cancelled by user.')
		this.name = 'ScanCancelledError'
	}
}

export class FileManager {
	app: App
	data: ParsedSettings
	files: TFile[]
	ownFiles: Array<AllFile>
	file_hashes: FileHashes
	requests_1_result: unknown[] | null = null
	added_media_set: Set<string>
	orphanNoteIds: number[] = []
	private useUpdateNote = false
	private useUpdateNoteModel = false
	private modelChangeActions: AnkiConnect.AnkiConnectRequest[] = []
	private modelChangeTargets: ActionTarget[] = []
	/** Notes whose model differs from Anki (skipped from updateNote/updateNoteTags — ADR 0001). */
	private skippedUpdateIds = new Set<number>()
	/** Card current decks from preflight cardsInfo (for deck-only updatedNoteCount parity). */
	private preflightDeckByCard = new Map<number, string>()
	/** Notes that differed from Anki when this scan read them. */
	private changedNoteIds = new Set<number>()
	private failedUpdateIds = new Set<number>()
	/** Files edited while their IDs were being written: nothing more is written to them. */
	private unsavedFiles = new Set<AllFile>()
	/** Stat captured when each file was read, so concurrent edits during network I/O are never masked. */
	private readStats = new Map<string, { mtime: number; size: number }>()
	/** Updated { hash, mtime, size, noteIds } for stat-missed files whose MD5 matched (avoids repeat reads). */
	private refreshedStats: FileHashes = {}
	/** Deferred chunked batches when updates/deletes/media exceed single-multi thresholds. */
	private deferredUpdates: Array<{ file: AllFile; noteId?: number; request: AnkiConnect.AnkiConnectRequest }> = []
	private deferredDeletes: Array<{ file?: AllFile; noteIds: number[] }> = []
	private deferredMediaRequests: AnkiConnect.AnkiConnectRequest[] = []
	private deferredUndeletedFiles = new Set<string>()
	/** Why Anki stopped answering during the deferred chunks: the rest is not sent, only reported. */
	private deferredFailure: string | undefined
	/** Notes this scan tried to add but failed (per-note, per-file, or batch-level). */
	failedAddCount = 0
	/** Notes this scan meant to delete but Anki refused. */
	failedDeleteCount = 0
	/** Notes whose type this scan really converted. */
	convertedCount = 0
	/** Failures collected by the last parse_requests_1 run (reset per scan). */
	scanIssues: ScanIssue[] = []
	/**
	 * (file, link) pairs in upload order, aligned positionally with the
	 * media sub-batch results so per-item failures attribute correctly.
	 * Captures pre-upload hash & stat to avoid TOCTOU after the batch completes.
	 */
	private mediaUploads: Array<{
		file: string
		link: string
		dataFile: TFile
		preHash?: string
		mtime?: number
		size?: number
	}> = []
	/** Media records to commit; the orchestrator seeds them from data.json. */
	mediaRecords: MediaRecords = {}
	/** Whether mediaRecords differs from what was seeded. */
	mediaRecordsChanged = false
	/** Names of the changed files refreshChangedMedia sent to Anki. */
	resentMedia: string[] = []
	/** Problems from refreshChangedMedia, which runs before requests_1 resets scanIssues. */
	private mediaIssues: ScanIssue[] = []
	private readonly vault: VaultPort
	private readonly notifier: NoticePort
	/** The clock scans pace their pauses by; injectable so tests need not race real time. */
	private readonly now: () => number

	constructor(
		app: App,
		data: ParsedSettings,
		files: TFile[],
		file_hashes: FileHashes,
		added_media: string[],
		ports: { vault?: VaultPort; notices?: NoticePort; now?: () => number } = {}
	) {
		this.app = app
		this.vault = ports.vault ?? vaultPortFromApp(app)
		this.notifier = ports.notices ?? obsidianNoticePort
		this.now = ports.now ?? (() => performance.now())
		this.data = data

		this.files = this.findFilesThatAreNotIgnored(files, data)

		this.ownFiles = []
		this.file_hashes = file_hashes
		this.added_media_set = new Set(added_media)
	}
	getUrl(file: TFile): string {
		return (
			'obsidian://open?vault=' +
			encodeURIComponent(this.data.vault_name) +
			String.raw`&file=` +
			encodeURIComponent(file.path)
		)
	}

	/** Every file a scan would look at, whether or not it changed. */
	async validationInputs(): Promise<ValidationInput[]> {
		return await mapConcurrent(this.files, 8, async (file) => ({
			path: file.path,
			text: this.vault.cachedRead ? await this.vault.cachedRead(file) : await this.vault.read(file),
			data: this.dataToFileData(file)
		}))
	}

	findFilesThatAreNotIgnored(files: TFile[], data: ParsedSettings): TFile[] {
		if (data.ignored_file_globs.length === 0) {
			return files
		}
		const ignoredPaths = new Set<string>(
			multimatch(
				files.map((file) => file.path),
				data.ignored_file_globs
			)
		)

		return files.filter((file) => !ignoredPaths.has(file.path))
	}

	getFolderPathList(file: TFile): TFolder[] {
		const result: TFolder[] = []
		let abstractFile: TAbstractFile | null = file
		while (abstractFile && abstractFile.parent) {
			result.push(abstractFile.parent)
			abstractFile = abstractFile.parent
		}
		result.pop() // Removes top-level vault
		return result
	}

	getDefaultDeck(file: TFile, folder_path_list: TFolder[]): string {
		const folder_decks = this.data.folder_decks
		for (const folder of folder_path_list) {
			// Loops over them from innermost folder
			if (folder_decks[folder.path]) {
				return folder_decks[folder.path]
			}
		}
		// If no decks specified
		return this.data.template.deckName
	}

	getDefaultTags(file: TFile, folder_path_list: TFolder[]): string[] {
		const folder_tags = this.data.folder_tags
		const tags_list: string[] = []
		for (const folder of folder_path_list) {
			// Loops over them from innermost folder
			if (folder_tags[folder.path]) {
				tags_list.push(...folder_tags[folder.path].split(' '))
			}
		}
		tags_list.push(...this.data.template.tags)
		return tags_list
	}

	dataToFileData(file: TFile): FileData {
		const folder_path_list: TFolder[] = this.getFolderPathList(file)
		return {
			...createFileData(
				this.data,
				this.getDefaultDeck(file, folder_path_list),
				this.getDefaultTags(file, folder_path_list)
			),
			mediaExists: this.mediaExistsFrom(file.path)
		}
	}

	/** Resolves links as the media step of a scan does, from this file's location. */
	mediaExistsFrom(path: string): (link: string) => boolean {
		return (link) => this.vault.getFirstLinkpathDest(link, path) !== null
	}

	hasRefreshedStats(): boolean {
		return Object.keys(this.refreshedStats).length > 0
	}

	async initialiseFiles(control: ScanControl = {}) {
		const files_changed: Array<AllFile> = []
		const obfiles_changed: TFile[] = []

		// Pass 1: Fast-path negative filter using in-memory stat (mtime + size).
		// Files whose mtime and size match cache cannot have changed — skip reading them from disk!
		const candidateFiles: TFile[] = []
		for (const obFile of this.files) {
			const cached = this.file_hashes[obFile.path]
			if (!control.everyFile && obFile.stat && isStatUnchanged(obFile.stat, cached)) {
				continue
			}
			candidateFiles.push(obFile)
		}
		control.onProgress?.({ done: 0, total: candidateFiles.length, phase: 'discover' })

		// Pass 2 & 3 (streamed in bounded batches so unchanged file contents are eligible for GC immediately).
		this.readStats = new Map()
		this.refreshedStats = {}
		const yieldIfDue = this.yielder()
		let processed = 0
		for (let start = 0; start < candidateFiles.length; start += READ_BATCH_SIZE) {
			const batch = candidateFiles.slice(start, start + READ_BATCH_SIZE)
			const readResults = await mapConcurrent(batch, 8, async (obFile) => {
				const stat = obFile.stat ? { mtime: obFile.stat.mtime, size: obFile.stat.size } : undefined
				const content = await this.vault.read(obFile)
				return { obFile, stat, content }
			})
			this.throwIfCancelled(control)

			for (const { obFile, stat, content } of readResults) {
				processed += 1
				if (control.everyFile || !isFileUnchanged(obFile.path, content, this.file_hashes)) {
					if (stat) {
						this.readStats.set(obFile.path, stat)
					}
					if (content.includes('ID: ')) {
						await this.ensureExistingIds()
					}
					const cache: CachedMetadata = this.vault.getCache(obFile.path)
					const file = new AllFile(
						content,
						obFile.path,
						this.data.add_file_link ? this.getUrl(obFile) : '',
						this.dataToFileData(obFile),
						cache
					)

					console.info('Scanning ', file.path, "as it's changed or new.")
					file.scanFile()
					files_changed.push(file)
					obfiles_changed.push(obFile)
				} else if (stat) {
					// Stat changed (e.g. git checkout / sync touched mtime) but MD5 matched:
					// refresh { mtime, size } so subsequent scans hit the O(1) stat fast-path.
					const existing = this.file_hashes[obFile.path]
					const storedHash = getStoredHash(existing)
					if (storedHash !== undefined) {
						this.refreshedStats[obFile.path] = {
							hash: storedHash,
							mtime: stat.mtime,
							size: stat.size,
							...(typeof existing === 'object' && Array.isArray(existing.noteIds)
								? { noteIds: existing.noteIds }
								: {})
						}
					}
				}

				// Progress and cancellation go with each pause, and with the last file.
				if ((await yieldIfDue()) || processed === candidateFiles.length) {
					control.onProgress?.({ done: processed, total: candidateFiles.length, phase: 'scan' })
					this.throwIfCancelled(control)
				}
			}
		}

		this.ownFiles = files_changed
		this.files = obfiles_changed
		if (
			this.data.delete_removed_notes &&
			files_changed.some((file) => {
				const entry = this.file_hashes[file.path]
				return typeof entry === 'object' && Array.isArray(entry.noteIds) && entry.noteIds.length > 0
			})
		) {
			await this.ensureExistingIds()
		}
		this.orphanNoteIds = await this.withoutIdsElsewhere(
			this.computeOrphanNoteIds(files_changed),
			files_changed,
			control
		)
		this.throwIfCancelled(control)
		if (this.orphanNoteIds.length > 0) {
			console.info(`Notes removed from Markdown will be deleted from Anki: ${this.orphanNoteIds.join(', ')}`)
		}
	}

	/**
	 * A block cut from a scanned file and pasted into one this scan did not read
	 * is not an orphan, yet the stored records cannot show it: they learn the new
	 * place only when that file is scanned. Deleting would lose the card's review
	 * history, so anything about to be deleted is first looked for in the rest of
	 * the vault. Scans that delete nothing read no extra file.
	 *
	 * A file whose mtime and size still match its record has not changed since
	 * that record was written, so its stored IDs, which computeOrphanNoteIds
	 * already counted, are its IDs: only the other files are read.
	 */
	private async withoutIdsElsewhere(
		orphanIds: number[],
		scanned: AllFile[],
		control: ScanControl = {}
	): Promise<number[]> {
		if (orphanIds.length === 0) {
			return orphanIds
		}
		const scannedPaths = new Set(scanned.map((file) => file.path))
		const toRead = this.vault.markdownFiles().filter((obFile) => {
			const entry = this.file_hashes[obFile.path]
			const recordHolds = isStatUnchanged(obFile.stat, entry) && Array.isArray(entry.noteIds)
			return !scannedPaths.has(obFile.path) && !recordHolds
		})
		const found = new Set<number>()
		const yieldIfDue = this.yielder()
		for (let start = 0; start < toRead.length; start += READ_BATCH_SIZE) {
			const batch = toRead.slice(start, start + READ_BATCH_SIZE)
			await mapConcurrent(batch, 8, async (obFile) => {
				const content = this.vault.cachedRead
					? await this.vault.cachedRead(obFile)
					: await this.vault.read(obFile)
				for (const id of extractLiveNoteIds(content, this.data.EMPTY_REGEXP, [
					this.data.NOTE_REGEXP,
					this.data.INLINE_REGEXP
				])) {
					found.add(id)
				}
			})
			await yieldIfDue()
			this.throwIfCancelled(control)
		}
		return orphanIds.filter((id) => !found.has(id))
	}

	private yielder(): () => Promise<boolean> {
		return createYielder(FRAME_BUDGET_MS, this.now)
	}

	/** Load the Anki note-ID set once, the first time a changed file needs it. */
	private async ensureExistingIds(): Promise<void> {
		const load = this.data.loadExistingIds
		if (!load) {
			return
		}
		const ids = await load()
		this.data = { ...this.data, EXISTING_IDS: new Set(ids), loadExistingIds: undefined }
	}

	private throwIfCancelled(control: ScanControl): void {
		if (control.isCancelled?.()) {
			throw new ScanCancelledError()
		}
	}

	/**
	 * File that last carried each orphan ID, from the stored hash records.
	 * Lets read-only previews (dry-run) group deletes per file; the mutating
	 * path keeps using the bare orphanNoteIds list.
	 */
	orphanFileById(): Map<number, string> {
		const fileById = new Map<number, string>()
		const orphanSet = new Set(this.orphanNoteIds)
		if (orphanSet.size === 0) {
			return fileById
		}
		for (const [path, entry] of Object.entries(this.file_hashes)) {
			if (typeof entry === 'string' || !Array.isArray(entry.noteIds)) {
				continue
			}
			for (const id of entry.noteIds) {
				if (orphanSet.has(id) && !fileById.has(id)) {
					fileById.set(id, path)
				}
			}
		}
		return fileById
	}

	/**
	 * Note IDs whose blocks disappeared from the scanned files since the last
	 * scan. Safe by construction: files with no stored record (first scan,
	 * rename, new file) never produce orphans, IDs still referenced by another
	 * tracked file are kept, and only IDs Anki still reports are returned. The
	 * caller then checks the files this scan did not read.
	 */
	computeOrphanNoteIds(currentFiles: AllFile[]): number[] {
		if (!this.data.delete_removed_notes) {
			return []
		}
		const scannedPaths = new Set(currentFiles.map((file) => file.path))
		const storedIdsByPath: Record<string, number[]> = {}
		for (const [path, entry] of Object.entries(this.file_hashes)) {
			if (typeof entry === 'string' || !Array.isArray(entry.noteIds)) {
				continue
			}
			// Layer 3 (ADR 0003): ignore File Records for files already deleted from the vault
			// so a dead record cannot indefinitely pin a removed note alive in Anki.
			if (!scannedPaths.has(path) && this.vault.pathExists && !this.vault.pathExists(path)) {
				continue
			}
			storedIdsByPath[path] = entry.noteIds
		}
		const currentIdsByPath: Record<string, number[]> = {}
		const explicitDeletes = new Set<number>()
		for (const file of currentFiles) {
			// Layer 1 (ADR 0003): any ID actively parsed for edit can never be orphaned in the same scan.
			const ids = new Set<number>(file.getNoteIdsInFile())
			for (const edit of file.notes_to_edit) {
				if (edit.identifier != null) {
					ids.add(edit.identifier)
				}
			}
			currentIdsByPath[file.path] = Array.from(ids)
			for (const id of file.notes_to_delete) {
				explicitDeletes.add(id)
			}
		}
		return findOrphanedNoteIds(storedIdsByPath, currentIdsByPath, this.data.EXISTING_IDS).filter(
			(id) => !explicitDeletes.has(id)
		)
	}

	/**
	 * Preflight read before mutating existing notes (ADR 0001):
	 * 1. Detects model mismatches before sending updateNote so mismatched notes stay
	 *    untouched when Allow Note Type Changes is off.
	 * 2. Preserves Anki status tags (leech, marked) from the fetched note info (falling
	 *    back to findNotes when a transport mock does not answer notesInfo).
	 * 3. Reads current card decks so deck-only moves count in updatedNoteCount() just
	 *    like dry-run's wouldUpdate.
	 */
	private async preflightEdits(): Promise<void> {
		this.skippedUpdateIds = new Set()
		this.preflightDeckByCard = new Map()
		const edits = this.ownFiles.flatMap((file) => file.notes_to_edit)
		const editIds = [...new Set(edits.map((parsed) => parsed.identifier).filter((id): id is number => id != null))]
		if (editIds.length === 0) {
			return
		}
		const infoById = new Map<number, AnkiNoteInfo>()
		let notesInfoAvailable = false
		// Nothing has been sent yet, so a failed read ends the scan here: updating
		// without it could drop status tags or overwrite a note of another type.
		const PREFLIGHT_NOTES_BATCH = 256
		for (let i = 0; i < editIds.length; i += PREFLIGHT_NOTES_BATCH) {
			const batch = await AnkiConnect.invoke<unknown>('notesInfo', {
				notes: editIds.slice(i, i + PREFLIGHT_NOTES_BATCH)
			})
			if (!Array.isArray(batch)) {
				if (notesInfoAvailable) {
					throw new AnkiConnect.AnkiConnectError('notesInfo', 'malformed response from AnkiConnect')
				}
				break
			}
			const valid = batch.filter(
				(entry): entry is AnkiNoteInfo =>
					typeof entry === 'object' &&
					entry !== null &&
					typeof (entry as AnkiNoteInfo).noteId === 'number' &&
					typeof (entry as AnkiNoteInfo).modelName === 'string'
			)
			if (valid.length > 0 || batch.length === 0) {
				notesInfoAvailable = true
			}
			for (const info of valid) {
				infoById.set(info.noteId, info)
			}
		}

		if (notesInfoAvailable) {
			for (const parsed of edits) {
				if (parsed.identifier == null) {
					continue
				}
				const info = infoById.get(parsed.identifier)
				if (!info) {
					continue
				}
				if (parsed.note.modelName && info.modelName && parsed.note.modelName !== info.modelName) {
					this.skippedUpdateIds.add(parsed.identifier)
				}
				for (const tag of info.tags ?? []) {
					if (
						ANKI_STATUS_TAGS.includes(tag.toLowerCase()) &&
						!parsed.note.tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())
					) {
						parsed.note.tags = [...parsed.note.tags, tag]
					}
				}
			}
			const cardIds = [
				...new Set([...infoById.values()].flatMap((info) => (Array.isArray(info.cards) ? info.cards : [])))
			]
			if (cardIds.length > 0) {
				try {
					const PREFLIGHT_CARDS_BATCH = 512
					for (let i = 0; i < cardIds.length; i += PREFLIGHT_CARDS_BATCH) {
						const batch = await AnkiConnect.invoke<unknown>('cardsInfo', {
							cards: cardIds.slice(i, i + PREFLIGHT_CARDS_BATCH)
						})
						if (!Array.isArray(batch)) {
							break
						}
						for (const card of batch as Array<{ cardId?: unknown; deckName?: unknown }>) {
							if (typeof card?.cardId === 'number' && typeof card?.deckName === 'string') {
								this.preflightDeckByCard.set(card.cardId, card.deckName)
							}
						}
					}
				} catch (error) {
					console.warn('[Obsidian_to_Anki] preflight cardsInfo failed:', error)
				}
			}
			return
		}
		// Fallback when preflight notesInfo is unavailable (e.g. legacy transport mocks):
		await this.keepAnkiStatusTags()
	}

	/**
	 * Fallback status-tag preservation via findNotes when preflight notesInfo
	 * was not answered.
	 */
	private async keepAnkiStatusTags(): Promise<void> {
		const edits = this.ownFiles.flatMap((file) => file.notes_to_edit)
		if (edits.length === 0) {
			return
		}
		const taggedSets = await Promise.all(
			ANKI_STATUS_TAGS.map(async (tag) => ({
				tag,
				tagged: new Set(await AnkiConnect.invoke<number[]>('findNotes', { query: `tag:${tag}` }))
			}))
		)
		for (const { tag, tagged } of taggedSets) {
			for (const parsed of edits) {
				if (parsed.identifier != null && tagged.has(parsed.identifier) && !parsed.note.tags.includes(tag)) {
					parsed.note.tags = [...parsed.note.tags, tag]
				}
			}
		}
	}

	async requests_1() {
		const requests: AnkiConnect.AnkiConnectRequest[] = []
		this.scanIssues = [...this.ownFiles.flatMap((file) => file.parseIssues), ...this.mediaIssues]
		this.mediaUploads = []
		this.changedNoteIds = new Set()
		this.failedUpdateIds = new Set()
		this.unsavedFiles = new Set()
		this.failedAddCount = 0
		this.failedDeleteCount = 0
		this.convertedCount = 0
		this.deferredUpdates = []
		this.deferredDeletes = []
		this.deferredMediaRequests = []
		this.deferredUndeletedFiles = new Set()
		// One reflection call per scan decides which late actions this daemon
		// supports. Failures degrade to the legacy paths (see detectSupportedActions).
		const supported = await AnkiConnect.detectSupportedActions(['updateNote', 'updateNoteModel'])
		this.useUpdateNote = supported.has('updateNote')
		this.useUpdateNoteModel = supported.has('updateNoteModel')
		if (this.useUpdateNote) {
			console.info('AnkiConnect supports updateNote: field and tag updates will be consolidated.')
		}
		await this.preflightEdits()
		console.info('Requesting addition of new deck into Anki...')
		requests.push(createDecksFor(this.ownFiles))
		let temp: AnkiConnect.AnkiConnectRequest[] = []
		const addsSent = await this.sendAddsInChunks()
		console.info('Requesting addition of notes into Anki...')
		for (const file of this.ownFiles) {
			// Notes sent in chunks already have IDs: an empty batch keeps one entry per file.
			temp.push(addsSent ? AnkiConnect.multi([]) : file.getAddNotes())
		}
		requests.push(AnkiConnect.multi(temp))
		temp = []
		console.info('Requesting card IDs of notes to be edited...')
		for (const file of this.ownFiles) {
			temp.push(file.getNoteInfo())
		}
		requests.push(AnkiConnect.multi(temp))
		temp = []
		console.info('Requesting tag list...')
		requests.push(AnkiConnect.getTags())
		console.info('Requesting update of fields of existing notes')
		const totalUpdates = this.ownFiles.reduce(
			(sum, file) =>
				sum +
				file.notes_to_edit.filter(
					(parsed) => parsed.identifier != null && !this.skippedUpdateIds.has(parsed.identifier)
				).length,
			0
		)
		if (totalUpdates > UPDATE_CHUNK_NOTES) {
			for (const file of this.ownFiles) {
				const batch = file.getNoteUpdates(this.useUpdateNote, this.skippedUpdateIds)
				const actions = (batch.params['actions'] as AnkiConnect.AnkiConnectRequest[]) ?? []
				const edits = file.notes_to_edit.filter(
					(parsed) => parsed.identifier != null && !this.skippedUpdateIds.has(parsed.identifier)
				)
				actions.forEach((request, index) => {
					this.deferredUpdates.push({ file, noteId: edits[index]?.identifier ?? undefined, request })
				})
			}
			requests.push(AnkiConnect.multi([]))
		} else {
			for (const file of this.ownFiles) {
				temp.push(file.getNoteUpdates(this.useUpdateNote, this.skippedUpdateIds))
			}
			requests.push(AnkiConnect.multi(temp))
			temp = []
		}
		console.info('Requesting deletion of notes..')
		const totalDeletes =
			this.ownFiles.reduce((sum, file) => sum + file.notes_to_delete.length, 0) + this.orphanNoteIds.length
		if (totalDeletes > DELETE_CHUNK_NOTES) {
			for (const file of this.ownFiles) {
				if (file.notes_to_delete.length > 0) {
					this.deferredDeletes.push({ file, noteIds: file.notes_to_delete })
				}
			}
			if (this.orphanNoteIds.length > 0) {
				this.deferredDeletes.push({ noteIds: this.orphanNoteIds })
			}
			requests.push(AnkiConnect.multi([]))
		} else {
			for (const file of this.ownFiles) {
				temp.push(file.getDeleteNotes())
			}
			if (this.orphanNoteIds.length > 0) {
				temp.push(AnkiConnect.deleteNotes(this.orphanNoteIds))
			}
			requests.push(AnkiConnect.multi(temp))
			temp = []
		}
		console.info('Requesting addition of media...')
		const inAnki = await this.mediaInAnki()
		// Track vault paths claiming each Anki basename (ADR 0002: refuse silent collisions).
		const claimedByKey = new Map<string, string>()
		const movedLinks = new Set<string>()
		for (const [recordedLink, record] of Object.entries(this.mediaRecords)) {
			// A file moved or deleted since it was sent no longer claims the name.
			if (this.vault.pathExists && !this.vault.pathExists(record.path)) {
				movedLinks.add(recordedLink)
				continue
			}
			claimedByKey.set(mediaKey(recordedLink), record.path)
		}
		for (const file of this.ownFiles) {
			for (const mediaLink of file.formatter.detectedMedia) {
				const key = mediaKey(mediaLink)
				const dataFile = this.vault.getFirstLinkpathDest(mediaLink, file.path)
				if (dataFile && inAnki !== null && movedLinks.delete(mediaLink)) {
					// Only the bytes can tie the file at its new path to Anki's copy: compare them below.
					delete this.mediaRecords[mediaLink]
					this.mediaRecordsChanged = true
					this.added_media_set.delete(mediaLink)
				}
				const cachedInAnki = this.added_media_set.has(mediaLink) && (inAnki === null || inAnki.has(key))
				if (cachedInAnki) {
					const recordedPath = movedLinks.has(mediaLink)
						? undefined
						: (this.mediaRecords[mediaLink]?.path ?? claimedByKey.get(key))
					if (dataFile && recordedPath && recordedPath !== dataFile.path) {
						this.scanIssues.push({
							file: file.path,
							kind: 'media-collision',
							error: `${basename(mediaLink)} (${dataFile.path}) collides with ${recordedPath} in Anki's flat media folder. Rename one of the files.`
						})
					}
					continue
				}
				console.log('Adding media file: ', mediaLink)
				if (!dataFile) {
					console.warn("Couldn't locate media file ", mediaLink)
					this.scanIssues.push({
						file: file.path,
						kind: 'media-missing',
						error: `Couldn't locate media file ${mediaLink}`
					})
					continue
				}
				const existingClaim = claimedByKey.get(key)
				if (existingClaim && existingClaim !== dataFile.path) {
					this.scanIssues.push({
						file: file.path,
						kind: 'media-collision',
						error: `${basename(mediaLink)} (${dataFile.path}) collides with ${existingClaim} in Anki's flat media folder. Rename one of the files.`
					})
					continue
				}
				if (existingClaim === dataFile.path && this.mediaUploads.some((u) => mediaKey(u.link) === key)) {
					// Same physical vault file referenced via a second link spelling in this scan.
					this.added_media_set.add(mediaLink)
					continue
				}
				// Guard against overwriting an unrecorded file that already exists in Anki (ADR 0002).
				if (!this.added_media_set.has(mediaLink) && inAnki !== null && inAnki.has(key)) {
					const decision = await decideMedia(
						this.vault,
						{ link: mediaLink, dataFile },
						inAnki.get(key)
					).catch((error) => {
						this.scanIssues.push(compareFailedIssue(file.path, mediaLink, error))
						return null
					})
					if (decision === null) {
						continue
					}
					if (decision.action === 'keep') {
						this.added_media_set.add(mediaLink)
						claimedByKey.set(key, dataFile.path)
						this.recordMedia(mediaLink, dataFile, decision.hash)
						continue
					}
					this.scanIssues.push(mediaDiffersIssue(mediaLink, dataFile, true))
					continue
				}
				// Capture pre-upload hash & stat before sending (prevents TOCTOU race).
				let preHash: string | undefined
				const mtime = dataFile.stat?.mtime ?? 0
				const size = dataFile.stat?.size ?? 0
				try {
					preHash = hashBytes(await this.vault.readBinary(dataFile))
				} catch (error) {
					console.warn(`Could not read ${mediaLink} before upload: `, error)
				}
				// Located successfully, so treat as if we've added the media
				this.added_media_set.add(mediaLink)
				claimedByKey.set(key, dataFile.path)
				inAnki?.set(key, basename(mediaLink))
				const realPath = this.vault.getFullPath(dataFile.path)
				this.mediaUploads.push({ file: file.path, link: mediaLink, dataFile, preHash, mtime, size })
				temp.push(AnkiConnect.storeMediaFileByPath(basename(mediaLink), realPath))
			}
		}
		if (temp.length > MEDIA_CHUNK_FILES) {
			this.deferredMediaRequests = temp
			requests.push(AnkiConnect.multi([]))
		} else {
			requests.push(AnkiConnect.multi(temp))
		}
		temp = []
		this.requests_1_result = await AnkiConnect.invoke<unknown[]>('multi', { actions: requests })
		await this.runDeferredChunks()
		await this.parse_requests_1()
	}

	/**
	 * Sends oversized update/delete/media workloads in bounded chunks right after the
	 * main multi (so notesInfo in main multi still sees pre-update state, and small scans
	 * keep the exact single-multi wire shape).
	 */
	private async runDeferredChunks(): Promise<void> {
		this.deferredFailure = undefined
		if (this.deferredUpdates.length > 0) {
			const totalChunks = Math.ceil(this.deferredUpdates.length / UPDATE_CHUNK_NOTES)
			for (let i = 0; i < this.deferredUpdates.length; i += UPDATE_CHUNK_NOTES) {
				const slice = this.deferredUpdates.slice(i, i + UPDATE_CHUNK_NOTES)
				console.info(
					`Updating ${slice.length} notes in Anki (part ${Math.floor(i / UPDATE_CHUNK_NOTES) + 1} of ${totalChunks})...`
				)
				const results = await this.sendDeferred(slice.map((item) => item.request))
				if (Array.isArray(results)) {
					results.forEach((entry, index) => {
						const item = slice[index]
						for (const error of actionErrors(entry)) {
							this.scanIssues.push({
								file: item.file.path,
								kind: 'update-note',
								error,
								...(item.noteId === undefined ? {} : { noteId: item.noteId })
							})
							if (item.noteId !== undefined) {
								this.failedUpdateIds.add(item.noteId)
							}
						}
					})
				}
			}
			this.deferredUpdates = []
		}
		if (this.deferredDeletes.length > 0) {
			for (const entry of this.deferredDeletes) {
				for (let i = 0; i < entry.noteIds.length; i += DELETE_CHUNK_NOTES) {
					const chunkIds = entry.noteIds.slice(i, i + DELETE_CHUNK_NOTES)
					try {
						await this.invokeDeferred('deleteNotes', { notes: chunkIds })
					} catch (error) {
						this.scanIssues.push({
							file: entry.file?.path ?? '',
							kind: 'delete-note',
							error: issueMessage(error)
						})
						this.failedDeleteCount += chunkIds.length
						if (entry.file) {
							this.deferredUndeletedFiles.add(entry.file.path)
						}
					}
				}
			}
			this.deferredDeletes = []
		}
		if (this.deferredMediaRequests.length > 0) {
			const totalChunks = Math.ceil(this.deferredMediaRequests.length / MEDIA_CHUNK_FILES)
			for (let i = 0; i < this.deferredMediaRequests.length; i += MEDIA_CHUNK_FILES) {
				const reqSlice = this.deferredMediaRequests.slice(i, i + MEDIA_CHUNK_FILES)
				const uploadSlice = this.mediaUploads.slice(i, i + MEDIA_CHUNK_FILES)
				console.info(
					`Uploading ${reqSlice.length} media files to Anki (part ${Math.floor(i / MEDIA_CHUNK_FILES) + 1} of ${totalChunks})...`
				)
				const results = await this.sendDeferred(reqSlice)
				if (Array.isArray(results)) {
					for (let j = 0; j < results.length; j++) {
						const item = results[j] as { error?: unknown } | null
						const upload = uploadSlice[j]
						if (item && item.error != null) {
							if (upload) {
								this.added_media_set.delete(upload.link)
							}
							this.scanIssues.push({
								file: upload?.file ?? '',
								kind: 'media',
								error: issueMessage(item.error)
							})
						} else if (upload) {
							await this.recordUpload(upload)
							this.scanIssues = this.scanIssues.filter(
								(issue) =>
									!(
										issue.kind === 'media-differs' &&
										issue.file === upload.dataFile.path &&
										issue.error.includes("not in Anki's media folder")
									)
							)
						}
					}
				}
			}
			this.deferredMediaRequests = []
			this.mediaUploads = []
		}
	}

	/**
	 * Sends one deferred chunk. The main multi may just have created notes whose IDs
	 * are not in the Markdown yet, so a chunk that fails must not end the scan: it
	 * comes back as one error per action, which is reported and tried again later.
	 * Once Anki stops answering, later chunks fail at once instead of each waiting
	 * for its own timeout with those IDs still unwritten.
	 */
	private async sendDeferred(actions: AnkiConnect.AnkiConnectRequest[]): Promise<unknown> {
		try {
			return await this.invokeDeferred('multi', { actions })
		} catch (error) {
			return actions.map(() => ({ error: issueMessage(error), result: null }))
		}
	}

	private async invokeDeferred(action: string, params: Record<string, unknown>): Promise<unknown> {
		if (this.deferredFailure !== undefined) {
			throw new Error(this.deferredFailure)
		}
		try {
			return await AnkiConnect.invoke<unknown>(action, params)
		} catch (error) {
			// An AnkiConnectError is an answer: the next chunk may well work.
			if (!(error instanceof AnkiConnect.AnkiConnectError)) {
				this.deferredFailure = issueMessage(error)
			}
			throw error
		}
	}

	/**
	 * Sends the new notes in chunks when there are more than ADD_CHUNK_NOTES,
	 * writing each chunk's IDs to its files before the next chunk goes. If a
	 * request fails, the error ends the scan as before, but the files of the
	 * chunks already sent keep their IDs, so the next scan only edits those
	 * notes. Returns whether the notes were sent.
	 */
	private async sendAddsInChunks(): Promise<boolean> {
		const total = this.ownFiles.reduce((n, file) => n + file.all_notes_to_add.length, 0)
		if (total <= ADD_CHUNK_NOTES) {
			return false
		}
		const chunks = addChunks(this.ownFiles, ADD_CHUNK_NOTES)
		for (const [n, { indexes, notes }] of chunks.entries()) {
			const files = indexes.map((index) => this.ownFiles[index])
			console.info(`Adding ${notes} notes to Anki (part ${n + 1} of ${chunks.length})...`)
			const [, added] = await AnkiConnect.invoke<[unknown, Requests1Result[0]]>('multi', {
				actions: [createDecksFor(files), AnkiConnect.multi(files.map((file) => file.getAddNotes()))]
			})
			this.readAddResults(files, added)
			for (const index of indexes) {
				await this.writeIdsNow(this.ownFiles[index], this.files[index])
			}
		}
		return true
	}

	/** Writes the IDs Anki just gave a file, before anything else of the scan can fail. */
	private async writeIdsNow(ownFile: AllFile, obFile: TFile): Promise<void> {
		const createdIds = (ownFile.note_ids ?? []).filter((id): id is number => id != null)
		ownFile.writeIDs()
		// Clear chunked-add buffers immediately so a failing main batch can never stamp these IDs twice.
		ownFile.pendingAdds = []
		ownFile.note_ids = []
		if (await this.saveFile(ownFile, obFile, createdIds)) {
			ownFile.original_file = ownFile.file
		} else {
			ownFile.file = ownFile.original_file
			this.unsavedFiles.add(ownFile)
		}
	}

	/** Best-effort delete of freshly minted note IDs whose Markdown file conflicted mid-sync (ADR 0001). */
	private async rollbackCreatedNotes(noteIds: number[], path: string): Promise<boolean> {
		if (noteIds.length === 0) {
			return false
		}
		try {
			await AnkiConnect.invoke('deleteNotes', { notes: noteIds })
			return true
		} catch (error) {
			console.warn(`Could not roll back ${noteIds.length} note(s) for conflicted file ${path}:`, error)
			return false
		}
	}

	/**
	 * Writes the file's new text. process() hands us the file's current text: if
	 * the user edited it while the sync ran, the ID offsets no longer apply, so
	 * their edit is kept and reported instead, as is a failed write. Returns false when nothing was written.
	 */
	private async saveFile(ownFile: AllFile, obFile: TFile, createdIds: number[] = []): Promise<boolean> {
		if (ownFile.file === ownFile.original_file) {
			return true
		}
		let conflicted = false
		let writeError: string | undefined
		try {
			await this.vault.process(obFile, (current) => {
				if (current !== ownFile.original_file) {
					conflicted = true
					return current
				}
				return ownFile.file
			})
		} catch (error) {
			// Deleted or locked mid-sync. The other files still need their IDs written.
			writeError = issueMessage(error)
		}
		if (writeError !== undefined || conflicted) {
			const reason =
				writeError === undefined
					? 'File was edited during the sync'
					: `File could not be written during the sync (${writeError})`
			const rolledBack = await this.rollbackCreatedNotes(createdIds, ownFile.path)
			if (rolledBack) {
				this.failedAddCount += createdIds.length
			}
			this.scanIssues.push({
				file: ownFile.path,
				kind: 'file-changed',
				error: rolledBack
					? `${reason}; note IDs were not written and newly created notes were rolled back.`
					: `${reason}; note IDs were not written. Re-scan may create duplicate cards.`
			})
		} else {
			// Read now, not when the scan ends: a later edit must not pass for our own write.
			if (obFile?.stat) {
				this.readStats.set(ownFile.path, { mtime: obFile.stat.mtime, size: obFile.stat.size })
			}
			return true
		}
		return false
	}

	/** Reads the IDs of the notes added for `files`, one batch entry per file, into each file's note_ids. */
	private readAddResults(files: AllFile[], addedIds: Requests1Result[0]): void {
		let note_ids_array_by_file: NonNullable<Requests1Result[0]['result']>
		try {
			note_ids_array_by_file = addedIds ? (AnkiConnect.parse(addedIds) ?? []) : []
		} catch (error) {
			console.error('Error: ', error)
			note_ids_array_by_file = addedIds?.result ?? []
			this.scanIssues.push({ file: '', kind: 'add-notes', error: issueMessage(error) })
			if (note_ids_array_by_file.length === 0) {
				this.failedAddCount += files.reduce((sum, file) => sum + file.all_notes_to_add.length, 0)
			}
		}
		for (let i = 0; i < note_ids_array_by_file.length; i++) {
			const file = files[i]
			if (!file) {
				continue
			}
			const entry = note_ids_array_by_file[i]
			let file_response: addNoteResponse[]
			try {
				file_response = entry ? (AnkiConnect.parse(entry) ?? []) : []
			} catch (error) {
				console.error('Error: ', error)
				file_response = entry?.result ?? []
				this.scanIssues.push({ file: file.path, kind: 'add-notes-file', error: issueMessage(error) })
				if (file_response.length === 0) {
					this.failedAddCount += file.all_notes_to_add.length
				}
			}
			file.note_ids = []
			for (let j = 0; j < file_response.length; j++) {
				const response = file_response[j]
				try {
					file.note_ids.push(response ? AnkiConnect.parse(response) : null)
				} catch (error) {
					console.warn(
						'Failed to add note ',
						file.all_notes_to_add[j],
						' in file',
						file.path,
						' due to error ',
						error
					)
					file.note_ids.push(response?.result ?? null)
					this.failedAddCount += 1
					this.scanIssues.push({ file: file.path, kind: 'add-note', error: issueMessage(error) })
				}
			}
		}
	}

	/**
	 * Map of normalized mediaKey -> actual filename in Anki's media folder.
	 * Listed whenever scanned files reference media so both dropped cached files
	 * and unrecorded Anki basename collisions (ADR 0002) are detected.
	 */
	private async mediaInAnki(): Promise<Map<string, string> | null> {
		const hasMedia = this.ownFiles.some((file) => file.formatter.detectedMedia.size > 0)
		if (!hasMedia) {
			return null
		}
		try {
			const names = await AnkiConnect.invoke<string[]>('getMediaFilesNames', { pattern: '*' })
			const map = new Map<string, string>()
			for (const name of names) {
				map.set(mediaKey(name), name)
			}
			return map
		} catch (error) {
			console.warn('Could not list the media in Anki: ', error)
			return null
		}
	}

	/** Prune Media Records & Added Media for files removed from the vault (Whole-Vault Scans, ADR 0002). */
	pruneDeletedMedia(): void {
		if (!this.vault.pathExists) {
			return
		}
		const pathExists = this.vault.pathExists
		const changed = pruneMediaState(this.added_media_set, this.mediaRecords, (link, record) => {
			if (record?.path) {
				return pathExists(record.path)
			}
			return this.vault.getFirstLinkpathDest(link, '') !== null
		})
		if (changed) {
			this.mediaRecordsChanged = true
		}
	}

	/**
	 * Sends the media files that changed in the vault while Anki kept what was sent,
	 * so an image edit reaches Anki with no note changing. Anything else that differs
	 * is reported once and never sent: Anki's copy could be the only good one.
	 * A file with no record gets one when Anki holds the same bytes, which is how
	 * files sent before records existed become eligible, a few per scan.
	 */
	async refreshChangedMedia(): Promise<void> {
		this.resentMedia = []
		this.mediaIssues = []
		const candidates = staleMedia(this.vault, this.added_media_set, this.mediaRecords).slice(
			0,
			MEDIA_CHECKS_PER_SCAN
		)
		const decisions = await mapConcurrent(candidates, MEDIA_COMPARE_CONCURRENCY, async (candidate) => {
			try {
				return { candidate, decision: await decideMedia(this.vault, candidate) }
			} catch (error) {
				return { candidate, error }
			}
		})
		for (const item of decisions) {
			if ('error' in item) {
				// Filed under the image, not a note file: no note has to be retried for this.
				this.mediaIssues.push(compareFailedIssue(item.candidate.dataFile.path, item.candidate.link, item.error))
				continue
			}
			try {
				await this.applyMediaDecision(item.candidate, item.decision)
			} catch (error) {
				this.mediaIssues.push(compareFailedIssue(item.candidate.dataFile.path, item.candidate.link, error))
			}
		}
		this.scanIssues = [...this.mediaIssues]
	}

	/** What refreshChangedMedia would do with the sent files that changed. Writes nothing. */
	async planChangedMedia(): Promise<MediaPlan> {
		return await planChangedMedia(this.vault, this.added_media_set, this.mediaRecords)
	}

	private async applyMediaDecision(candidate: MediaCandidate, decision: MediaDecision): Promise<void> {
		const { link, dataFile } = candidate
		if (decision.action === 'report') {
			this.mediaIssues.push(mediaDiffersIssue(link, dataFile, decision.inAnki))
			// The stat is kept, so this reports once per change instead of on every scan.
			this.recordMedia(link, dataFile, null)
			return
		}
		if (decision.action === 'send') {
			const request = AnkiConnect.storeMediaFileByPath(basename(link), this.vault.getFullPath(dataFile.path))
			await AnkiConnect.invoke(request.action, request.params)
			this.resentMedia.push(basename(link))
		}
		this.recordMedia(link, dataFile, decision.hash)
	}

	private recordMedia(link: string, dataFile: TFile, hash: string | null): void {
		this.mediaRecords[link] = { path: dataFile.path, hash, mtime: dataFile.stat.mtime, size: dataFile.stat.size }
		this.mediaRecordsChanged = true
	}

	/** Missing media files referenced by scanned notes (for normal dry-runs). */
	findMissingMedia(): ScanIssue[] {
		const issues: ScanIssue[] = []
		for (const file of this.ownFiles) {
			for (const link of file.formatter.detectedMedia) {
				if (!this.vault.getFirstLinkpathDest(link, file.path)) {
					issues.push({ file: file.path, kind: 'media-missing', error: `Couldn't locate media file ${link}` })
				}
			}
		}
		return issues
	}

	/**
	 * Compares the files the scanned notes cite with Anki's copies, writing nothing.
	 * Costs one request per file, which is why only an everyFile dry-run calls it.
	 * `skip` holds the vault paths a real scan would send, which aren't differences
	 * for anyone to decide.
	 */
	async findMediaDifferences(skip: ReadonlySet<string> = new Set()): Promise<ScanIssue[]> {
		const issues: ScanIssue[] = []
		const compared = new Set<string>(skip)
		const toCompare: Array<{ filePath: string; link: string; dataFile: TFile }> = []
		for (const file of this.ownFiles) {
			for (const link of file.formatter.detectedMedia) {
				const dataFile = this.vault.getFirstLinkpathDest(link, file.path)
				if (!dataFile) {
					issues.push({ file: file.path, kind: 'media-missing', error: `Couldn't locate media file ${link}` })
				} else if (!compared.has(dataFile.path)) {
					compared.add(dataFile.path)
					toCompare.push({ filePath: file.path, link, dataFile })
				}
			}
		}
		const comparedIssues = await mapConcurrent(
			toCompare,
			MEDIA_COMPARE_CONCURRENCY,
			({ filePath, link, dataFile }) => compareMedia(this.vault, filePath, link, dataFile)
		)
		for (const issue of comparedIssues) {
			if (issue) {
				issues.push(issue)
			}
		}
		return issues
	}

	async parse_requests_1() {
		if (!this.requests_1_result) {
			throw new AnkiConnect.AnkiConnectError('multi', 'missing batch response')
		}
		// Trust boundary: the wire payload is cast once to the batch shape,
		// dropping the createDeck entry (index 0), which needs no processing.
		const response = this.requests_1_result.slice(1) as unknown as Requests1Result
		const batch: Requests1Batch = {
			addedIds: response[0],
			notesInfo: response[1],
			tagList: response[2],
			updates: response[3],
			deletes: response[4],
			media: response[5]
		}
		const mediaResults = Array.isArray(batch.media?.result) ? batch.media.result : []
		if (batch.media?.error != null) {
			for (const upload of this.mediaUploads) {
				this.added_media_set.delete(upload.link)
			}
			this.scanIssues.push({ file: '', kind: 'media', error: issueMessage(batch.media.error) })
		}
		if (mediaResults.length >= 1 && mediaResults[0]?.error != null) {
			this.notifier.notify('Please update AnkiConnect! The way the script has added media files has changed.')
			console.warn('Please update AnkiConnect! The way the script has added media files has changed.')
		}
		// Per-item upload failures were previously silent (only the legacy
		// result[0] check above existed). Attribute each failed upload to its
		// file; the scan otherwise completes normally.
		for (let i = 0; i < mediaResults.length; i++) {
			const item = mediaResults[i]
			if (item && item.error != null) {
				const upload = this.mediaUploads[i]
				// Marked as added when queued; a failed upload must be queued again.
				if (upload) {
					this.added_media_set.delete(upload.link)
				}
				this.scanIssues.push({
					file: upload?.file ?? '',
					kind: 'media',
					error: issueMessage(item.error)
				})
			} else if (item && this.mediaUploads[i]) {
				const upload = this.mediaUploads[i]
				await this.recordUpload(upload)
				// If refreshChangedMedia earlier flagged this file as missing from Anki
				// ("not in Anki's media folder"), the upload just restored it.
				this.scanIssues = this.scanIssues.filter(
					(issue) =>
						!(
							issue.kind === 'media-differs' &&
							issue.file === upload.dataFile.path &&
							issue.error.includes("not in Anki's media folder")
						)
				)
			}
		}
		this.readUpdateResults(batch.updates)
		const undeletedFiles = new Set([...this.readDeleteResults(batch.deletes), ...this.deferredUndeletedFiles])
		this.readAddResults(this.ownFiles, batch.addedIds)
		// Per-file fault isolation: one file's malformed notesInfo must not
		// abort the remaining files (or the tag list, ID stamping, and
		// requests_2 below). Failures become ScanIssues; the file keeps its
		// empty deck-map defaults and the scan continues.
		let note_info_array_by_file: Requests1Result[1]['result']
		try {
			note_info_array_by_file = AnkiConnect.parse(batch.notesInfo)
		} catch (error) {
			console.error('Error: ', error)
			note_info_array_by_file = []
			this.scanIssues.push({ file: '', kind: 'notes-info', error: issueMessage(error) })
			this.assumeNotesChanged(this.ownFiles)
		}
		let tag_list: string[]
		try {
			tag_list = AnkiConnect.parse(batch.tagList)
		} catch (error) {
			console.error('Error: ', error)
			tag_list = []
			this.scanIssues.push({ file: '', kind: 'tag-list', error: issueMessage(error) })
		}
		for (let i = 0; i < note_info_array_by_file.length; i++) {
			const file = this.ownFiles[i]
			let file_response: Requests1Result[1]['result'][number]['result']
			try {
				file_response = AnkiConnect.parse(note_info_array_by_file[i])
			} catch (error) {
				console.error('Error: ', error)
				this.scanIssues.push({ file: file.path, kind: 'note-info-file', error: issueMessage(error) })
				this.assumeNotesChanged([file])
				continue
			}
			const temp: number[] = []
			file.note_edit_deck_map = []
			for (let j = 0; j < file_response.length; j++) {
				const note_response = file_response[j]
				const noteToEdit = file.notes_to_edit[j]
				if (!note_response || !noteToEdit || !Array.isArray(note_response.cards)) {
					continue
				}
				const isMismatch =
					Boolean(noteToEdit.note.modelName && note_response.modelName) &&
					noteToEdit.note.modelName !== note_response.modelName
				// When conversion is off, a Model Mismatch stays completely untouched (ADR 0001):
				// do not queue deck moves or tag updates for its cards.
				if (!(isMismatch && !this.data.allow_note_type_changes)) {
					temp.push(...note_response.cards)
					file.note_edit_deck_map.push({
						card_ids: note_response.cards,
						deck: noteToEdit.note.deckName
					})
				}
				// The batch runs in order, so this read shows the note before its
				// update: it tells which notes the scan really changed.
				if (
					noteToEdit.identifier != null &&
					!isMismatch &&
					isContentMismatch(noteToEdit.note, file.noteTagsFor(noteToEdit), note_response)
				) {
					this.changedNoteIds.add(noteToEdit.identifier)
				}
				const emptied = clozeCardsEmptied(file, noteToEdit, note_response)
				if (emptied) {
					this.scanIssues.push(emptied)
				}
				const replaced = occlusionMasksReplaced(file, noteToEdit, note_response)
				if (replaced) {
					this.scanIssues.push(replaced)
				}
				this.detectModelChange(file, noteToEdit, note_response.modelName)
			}
			file.card_ids = temp
			// Count deck-only changes in updatedNoteCount() to match dry-run's wouldUpdate (ADR 0001).
			if (this.preflightDeckByCard.size > 0 && file.card_ids.length > 0) {
				const targets = file.getTargetDeckByCard()
				for (let j = 0; j < file_response.length; j++) {
					const note_response = file_response[j]
					const noteToEdit = file.notes_to_edit[j]
					if (
						!note_response ||
						!noteToEdit ||
						noteToEdit.identifier == null ||
						!Array.isArray(note_response.cards) ||
						noteToEdit.note.modelName !== note_response.modelName
					) {
						continue
					}
					const deckMoved = note_response.cards.some((cardId) => {
						const currentDeck = this.preflightDeckByCard.get(cardId)
						const targetDeck = targets.get(cardId)
						return currentDeck !== undefined && targetDeck !== undefined && currentDeck !== targetDeck
					})
					if (deckMoved) {
						this.changedNoteIds.add(noteToEdit.identifier)
					}
				}
			}
		}
		for (let i = 0; i < this.ownFiles.length; i++) {
			const ownFile = this.ownFiles[i]
			ownFile.tags = tag_list
			// Edited while its chunk's IDs were written: that was reported, and writing now would lose the edit.
			if (this.unsavedFiles.has(ownFile)) {
				continue
			}
			const createdIds = (ownFile.note_ids ?? []).filter((id): id is number => id != null)
			ownFile.writeIDs()
			// A DELETE line stays until the delete worked, so the retry can see it.
			if (!undeletedFiles.has(ownFile.path)) {
				ownFile.removeEmpties()
			}
			if (!(await this.saveFile(ownFile, this.files[i], createdIds))) {
				ownFile.file = ownFile.original_file
				this.unsavedFiles.add(ownFile)
			}
		}
		await this.requests_2()
		if (this.scanIssues.length > 0) {
			// Separate line from the machine-readable `scan complete:` summary
			// (owned by main.ts) so agent scraping never breaks.
			console.info('[Obsidian_to_Anki] scan issues: ' + JSON.stringify(this.scanIssues))
		}
	}

	/**
	 * Remembers what an upload sent using the hash/stat captured before upload
	 * (avoiding post-batch TOCTOU races). If pre-read failed, leaves the file
	 * unrecorded so a later scan compares it with Anki.
	 */
	private async recordUpload(upload: {
		link: string
		dataFile: TFile
		preHash?: string
		mtime?: number
		size?: number
	}): Promise<void> {
		if (upload.preHash === undefined) {
			return
		}
		this.mediaRecords[upload.link] = {
			path: upload.dataFile.path,
			hash: upload.preHash,
			mtime: upload.mtime ?? upload.dataFile.stat?.mtime ?? 0,
			size: upload.size ?? upload.dataFile.stat?.size ?? 0
		}
		this.mediaRecordsChanged = true
	}

	/** Attribute failed note updates to their file and note. */
	private readUpdateResults(updates: unknown): void {
		const perFile = actionResults(updates)
		if (perFile.length === 0) {
			const errors = actionErrors(updates)
			for (const error of errors) {
				this.scanIssues.push({ file: '', kind: 'update-note', error })
			}
			if (errors.length > 0) {
				for (const file of this.ownFiles) {
					for (const parsed of file.notes_to_edit) {
						if (parsed.identifier != null) {
							this.failedUpdateIds.add(parsed.identifier)
						}
					}
				}
			}
			return
		}
		perFile.forEach((fileEntry, fileIndex) => {
			const file = this.ownFiles[fileIndex]
			const edits =
				file?.notes_to_edit.filter(
					(parsed) => parsed.identifier != null && !this.skippedUpdateIds.has(parsed.identifier)
				) ?? []
			const results = actionResults(fileEntry)
			if (results.length === 0) {
				for (const error of actionErrors(fileEntry)) {
					this.scanIssues.push({ file: file?.path ?? '', kind: 'update-note', error })
					for (const parsed of edits) {
						this.failedUpdateIds.add(parsed.identifier as number)
					}
				}
				return
			}
			results.forEach((noteEntry, noteIndex) => {
				const noteId = edits[noteIndex]?.identifier ?? undefined
				for (const error of actionErrors(noteEntry)) {
					this.scanIssues.push({ file: file?.path ?? '', kind: 'update-note', error, noteId })
					if (noteId !== undefined) {
						this.failedUpdateIds.add(noteId)
					}
				}
			})
		})
	}

	/**
	 * Attribute failed deletes: one entry per file, then the orphan batch.
	 * Returns the files whose DELETE lines must stay.
	 */
	private readDeleteResults(deletes: unknown): Set<string> {
		const undeleted = new Set<string>()
		const fail = (file: AllFile | undefined, error: string): void => {
			this.scanIssues.push({ file: file?.path ?? '', kind: 'delete-note', error })
			this.failedDeleteCount += file ? file.notes_to_delete.length : this.orphanNoteIds.length
			if (file) {
				undeleted.add(file.path)
			}
		}
		const perBatch = actionResults(deletes)
		if (perBatch.length === 0) {
			for (const error of actionErrors(deletes)) {
				this.ownFiles.forEach((file) => fail(file, error))
				fail(undefined, error)
			}
			return undeleted
		}
		perBatch.forEach((entry, index) => {
			for (const error of actionErrors(entry)) {
				fail(this.ownFiles[index], error)
			}
		})
		return undeleted
	}

	/** Report failures of one requests_2 batch; returns how many targets failed. */
	private readFollowUpResults(batch: unknown, kind: ScanIssue['kind'], targets: ActionTarget[]): number {
		const results = actionResults(batch)
		if (results.length === 0) {
			const errors = actionErrors(batch)
			for (const error of errors) {
				this.scanIssues.push({ file: '', kind, error })
			}
			return errors.length > 0 ? targets.length : 0
		}
		let failed = 0
		results.forEach((entry, index) => {
			const errors = actionErrors(entry)
			if (errors.length > 0) {
				failed += 1
			}
			const target = targets[index]
			for (const error of errors) {
				this.scanIssues.push({
					file: target?.file ?? '',
					kind,
					error,
					...(target?.noteId === undefined ? {} : { noteId: target.noteId })
				})
			}
		})
		return failed
	}

	/** Without the read there is nothing to compare: count what was sent. */
	private assumeNotesChanged(files: AllFile[]): void {
		for (const file of files) {
			for (const parsed of file.notes_to_edit) {
				if (parsed.identifier != null) {
					this.changedNoteIds.add(parsed.identifier)
				}
			}
		}
	}

	/** Notes whose content this scan really changed in Anki. */
	updatedNoteCount(): number {
		let count = 0
		for (const noteId of this.changedNoteIds) {
			if (!this.failedUpdateIds.has(noteId)) {
				count += 1
			}
		}
		return count
	}

	/**
	 * Hash records to commit. A file with a repairable failure gets none: its
	 * previous record stays, so the next scan sees it as changed and tries again.
	 */
	getHashes(): FileHashes {
		const result: FileHashes = { ...this.refreshedStats }
		const retry = new Set(this.scanIssues.filter((i) => RETRYABLE_ISSUES.has(i.kind)).map((i) => i.file))
		for (let i = 0; i < this.ownFiles.length; i++) {
			const file = this.ownFiles[i]
			const obFile = this.files[i]
			// '' marks a whole batch that failed, so every file is affected.
			if (retry.has('') || retry.has(file.path)) {
				continue
			}
			// The stat from when this scan last read or wrote the file, so an edit made
			// while it talked to Anki is never masked.
			const stat = this.readStats.get(file.path) ?? obFile?.stat
			result[file.path] = {
				hash: file.getHash(),
				mtime: stat?.mtime ?? 0,
				size: stat?.size ?? 0,
				noteIds: file.getNoteIdsInFile()
			}
		}
		return result
	}

	/**
	 * Compare the note type in Markdown against the one Anki reports.
	 * Mismatches are surfaced; conversion is queued only when the user opted
	 * into "Allow Note Type Changes" and the daemon supports updateNoteModel.
	 * Anki discards fields absent from the new model, so this is deliberately
	 * opt-in rather than automatic.
	 */
	private detectModelChange(file: AllFile, parsed: AnkiConnectNoteAndID, ankiModelName: string): void {
		const localModelName = parsed.note.modelName
		if (parsed.identifier == null || !localModelName || !ankiModelName || localModelName === ankiModelName) {
			return
		}
		if (!this.data.allow_note_type_changes) {
			console.warn(
				`Note ${parsed.identifier} in file ${file.path} is "${localModelName}" but "${ankiModelName}" in Anki. Enable "Allow Note Type Changes" in the plugin settings to convert it.`
			)
			this.scanIssues.push(noteTypeMismatch(file, parsed.identifier, localModelName, ankiModelName))
			return
		}
		if (!this.useUpdateNoteModel) {
			console.warn(`AnkiConnect does not support updateNoteModel; cannot convert note ${parsed.identifier}.`)
			this.scanIssues.push({
				file: file.path,
				kind: 'note-type-mismatch',
				noteId: parsed.identifier,
				error: `Note is "${localModelName}" in Markdown but "${ankiModelName}" in Anki, and this AnkiConnect cannot convert it.`
			})
			return
		}
		this.modelChangeActions.push(
			AnkiConnect.updateNoteModel(parsed.identifier, localModelName, parsed.note.fields, file.noteTagsFor(parsed))
		)
		this.modelChangeTargets.push({ file: file.path, noteId: parsed.identifier })
		console.info(`Queued note type change for ${parsed.identifier}: ${ankiModelName} -> ${localModelName}`)
	}

	async requests_2(): Promise<void> {
		const requests: AnkiConnect.AnkiConnectRequest[] = []
		let temp: AnkiConnect.AnkiConnectRequest[] = []
		const batches: Array<{ kind: ScanIssue['kind']; targets: ActionTarget[] }> = []
		console.info('Requesting cards to be moved to target deck...')
		let targets: ActionTarget[] = []
		for (const file of this.ownFiles) {
			const deck = file.getChangeDecks()
			if (deckHasCards(deck)) {
				temp.push(deck)
				targets.push({ file: file.path })
			}
		}
		requests.push(AnkiConnect.multi(temp))
		batches.push({ kind: 'change-deck', targets })
		temp = []
		if (!this.useUpdateNote) {
			console.info('Requesting tags to be replaced...')
			targets = []
			for (const file of this.ownFiles) {
				const update = file.getUpdateTags(this.skippedUpdateIds)
				const actions = update.params['actions']
				if (Array.isArray(actions) && actions.length > 0) {
					temp.push(update)
					targets.push({ file: file.path })
				}
			}
			requests.push(AnkiConnect.multi(temp))
			batches.push({ kind: 'update-tags', targets })
			temp = []
		} else {
			console.info('Skipping tag replacement: tags were consolidated into updateNote.')
		}
		const conversionIndex = this.modelChangeActions.length > 0 ? requests.length : -1
		if (this.modelChangeActions.length > 0) {
			console.info('Requesting note type changes...')
			requests.push(AnkiConnect.multi(this.modelChangeActions))
			batches.push({ kind: 'convert-note', targets: this.modelChangeTargets })
			this.modelChangeActions = []
			this.modelChangeTargets = []
		}
		if (batches.some((batch) => batch.targets.length > 0)) {
			const results = await AnkiConnect.invoke<unknown>('multi', { actions: requests })
			if (Array.isArray(results)) {
				batches.forEach((batch, index) => {
					// A batch nothing was sent for has no result worth reading.
					if (batch.targets.length === 0) {
						return
					}
					const failed = this.readFollowUpResults(results[index], batch.kind, batch.targets)
					if (index === conversionIndex) {
						this.convertedCount = batch.targets.length - failed
					}
				})
			}
		}
		await this.syncToAnkiWeb()
		console.info('All done!')
	}

	/** Runs the cloud sync if the user wants it; a failure never fails the scan. */
	async syncToAnkiWeb(): Promise<void> {
		if (!this.data.sync_to_ankiweb) {
			return
		}
		console.info('Triggering AnkiWeb sync...')
		try {
			await AnkiConnect.invoke('sync')
		} catch (e) {
			// A local scan succeeded; a failed cloud sync must not fail it.
			console.warn('AnkiWeb sync failed:', e)
			this.notifier.notify('Sync to Anki completed, but AnkiWeb sync failed. Check console for details.')
			this.scanIssues.push({ file: '', kind: 'ankiweb-sync', error: issueMessage(e) })
		}
	}
}
