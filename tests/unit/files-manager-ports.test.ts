import { describe, it, expect, vi, afterEach } from 'vitest'
import { Md5 } from 'ts-md5'
import * as AnkiConnect from '../../src/anki'
import { FileManager, ScanCancelledError, type VaultPort } from '../../src/files-manager'
import { createParsedSettings } from './anki-test-helpers'
import type { FileData } from '../../src/interfaces/settings-interface'
import type { TFile } from 'obsidian'

/**
 * Runs the scan pipeline against a fake VaultPort: no App, no Electron, no
 * Anki. This is the seam that makes initialiseFiles/orphan logic testable.
 */
interface FakeVault extends VaultPort {
	reads: string[]
	modifies: Array<{ path: string; data: string }>
	contents: Map<string, string>
	caches: Map<string, Record<string, unknown>>
}

function fakeVault(contents: Record<string, string>, caches: Record<string, object> = {}): FakeVault {
	const reads: string[] = []
	const modifies: Array<{ path: string; data: string }> = []
	return {
		reads,
		modifies,
		contents: new Map(Object.entries(contents)),
		caches: new Map(Object.entries(caches).map(([k, v]) => [k, v as Record<string, unknown>])),
		async read(file: TFile) {
			reads.push(file.path)
			return this.contents.get(file.path) ?? ''
		},
		async readBinary() {
			return new ArrayBuffer(0)
		},
		markdownFiles() {
			return [...this.contents.keys()].map((path) => ({ path }) as TFile)
		},
		async process(file: TFile, fn: (data: string) => string) {
			const next = fn(this.contents.get(file.path) ?? '')
			modifies.push({ path: file.path, data: next })
			return next
		},
		getCache(path: string) {
			return (this.caches.get(path) ?? {}) as never
		},
		getFirstLinkpathDest() {
			return null
		},
		getFullPath(path: string) {
			return '/abs/' + path
		}
	}
}

function tfile(path: string, stat: { mtime: number; size: number }): TFile {
	return { path, stat } as unknown as TFile
}

const NOTE = 'START\nBasic\nFront: Q\nBack: A\nEND\n'

afterEach(() => {
	vi.restoreAllMocks()
})

