import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import type { CachedMetadata, TFile } from 'obsidian'
import * as AnkiConnect from '../../src/anki'
import { FileManager, type VaultPort } from '../../src/files-manager'
import type { MediaRecords } from '../../src/media-records'
import type { ParsedSettings } from '../../src/interfaces/settings-interface'
import { getFileContentHash, type FileHashes } from '../../src/scan-optimizations'
import { createParsedSettings } from './anki-test-helpers'

/** What a scan must keep safe when Anki or the vault fails halfway: IDs, review history and user edits. */

type Params = Record<string, unknown>

function card(front: string, id?: number): string {
	return `START\nBasic\nFront: ${front}\nBack: a\n${id === undefined ? '' : `<!--ID: ${id}-->\n`}END\n\n`
}

function cards(count: number, prefix: string, firstId?: number): string {
	return Array.from({ length: count }, (_, i) =>
		card(`${prefix}${i}`, firstId === undefined ? undefined : firstId + i)
	).join('')
}

function range(count: number, first: number): number[] {
	return Array.from({ length: count }, (_, i) => first + i)
}

function idCount(text: string | undefined): number {
	return text?.match(/ID: \d+/g)?.length ?? 0
}

interface Options {
	settings?: Partial<ParsedSettings>
	existing?: number[]
	hashes?: FileHashes
	/** Paths this scan reads; every file when omitted. */
	scan?: string[]
	/** Runs before Anki answers; a returned Error is what the request fails with. */
	onRequest?: (action: string, params: Params) => Error | undefined
	onWrite?: (path: string) => void
	media?: { file: TFile; bytes: Uint8Array; inAnki: Uint8Array; records: MediaRecords }
}

async function harness(files: Record<string, string>, options: Options = {}) {
	const contents = new Map(Object.entries(files))
	const tfiles = new Map(
		[...contents].map(([path, text]) => [path, { path, stat: { mtime: 1, size: text.length } } as TFile])
	)
	let clock = 10
	const edit = (path: string, text: string): void => {
		contents.set(path, text)
		const file = tfiles.get(path)
		if (file) {
			file.stat.mtime = clock++
			file.stat.size = text.length
		}
	}
	const vault: VaultPort = {
		read: async (file) => contents.get(file.path) ?? '',
		readBinary: async () => new Uint8Array(options.media?.bytes ?? []).buffer,
		markdownFiles: () => [...tfiles.values()],
		process: async (file, fn) => {
			options.onWrite?.(file.path)
			const next = fn(contents.get(file.path) ?? '')
			edit(file.path, next)
			return next
		},
		getCache: (path) =>
			({
				embeds: Array.from((contents.get(path) ?? '').matchAll(/!\[\[(.*?)\]\]/g), (match) => ({
					original: match[0],
					link: match[1],
					displayText: match[1]
				}))
			}) as unknown as CachedMetadata,
		getFirstLinkpathDest: () => options.media?.file ?? null,
		getFullPath: (path) => '/abs/' + path,
		pathExists: (path) => tfiles.has(path) || path === options.media?.file.path
	}
	const manager = new FileManager(
		{} as never,
		createParsedSettings({ EXISTING_IDS: new Set(options.existing ?? []), ...options.settings }),
		(options.scan ?? [...tfiles.keys()]).map((path) => tfiles.get(path) as TFile),
		options.hashes ?? {},
		Object.keys(options.media?.records ?? {}),
		{ vault, notices: { notify: () => undefined } }
	)
	manager.mediaRecords = options.media?.records ?? {}

	const requests: Array<{ action: string; params: Params }> = []
	const created = new Set<number>()
	let nextId = 9000
	const answer = (action: string, params: Params): unknown => {
		requests.push({ action, params })
		switch (action) {
			case 'multi':
				return (params['actions'] as AnkiConnect.AnkiConnectRequest[]).map((request) => ({
					error: null,
					result: answer(request.action, request.params)
				}))
			case 'addNote':
				created.add(nextId)
				return nextId++
			case 'deleteNotes':
				;(params['notes'] as number[]).forEach((id) => created.delete(id))
				return null
			case 'apiReflect':
				return { scopes: ['actions'], actions: ['updateNote'] }
			case 'notesInfo':
				return (params['notes'] as number[]).map((noteId) => ({
					noteId,
					modelName: 'Basic',
					tags: ['leech'],
					fields: {},
					cards: [noteId * 10]
				}))
			case 'getMediaFilesNames':
				return ['i.png']
			case 'retrieveMediaFile':
				return Buffer.from(options.media?.inAnki ?? []).toString('base64')
			default:
				return []
		}
	}
	AnkiConnect.setTransport({
		invoke: async (action, params = {}) => {
			const failure = options.onRequest?.(action, params)
			if (failure) {
				throw failure
			}
			return answer(action, params)
		}
	})
	await manager.initialiseFiles()
	return { manager, contents, edit, requests, created }
}

function isUpdateChunk(action: string, params: Params): boolean {
	return action === 'multi' && (params['actions'] as AnkiConnect.AnkiConnectRequest[])[0]?.action === 'updateNote'
}

