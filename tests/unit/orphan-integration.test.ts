import { describe, it, expect, vi, afterEach } from 'vitest'
import * as AnkiConnect from '../../src/anki'
import { FileManager } from '../../src/files-manager'
import { createParsedSettings } from './anki-test-helpers'
import type { FileHashes } from '../../src/scan-optimizations'
import type { App, TFile } from 'obsidian'

const NOTE_WITH_ID_1 = 'START\nBasic\nFront: q\nBack: a\n<!--ID: 1-->\nEND'

function fakeApp(content: string) {
	const modify = vi.fn()
	const app = {
		vault: {
			read: async () => content,
			getMarkdownFiles: () => [],
			process: modify,
			getName: () => 'vault',
			adapter: { getFullPath: (p: string) => p }
		},
		metadataCache: { getCache: () => ({}), getFirstLinkpathDest: () => null }
	} as unknown as App
	return { app, modify }
}

function fakeTFile(): TFile {
	return { path: 'note.md', stat: { mtime: 200, size: 100 } } as unknown as TFile
}

function multiResponseForNote1() {
	const noteInfo = { noteId: 1, modelName: 'Basic', tags: [], fields: {}, cards: [9] }
	return [
		{ error: null, result: [] },
		{ error: null, result: [{ error: null, result: [] }] },
		{ error: null, result: [{ error: null, result: [noteInfo] }] },
		{ error: null, result: [] },
		{ error: null, result: [{ error: null, result: [] }] },
		{ error: null, result: [null] },
		{ error: null, result: [] }
	]
}

function storedEntry(noteIds: number[]): FileHashes {
	return { 'note.md': { hash: 'stale-hash', mtime: 100, size: 50, noteIds } }
}