describe('FileManager with injected VaultPort (no Obsidian)', () => {
	it('skips files whose stat matches the stored hash entry', async () => {
		const content = NOTE
		const vault = fakeVault({ 'a.md': content })
		const data = createParsedSettings()
		const file = tfile('a.md', { mtime: 111, size: content.length })
		const manager = new FileManager(
			{} as never,
			data,
			[file],
			{
				'a.md': { hash: 'whatever', mtime: 111, size: content.length, noteIds: [] }
			},
			[],
			{ vault }
		)

		await manager.initialiseFiles()

		expect(vault.reads).toEqual([])
		expect(manager.ownFiles).toEqual([])
	})

	it('with everyFile, reads and scans a file whose stat and hash both say unchanged', async () => {
		const vault = fakeVault({ 'a.md': NOTE })
		const file = tfile('a.md', { mtime: 111, size: NOTE.length })
		const hashes = { 'a.md': { hash: Md5.hashStr(NOTE), mtime: 111, size: NOTE.length, noteIds: [] } }
		const manager = new FileManager({} as never, createParsedSettings(), [file], hashes, [], { vault })

		await manager.initialiseFiles({ everyFile: true })

		expect(vault.reads).toEqual(['a.md'])
		expect(manager.ownFiles.map((f) => f.path)).toEqual(['a.md'])
	})

	it('reads and scans changed files, reporting progress and skipping unchanged hashes', async () => {
		const vault = fakeVault({ 'a.md': NOTE, 'b.md': NOTE.replace('Q', 'Q2') })
		const data = createParsedSettings()
		const files = [tfile('a.md', { mtime: 1, size: 1 }), tfile('b.md', { mtime: 2, size: 1 })]
		const progress: string[] = []
		const manager = new FileManager({} as never, data, files, {}, [], { vault })

		await manager.initialiseFiles({ onProgress: (p) => progress.push(`${p.phase}:${p.done}/${p.total}`) })

		expect(vault.reads.sort()).toEqual(['a.md', 'b.md'])
		expect(manager.ownFiles.map((f) => f.path).sort()).toEqual(['a.md', 'b.md'])
		expect(progress).toContain('discover:0/2')
		expect(progress).toContain('scan:2/2')
	})

	it('gives validation every file it would scan, changed or not, with its text', async () => {
		const vault = fakeVault({ 'a.md': NOTE, 'b.md': 'plain' })
		const data = createParsedSettings({ ignored_file_globs: ['**/*.excalidraw.md'] })
		const files = [
			tfile('a.md', { mtime: 1, size: 1 }),
			tfile('b.md', { mtime: 2, size: 1 }),
			tfile('draw.excalidraw.md', { mtime: 3, size: 1 })
		]
		const hashes = { 'a.md': { hash: 'h', mtime: 1, size: 1, noteIds: [] } }
		const manager = new FileManager({} as never, data, files, hashes, [], { vault })

		const inputs = await manager.validationInputs()

		expect(inputs.map(({ path, text }) => ({ path, text }))).toEqual([
			{ path: 'a.md', text: NOTE },
			{ path: 'b.md', text: 'plain' }
		])
		expect(inputs[0].data.fields_dict).toEqual(data.fields_dict)
	})

	it('honours cancellation between read and scan passes', async () => {
		const vault = fakeVault({ 'a.md': NOTE })
		const data = createParsedSettings()
		const manager = new FileManager({} as never, data, [tfile('a.md', { mtime: 1, size: 1 })], {}, [], { vault })

		await expect(manager.initialiseFiles({ isCancelled: () => true })).rejects.toBeInstanceOf(ScanCancelledError)
		expect(manager.ownFiles).toEqual([])
	})

	it('does not fetch existing note IDs when nothing changed', async () => {
		const load = vi.fn(async () => [1])
		const data = createParsedSettings({ loadExistingIds: load })
		const manager = new FileManager(
			{} as never,
			data,
			[tfile('a.md', { mtime: 1, size: NOTE.length })],
			{ 'a.md': { hash: 'whatever', mtime: 1, size: NOTE.length, noteIds: [] } },
			[],
			{ vault: fakeVault({ 'a.md': NOTE }) }
		)

		await manager.initialiseFiles()

		expect(load).not.toHaveBeenCalled()
	})

	it('does not fetch existing note IDs when a touched file has identical content', async () => {
		const vault = fakeVault({ 'a.md': NOTE })
		const load = vi.fn(async () => [1])
		const probeManager = new FileManager(
			{} as never,
			createParsedSettings(),
			[tfile('a.md', { mtime: 1, size: 1 })],
			{},
			[],
			{
				vault
			}
		)
		await probeManager.initialiseFiles()
		const stored = probeManager.getHashes()
		const data = createParsedSettings({ loadExistingIds: load })
		const manager = new FileManager({} as never, data, [tfile('a.md', { mtime: 99, size: 1 })], stored, [], {
			vault
		})

		await manager.initialiseFiles()

		expect(manager.ownFiles).toEqual([])
		expect(load).not.toHaveBeenCalled()
	})

	it('fetches existing note IDs once, then uses them for orphan detection', async () => {
		const vault = fakeVault({ 'a.md': 'no notes here anymore\n', 'b.md': 'also none\n' })
		const load = vi.fn(async () => [7])
		const data = createParsedSettings({ delete_removed_notes: true, loadExistingIds: load })
		const manager = new FileManager(
			{} as never,
			data,
			[tfile('a.md', { mtime: 5, size: 1 }), tfile('b.md', { mtime: 5, size: 1 })],
			{ 'a.md': { hash: 'old', mtime: 1, size: 1, noteIds: [7] } },
			[],
			{ vault }
		)

		await manager.initialiseFiles()

		expect(load).toHaveBeenCalledTimes(1)
		expect(manager.orphanNoteIds).toEqual([7])
	})

	it('computes orphans from stored records without any Obsidian dependency', async () => {
		const vault = fakeVault({ 'a.md': 'no notes here anymore\n' })
		const data = createParsedSettings({ delete_removed_notes: true, EXISTING_IDS: new Set([7, 8]) })
		const manager = new FileManager(
			{} as never,
			data,
			[tfile('a.md', { mtime: 5, size: 1 })],
			{
				'a.md': { hash: 'old', mtime: 1, size: 1, noteIds: [7, 8] }
			},
			[],
			{ vault }
		)

		await manager.initialiseFiles()

		// Both IDs disappeared from the file and still exist in Anki -> orphans.
		expect(manager.orphanNoteIds.sort()).toEqual([7, 8])
		expect(manager.orphanFileById().get(7)).toBe('a.md')
	})

	it('never orphans IDs still present in the file text', async () => {
		const vault = fakeVault({ 'a.md': `${NOTE}<!--ID: 7-->\n` })
		const data = createParsedSettings({ delete_removed_notes: true, EXISTING_IDS: new Set([7]) })
		const manager = new FileManager(
			{} as never,
			data,
			[tfile('a.md', { mtime: 5, size: 1 })],
			{
				'a.md': { hash: 'old', mtime: 1, size: 1, noteIds: [7] }
			},
			[],
			{ vault }
		)

		await manager.initialiseFiles()

		expect(manager.orphanNoteIds).toEqual([])
	})

	it('routes the AnkiWeb failure notice through the injected port', async () => {
		const vault = fakeVault({})
		const notify = vi.fn()
		const data = createParsedSettings({ sync_to_ankiweb: true })
		const manager = new FileManager({} as never, data, [], {}, [], { vault, notices: { notify } })
		vi.spyOn(console, 'warn').mockImplementation(() => undefined)
		AnkiConnect.setTransport({
			invoke: async (action: string) => {
				if (action === 'sync') {
					throw new Error('AnkiWeb offline')
				}
				return []
			}
		})

		await manager.requests_2()

		expect(notify).toHaveBeenCalledWith(expect.stringContaining('AnkiWeb sync failed'))
	})
})