beforeEach(() => {
	for (const method of ['info', 'log', 'warn', 'error'] as const) {
		vi.spyOn(console, method).mockImplementation(() => undefined)
	}
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe('IDs of notes already created reach the Markdown', () => {
	it('when a deferred update chunk times out, without waiting on the later chunks', async () => {
		let sent = 0
		const h = await harness(
			{ 'new.md': cards(3, 'n'), 'old.md': cards(320, 'o', 100) },
			{
				existing: range(320, 100),
				onRequest: (action, params) => {
					if (!isUpdateChunk(action, params)) {
						return undefined
					}
					sent += 1
					return new Error('timed out')
				}
			}
		)

		await h.manager.requests_1()

		expect(idCount(h.contents.get('new.md'))).toBe(3)
		expect(h.created.size).toBe(3)
		expect(sent).toBe(1)
		expect(h.manager.scanIssues.filter((issue) => issue.kind === 'update-note')).toHaveLength(320)
		expect(h.manager.updatedNoteCount()).toBe(0)
		expect(Object.keys(h.manager.getHashes())).toEqual(['new.md'])
	})

	it('sends every deferred update when Anki answers', async () => {
		const h = await harness({ 'old.md': cards(320, 'o', 100) }, { existing: range(320, 100) })

		await h.manager.requests_1()

		expect(h.requests.filter(({ action }) => action === 'updateNote')).toHaveLength(320)
		expect(h.manager.updatedNoteCount()).toBe(320)
	})

	it('when another file cannot be written, rolling back only that file', async () => {
		const h = await harness(
			{ 'a.md': card('x'), 'b.md': card('y') },
			{
				onWrite: (path) => {
					if (path === 'a.md') {
						throw new Error('ENOENT')
					}
				}
			}
		)

		await h.manager.requests_1()

		expect(idCount(h.contents.get('b.md'))).toBe(1)
		expect(h.created.size).toBe(1)
		expect(h.manager.scanIssues).toEqual([
			{ file: 'a.md', kind: 'file-changed', error: expect.stringContaining('ENOENT') as string }
		])
		expect(Object.keys(h.manager.getHashes())).toEqual(['b.md'])
	})
})

it('does not take an edit made after its own ID write for that write', async () => {
	let edited = ''
	const h = await harness(
		{ 'a.md': card('x') },
		{
			settings: { sync_to_ankiweb: true },
			onRequest: (action) => {
				if (action === 'sync') {
					edited = h.contents.get('a.md') + card('late')
					h.edit('a.md', edited)
				}
				return undefined
			}
		}
	)

	await h.manager.requests_1()

	const record = h.manager.getHashes()['a.md']
	expect(record).toMatchObject({ mtime: 10 })
	expect(record).not.toMatchObject({ hash: getFileContentHash(edited) })
})

it('changes nothing in Anki when the read before the updates fails halfway', async () => {
	let reads = 0
	const h = await harness(
		{ 'a.md': cards(300, 'o', 100) },
		{
			existing: range(300, 100),
			onRequest: (action) => (action === 'notesInfo' && ++reads === 2 ? new Error('timed out') : undefined)
		}
	)

	await expect(h.manager.requests_1()).rejects.toThrow('timed out')

	expect(h.requests.some(({ action }) => action === 'multi' || action === 'updateNote')).toBe(false)
})

describe('a card moved to a file this scan does not read is not an orphan', () => {
	const settings = { delete_removed_notes: true }
	const hashes: FileHashes = { 'a.md': { hash: 'old', mtime: 0, size: 0, noteIds: [5] } }

	it.each([
		['below an unclosed fence', '```\nopen\n\n' + card('x', 5)],
		['inside a closed fence, where the parser still syncs it', '```\n' + card('x', 5) + '```\n']
	])('%s', async (_where, text) => {
		const h = await harness({ 'a.md': 'empty', 'b.md': text }, { existing: [5], scan: ['a.md'], settings, hashes })

		expect(h.manager.orphanNoteIds).toEqual([])
	})

	it('but an ID quoted in code inside another card still does not keep the note', async () => {
		const text = 'START\nBasic\nFront: how?\n```\n<!--ID: 5-->\n```\nBack: a\n<!--ID: 6-->\nEND\n'
		const h = await harness(
			{ 'a.md': 'empty', 'b.md': text },
			{ existing: [5, 6], scan: ['a.md'], settings, hashes }
		)

		expect(h.manager.orphanNoteIds).toEqual([5])
	})
})

describe('an image moved in the vault, when only one file is scanned', () => {
	const file = { path: 'new/i.png', stat: { mtime: 2, size: 1 } } as TFile
	const records = (): MediaRecords => ({ 'i.png': { path: 'old/i.png', hash: 'h', mtime: 1, size: 1 } })

	it('is recorded at its new path when Anki holds the same bytes', async () => {
		const bytes = new Uint8Array([1])
		const h = await harness(
			{ 'a.md': card('![[i.png]]', 5) },
			{ existing: [5], media: { file, bytes, inAnki: bytes, records: records() } }
		)

		await h.manager.requests_1()

		expect(h.manager.scanIssues).toEqual([])
		expect(h.manager.mediaRecords['i.png'].path).toBe('new/i.png')
	})

	it('is reported, not sent, when the bytes differ', async () => {
		const media = { file, bytes: new Uint8Array([1]), inAnki: new Uint8Array([2]), records: records() }
		const h = await harness({ 'a.md': card('![[i.png]]', 5) }, { existing: [5], media })

		await h.manager.requests_1()

		expect(h.manager.scanIssues.map((issue) => issue.kind)).toEqual(['media-differs'])
		expect(h.requests.some(({ action }) => action === 'storeMediaFile')).toBe(false)
	})
})