describe('orphan deletion: initialiseFiles wiring', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('detects removed note IDs, persists the survivors and deletes the orphans', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: true,
			EXISTING_IDS: new Set([1, 2])
		})
		const { app } = fakeApp(NOTE_WITH_ID_1)
		const manager = new FileManager(app, parsed, [fakeTFile()], storedEntry([1, 2]), [])
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([2])
		const hashes = manager.getHashes()
		const entry = hashes['note.md'] as { noteIds?: number[] }
		expect(entry.noteIds).toEqual([1])

		const invokeMock = vi.fn(async (action: string, _params?: Record<string, unknown>) => {
			if (action === 'apiReflect') {
				return { scopes: ['actions'], actions: [] }
			}
			return multiResponseForNote1()
		})
		AnkiConnect.setTransport({ invoke: invokeMock })
		await manager.requests_1()

		const mainMulti = invokeMock.mock.calls.filter(([action]) => action === 'multi')[0][1] as {
			actions: AnkiConnect.AnkiConnectRequest[]
		}
		const deleteBatches = mainMulti.actions
			.filter((action) => action.action === 'multi')
			.flatMap((action) => action.params['actions'] as AnkiConnect.AnkiConnectRequest[])
			.filter((action) => action.action === 'deleteNotes')
		const deletedIds = deleteBatches.flatMap((action) => action.params['notes'] as number[])
		expect(deletedIds).toContain(2)
	})

	describe('when the scan reads only the file a block was cut from', () => {
		const OTHER_STAT = { mtime: 300, size: 30 }

		function vaultWith(others: Record<string, string>) {
			const { app } = fakeApp(NOTE_WITH_ID_1)
			const read = vi.fn(async (file: TFile) => others[file.path] ?? NOTE_WITH_ID_1)
			Object.assign(app.vault, {
				read,
				getMarkdownFiles: () => [
					fakeTFile(),
					...Object.keys(others).map((path) => ({ path, stat: OTHER_STAT }) as unknown as TFile)
				]
			})
			return { app, read }
		}

		async function orphansOf(app: App, stored: number[], otherRecords: FileHashes = {}) {
			const parsed = createParsedSettings({ delete_removed_notes: true, EXISTING_IDS: new Set([1, 2]) })
			const hashes = { ...storedEntry(stored), ...otherRecords }
			const manager = new FileManager(app, parsed, [fakeTFile()], hashes, [])
			await manager.initialiseFiles()
			return manager.orphanNoteIds
		}

		it('keeps a note pasted into a file with no record of it yet', async () => {
			const { app } = vaultWith({ 'other.md': 'START\nBasic\nFront: q2\nBack: a2\n<!--ID: 2-->\nEND' })
			expect(await orphansOf(app, [1, 2])).toEqual([])
		})

		it('still deletes when no other file has the block', async () => {
			const { app } = vaultWith({ 'other.md': 'no cards here' })
			expect(await orphansOf(app, [1, 2])).toEqual([2])
		})

		it('does not let an example in a code fence keep the note', async () => {
			const { app } = vaultWith({ 'other.md': '```\n<!--ID: 2-->\n```' })
			expect(await orphansOf(app, [1, 2])).toEqual([2])
		})

		it('does not let another file delete line keep the note', async () => {
			const { app } = vaultWith({ 'other.md': 'DELETE\nID: 2' })
			expect(await orphansOf(app, [1, 2])).toEqual([2])
		})

		it('reads only the files changed since their record was written', async () => {
			const { app, read } = vaultWith({
				'same.md': 'no cards here',
				'moved.md': 'START\nBasic\nFront: q2\nBack: a2\n<!--ID: 2-->\nEND'
			})
			const records = {
				'same.md': { hash: 'h', ...OTHER_STAT, noteIds: [] },
				'moved.md': { hash: 'h', mtime: 1, size: OTHER_STAT.size, noteIds: [] }
			}
			expect(await orphansOf(app, [1, 2], records)).toEqual([])
			expect(read.mock.calls.map(([file]) => file.path)).toEqual(['note.md', 'moved.md'])
		})

		it('deletes when the record of an unchanged file no longer has the ID', async () => {
			const { app, read } = vaultWith({ 'other.md': 'no cards here' })
			const record = { 'other.md': { hash: 'h', ...OTHER_STAT, noteIds: [] } }
			expect(await orphansOf(app, [1, 2], record)).toEqual([2])
			expect(read.mock.calls.map(([file]) => file.path)).toEqual(['note.md'])
		})

		it('reads a file changed since its record was written', async () => {
			const { app, read } = vaultWith({ 'other.md': 'START\nBasic\nFront: q2\nBack: a2\n<!--ID: 2-->\nEND' })
			const record = { 'other.md': { hash: 'h', mtime: 1, size: OTHER_STAT.size, noteIds: [] } }
			expect(await orphansOf(app, [1, 2], record)).toEqual([])
			expect(read.mock.calls.map(([file]) => file.path)).toEqual(['note.md', 'other.md'])
		})

		it('reads an unchanged file whose record predates note IDs', async () => {
			const { app, read } = vaultWith({ 'other.md': 'START\nBasic\nFront: q2\nBack: a2\n<!--ID: 2-->\nEND' })
			const record = { 'other.md': { hash: 'h', ...OTHER_STAT } }
			expect(await orphansOf(app, [1, 2], record)).toEqual([])
			expect(read.mock.calls.map(([file]) => file.path)).toEqual(['note.md', 'other.md'])
		})

		it('reads no other file when nothing would be deleted', async () => {
			const { app, read } = vaultWith({ 'other.md': 'no cards here' })
			expect(await orphansOf(app, [1])).toEqual([])
			expect(read.mock.calls.map(([file]) => file.path)).toEqual(['note.md'])
		})
	})

	it('does nothing when the setting is off', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: false,
			EXISTING_IDS: new Set([1, 2])
		})
		const { app } = fakeApp(NOTE_WITH_ID_1)
		const manager = new FileManager(app, parsed, [fakeTFile()], storedEntry([1, 2]), [])
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([])
	})

	it('ignores legacy string cache entries (no stored record)', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: true,
			EXISTING_IDS: new Set([1, 2])
		})
		const { app } = fakeApp('no note blocks here')
		const legacyHashes: FileHashes = { 'note.md': 'legacy-hash' }
		const manager = new FileManager(app, parsed, [fakeTFile()], legacyHashes, [])
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([])
	})

	it('keeps IDs referenced by an unscanned file', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: true,
			EXISTING_IDS: new Set([1, 2])
		})
		const { app } = fakeApp('no note blocks here')
		const hashes = storedEntry([1])
		hashes['other.md'] = { hash: 'x', mtime: 1, size: 1, noteIds: [1] }
		const manager = new FileManager(app, parsed, [fakeTFile()], hashes, [])
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([])
	})

	it('does not double-delete IDs already consumed by a DELETE line', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: true,
			EXISTING_IDS: new Set([1, 2])
		})
		const content = `${NOTE_WITH_ID_1}\n\nDELETE\nID: 2`
		const { app } = fakeApp(content)
		const manager = new FileManager(app, parsed, [fakeTFile()], storedEntry([1, 2]), [])
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([])
		expect(manager.ownFiles[0].notes_to_delete).toEqual([2])
	})

	it('never orphans live cards when a file contains inline multi-backtick or unclosed triple backticks (ADR 0003)', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: true,
			EXISTING_IDS: new Set([1, 2])
		})
		const content = [
			'Inline fence doc: ```` ``` ````',
			'',
			'START',
			'Basic',
			'Front: live card 1',
			'Back: answer 1',
			'<!--ID: 1-->',
			'END',
			'',
			'```js',
			'console.log("normal fence")',
			'```',
			'',
			'```',
			'unclosed fence below',
			'START',
			'Basic',
			'Front: live card 2',
			'Back: answer 2',
			'<!--ID: 2-->',
			'END'
		].join('\n')
		const { app } = fakeApp(content)
		const manager = new FileManager(app, parsed, [fakeTFile()], storedEntry([1, 2]), [])
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([])
	})

	it('ignores stale File Records of deleted vault files when computing orphans (ADR 0003 Layer 3)', async () => {
		const parsed = createParsedSettings({
			delete_removed_notes: true,
			EXISTING_IDS: new Set([1, 2])
		})
		const { app } = fakeApp(NOTE_WITH_ID_1)
		const hashes: FileHashes = {
			...storedEntry([1, 2]),
			'deleted.md': { hash: 'old', mtime: 1, size: 1, noteIds: [2] }
		}
		const manager = new FileManager(app, parsed, [fakeTFile()], hashes, [], {
			vault: {
				read: async () => NOTE_WITH_ID_1,
				readBinary: async () => new ArrayBuffer(0),
				markdownFiles: () => [fakeTFile()],
				process: async (_f, fn) => fn(NOTE_WITH_ID_1),
				getCache: () => ({}),
				getFirstLinkpathDest: () => null,
				getFullPath: (p) => p,
				pathExists: (path) => path === 'note.md'
			}
		})
		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([2])
	})

	it('snapshots read-time file stat so a concurrent edit during network I/O is never skipped on next scan', async () => {
		const parsed = createParsedSettings({ EXISTING_IDS: new Set([1]) })
		const { app } = fakeApp(NOTE_WITH_ID_1)
		const tfile = fakeTFile()
		const manager = new FileManager(app, parsed, [tfile], storedEntry([1]), [])
		await manager.initialiseFiles()

		// Simulate the user editing the file on disk while requests_1 is in flight.
		tfile.stat.mtime = 999
		tfile.stat.size = 555

		const hashes = manager.getHashes()
		const entry = hashes['note.md'] as { mtime: number; size: number }
		expect(entry.mtime).toBe(200)
		expect(entry.size).toBe(100)
	})
})

describe('orphanFileById attribution', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('attributes a duplicated orphan ID to the first file (first-wins)', () => {
		const parsed = createParsedSettings({ delete_removed_notes: true })
		const { app } = fakeApp('no note blocks here')
		const hashes: FileHashes = {
			'a.md': { hash: 'x', mtime: 1, size: 1, noteIds: [7] },
			'b.md': { hash: 'y', mtime: 1, size: 1, noteIds: [7] }
		}
		const manager = new FileManager(app, parsed, [], hashes, [])
		manager.orphanNoteIds = [7]

		expect(manager.orphanFileById().get(7)).toBe('a.md')
	})
})