describe('ID write-back via vault.process', () => {
	async function runAdd(mutateDuringSync?: (vault: FakeVault) => void) {
		const vault = fakeVault({ 'a.md': NOTE })
		const data = createParsedSettings()
		const manager = new FileManager({} as never, data, [tfile('a.md', { mtime: 1, size: NOTE.length })], {}, [], {
			vault
		})
		await manager.initialiseFiles()
		const response = [
			{ error: null, result: [] },
			{ error: null, result: [{ error: null, result: [{ result: 123, error: null }] }] },
			{ error: null, result: [] },
			{ error: null, result: [] },
			{ error: null, result: [] },
			{ error: null, result: [] },
			{ error: null, result: [] }
		]
		AnkiConnect.setTransport({
			invoke: async (action: string) => {
				if (action === 'apiReflect') {
					return { scopes: ['actions'], actions: [] }
				}
				mutateDuringSync?.(vault)
				return response
			}
		})
		await manager.requests_1()
		return { vault, manager }
	}

	it('writes the new note ID when the file is unchanged since it was read', async () => {
		const { vault, manager } = await runAdd()

		expect(vault.modifies).toHaveLength(1)
		expect(vault.modifies[0].data).toContain('<!--ID: 123-->')
		expect(manager.scanIssues.filter((i) => i.kind === 'file-changed')).toEqual([])
	})

	it('keeps the user edit and reports file-changed when the file changed mid-sync', async () => {
		const edited = NOTE + 'user typed this during the sync\n'
		const { vault, manager } = await runAdd((v) => v.contents.set('a.md', edited))

		expect(vault.modifies).toEqual([{ path: 'a.md', data: edited }])
		expect(manager.scanIssues).toContainEqual(expect.objectContaining({ file: 'a.md', kind: 'file-changed' }))
	})
})

describe('VaultPort helpers', () => {
	it('exposes the parsed file data untouched (sanity for fake plumbing)', () => {
		const data: FileData = createParsedSettings() as FileData
		expect(data.vault_name).toBe('test-vault')
	})

	it('refreshes { mtime, size } in getHashes() on MD5 hit so the next scan skips reading disk', async () => {
		const vault = fakeVault({ 'a.md': NOTE })
		const hash = Md5.hashStr(NOTE)
		const stored = { 'a.md': { hash, mtime: 100, size: NOTE.length, noteIds: [42] } }
		const manager = new FileManager(
			{} as never,
			createParsedSettings(),
			[tfile('a.md', { mtime: 999, size: NOTE.length })],
			stored,
			[],
			{ vault }
		)
		await manager.initialiseFiles()

		expect(manager.ownFiles).toEqual([])
		expect(manager.hasRefreshedStats()).toBe(true)
		expect(manager.getHashes()['a.md']).toEqual({ hash, mtime: 999, size: NOTE.length, noteIds: [42] })
	})

	it('skips loadExistingIds for a pure-new file with no IDs and no stored noteIds', async () => {
		const load = vi.fn(async () => [1, 2])
		const manager = new FileManager(
			{} as never,
			createParsedSettings({ loadExistingIds: load }),
			[tfile('new.md', { mtime: 1, size: NOTE.length })],
			{},
			[],
			{ vault: fakeVault({ 'new.md': NOTE }) }
		)
		await manager.initialiseFiles()

		expect(manager.ownFiles).toHaveLength(1)
		expect(load).not.toHaveBeenCalled()
	})

	it('skips the empty requests_2 HTTP multi when no decks, tags, or models need follow-up', async () => {
		const invoke = vi.fn(async () => [])
		AnkiConnect.setTransport({ invoke })
		const manager = new FileManager({} as never, createParsedSettings(), [], {}, [], { vault: fakeVault({}) })

		await manager.requests_2()

		expect(invoke).not.toHaveBeenCalled()
	})
})
