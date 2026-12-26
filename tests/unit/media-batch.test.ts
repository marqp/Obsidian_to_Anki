import { describe, it, expect, vi, afterEach } from 'vitest'
import { TFile, type App } from 'obsidian'
import * as AnkiConnect from '../../src/anki'
import { FileManager } from '../../src/files-manager'
import { hashBytes } from '../../src/media-records'
import { createParsedSettings } from './anki-test-helpers'
import { clearNotices, createdNotices } from '../mocks/obsidian'
import type { AllFile } from '../../src/file'

afterEach(() => {
	vi.restoreAllMocks()
})

function encoded(text: string): ArrayBuffer {
	return new TextEncoder().encode(text).buffer as ArrayBuffer
}

/** Minimal ownFile: only the surfaces requests_1/parse_requests_1 touch. */
function scannedFile(path: string, media: string[]): AllFile {
	return {
		path,
		file: 'content',
		original_file: 'content',
		all_notes_to_add: [],
		notes_to_edit: [],
		notes_to_delete: [],
		parseIssues: [],
		formatter: { detectedMedia: new Set(media) },
		getAddNotes: () => AnkiConnect.multi([]),
		getNoteInfo: () => AnkiConnect.multi([]),
		getNoteUpdates: () => AnkiConnect.multi([]),
		getDeleteNotes: () => AnkiConnect.multi([]),
		getChangeDecks: () => AnkiConnect.multi([]),
		getUpdateTags: () => AnkiConnect.multi([]),
		writeIDs: () => undefined,
		removeEmpties: () => undefined
	} as unknown as AllFile
}

describe('requests_1 media batch', () => {
	function mediaManager(
		files: Array<{ path: string; media: string[] }>,
		dest: (link: string) => TFile | null,
		mediaResult: unknown[],
		preseeded: string[] = [],
		listMedia: () => string[] = () => preseeded,
		readBinary: () => Promise<ArrayBuffer> = async () => encoded('bytes')
	) {
		const vault = {
			read: async () => '',
			readBinary,
			markdownFiles: () => [],
			process: vi.fn(),
			getCache: () => ({}),
			getFirstLinkpathDest: (link: string) => dest(link),
			getFullPath: (path: string) => `/abs/${path}`
		}
		const manager = new FileManager({} as unknown as App, createParsedSettings(), [], {}, preseeded, { vault })
		manager.ownFiles = files.map((f) => scannedFile(f.path, f.media))
		// ownFiles is normally narrowed by initialiseFiles; drive the batch directly.
		manager.files = []
		const empty = { error: null, result: [] }
		const multiResponse = [empty, empty, empty, empty, empty, empty, { error: null, result: mediaResult }]
		const invokeMock = vi.fn(async (action: string, _params?: Record<string, unknown>): Promise<unknown> => {
			if (action === 'apiReflect') {
				return { scopes: ['actions'], actions: ['updateNote', 'updateNoteModel'] }
			}
			if (action === 'getMediaFilesNames') {
				return listMedia()
			}
			return multiResponse
		})
		AnkiConnect.setTransport({ invoke: invokeMock })
		return { manager, invokeMock }
	}

	function uploadedFilenames(invokeMock: ReturnType<typeof vi.fn>): Array<string | undefined> {
		const multiCalls = invokeMock.mock.calls.filter((call) => call[0] === 'multi')
		const nested = multiCalls.flatMap((call) => {
			const actions = (call[1] as { actions: AnkiConnect.AnkiConnectRequest[] }).actions
			return Array.isArray(actions) ? actions : []
		})
		const stored = nested.flatMap((request) => {
			const actions = request.params['actions']
			return Array.isArray(actions) ? actions : [request]
		}) as Array<{ action: string; params: { filename?: string } }>
		return stored.filter((request) => request.action === 'storeMediaFile').map((request) => request.params.filename)
	}

	function locatedFile(path: string): TFile {
		const dataFile = new TFile()
		dataFile.path = path
		return dataFile
	}

	it('uploads each unique link once across files in a single batch', async () => {
		const { manager, invokeMock } = mediaManager(
			[
				{ path: 'a.md', media: ['img.png'] },
				{ path: 'b.md', media: ['img.png', 'snd.mp3'] }
			],
			(link) => locatedFile(link),
			[]
		)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock).sort()).toEqual(['img.png', 'snd.mp3'])
		expect(manager.added_media_set.has('img.png')).toBe(true)
		expect(manager.added_media_set.has('snd.mp3')).toBe(true)
		expect(manager.scanIssues).toEqual([])
	})

	it('attributes a failed upload to its file and still completes', async () => {
		const { manager } = mediaManager(
			[
				{ path: 'a.md', media: ['img.png'] },
				{ path: 'b.md', media: ['img.png', 'snd.mp3'] }
			],
			(link) => locatedFile(link),
			[{ error: null }, { error: 'disk full' }]
		)
		vi.spyOn(console, 'error').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(manager.scanIssues).toEqual([{ file: 'b.md', kind: 'media', error: 'disk full' }])
		// Only the upload that worked stays marked, so the failed one is queued again.
		expect(manager.added_media_set.has('img.png')).toBe(true)
		expect(manager.added_media_set.has('snd.mp3')).toBe(false)
	})

	it('records what an upload sent, and only if it worked', async () => {
		const { manager } = mediaManager(
			[{ path: 'a.md', media: ['sent.png', 'failed.png'] }],
			(link) => {
				const file = locatedFile(`attachments/${link}`)
				file.stat = { ctime: 0, mtime: 7, size: 5 }
				return file
			},
			[{ error: null }, { error: 'disk full' }]
		)
		vi.spyOn(console, 'error').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(manager.mediaRecords).toEqual({
			'sent.png': { path: 'attachments/sent.png', hash: hashBytes(encoded('bytes')), mtime: 7, size: 5 }
		})
		expect(manager.mediaRecordsChanged).toBe(true)
	})

	it('still sends when the file cannot be read to record it', async () => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: ['img.png'] }],
			(link) => locatedFile(link),
			[{ error: null }],
			[],
			() => [],
			async () => {
				throw new Error('disk error')
			}
		)
		vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual(['img.png'])
		expect(manager.mediaRecords).toEqual({})
		expect(manager.scanIssues).toEqual([])
	})

	it('attributes a stray result with no matching upload to an empty file', async () => {
		const { manager } = mediaManager([{ path: 'a.md', media: ['img.png'] }], (link) => locatedFile(link), [
			{ error: null },
			{ error: 'stray entry' }
		])
		vi.spyOn(console, 'error').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(manager.scanIssues).toEqual([{ file: '', kind: 'media', error: 'stray entry' }])
	})

	it('records unlocatable media as an issue instead of only warning', async () => {
		const { manager } = mediaManager(
			[{ path: 'c.md', media: ['img.png', 'ghost.png'] }],
			(link) => (link === 'ghost.png' ? null : locatedFile(link)),
			[{ error: null }]
		)
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(manager.scanIssues).toEqual([
			{ file: 'c.md', kind: 'media-missing', error: "Couldn't locate media file ghost.png" }
		])
		// Legacy warn preserved alongside the structured issue.
		expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("Couldn't locate media file"))).toBe(true)
		expect(manager.added_media_set.has('img.png')).toBe(true)
		expect(manager.added_media_set.has('ghost.png')).toBe(false)
	})

	it('strips subfolders to basename while keeping the full upload path', async () => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: ['sub/img.png'] }],
			(link) => locatedFile(link),
			[{ error: null }]
		)

		await manager.requests_1()

		const multiCalls = invokeMock.mock.calls.filter((call) => call[0] === 'multi')
		const payloads = multiCalls.flatMap((call) => {
			const actions = (call[1] as { actions: AnkiConnect.AnkiConnectRequest[] }).actions
			return (Array.isArray(actions) ? actions : []).flatMap((request) => {
				const nested = request.params['actions']
				return Array.isArray(nested) ? nested : [request]
			})
		}) as Array<{ action: string; params: { filename?: string; path?: string } }>
		const uploads = payloads.filter((request) => request.action === 'storeMediaFile')
		expect(uploads).toHaveLength(1)
		expect(uploads[0].params.filename).toBe('img.png')
		expect(uploads[0].params.path).toBe('/abs/sub/img.png')
	})

	it('skips pre-seeded media from a warm cache', async () => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: ['old.png', 'new.png'] }],
			(link) => locatedFile(link),
			[{ error: null }],
			['old.png']
		)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual(['new.png'])
		expect(manager.added_media_set.has('old.png')).toBe(true)
		expect(manager.added_media_set.has('new.png')).toBe(true)
	})

	it('sends again a cached file that Anki no longer has', async () => {
		const { manager, invokeMock } = mediaManager(
			[
				{ path: 'a.md', media: ['gone.png', 'kept.png'] },
				{ path: 'b.md', media: ['gone.png'] }
			],
			(link) => locatedFile(link),
			[{ error: null }],
			['gone.png', 'kept.png'],
			() => ['kept.png']
		)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual(['gone.png'])
		expect(manager.scanIssues).toEqual([])
	})

	it.each([
		['case', 'Foto.PNG', 'foto.png'],
		['Unicode form', 'Pa\u0301gina.png', 'P\u00e1gina.png']
	])('finds a cached file that Anki holds in another %s', async (_label, link, listed) => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: [`sub/${link}`] }],
			(name) => locatedFile(name),
			[],
			[`sub/${link}`],
			() => [listed]
		)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual([])
	})

	it('reports a cached file that neither Anki nor the vault has', async () => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: ['ghost.png'] }],
			() => null,
			[],
			['ghost.png'],
			() => []
		)
		vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual([])
		expect(manager.scanIssues).toEqual([
			{ file: 'a.md', kind: 'media-missing', error: "Couldn't locate media file ghost.png" }
		])
	})

	it('trusts the cache when Anki cannot list its media', async () => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: ['old.png'] }],
			(link) => locatedFile(link),
			[],
			['old.png'],
			() => {
				throw new Error('unsupported action')
			}
		)
		vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual([])
		expect(manager.scanIssues).toEqual([])
	})

	it('does not list Anki media when no scanned file cites media', async () => {
		const { manager, invokeMock } = mediaManager([{ path: 'a.md', media: [] }], () => null, [])

		await manager.requests_1()

		expect(invokeMock.mock.calls.map((call) => call[0])).not.toContain('getMediaFilesNames')
	})

	it('refuses vault-to-vault basename collisions instead of overwriting silently (ADR 0002)', async () => {
		const { manager, invokeMock } = mediaManager(
			[
				{ path: 'a.md', media: ['folderA/fig.png'] },
				{ path: 'b.md', media: ['folderB/fig.png'] }
			],
			(link) => locatedFile(link),
			[{ error: null }]
		)

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual(['fig.png'])
		expect(manager.scanIssues).toContainEqual(
			expect.objectContaining({
				file: 'b.md',
				kind: 'media-collision',
				error: expect.stringContaining('folderB/fig.png')
			})
		)
	})

	it('refuses overwriting an unrecorded Anki file with different bytes and adopts matching bytes (ADR 0002)', async () => {
		const { manager, invokeMock } = mediaManager(
			[{ path: 'a.md', media: ['different.png', 'identical.png'] }],
			(link) => locatedFile(link),
			[],
			[],
			() => ['different.png', 'identical.png'],
			async () => encoded('vault-bytes')
		)
		const base = invokeMock.getMockImplementation()
		invokeMock.mockImplementation(async (action: string, params?: Record<string, unknown>) => {
			if (action === 'retrieveMediaFile') {
				return params?.['filename'] === 'identical.png'
					? Buffer.from('vault-bytes').toString('base64')
					: Buffer.from('anki-other-bytes').toString('base64')
			}
			return base?.(action)
		})

		await manager.requests_1()

		expect(uploadedFilenames(invokeMock)).toEqual([])
		expect(manager.added_media_set.has('identical.png')).toBe(true)
		expect(manager.mediaRecords['identical.png']?.hash).toBe(hashBytes(encoded('vault-bytes')))
		expect(manager.added_media_set.has('different.png')).toBe(false)
		expect(manager.scanIssues).toContainEqual(
			expect.objectContaining({ file: 'different.png', kind: 'media-differs' })
		)
	})

	it('prunes Media Records and Added Media for deleted vault files (ADR 0002)', () => {
		const { manager } = mediaManager([], () => null, [], ['kept.png', 'deleted.png'])
		;(manager as unknown as { vault: { pathExists: (p: string) => boolean } }).vault.pathExists = (p: string) =>
			p === 'kept.png'
		manager.mediaRecords = {
			'kept.png': { path: 'kept.png', hash: 'h1', mtime: 1, size: 1 },
			'deleted.png': { path: 'deleted.png', hash: 'h2', mtime: 1, size: 1 }
		}
		manager.pruneDeletedMedia()

		expect(Object.keys(manager.mediaRecords)).toEqual(['kept.png'])
		expect([...manager.added_media_set]).toEqual(['kept.png'])
		expect(manager.mediaRecordsChanged).toBe(true)
	})

	it('notifies on the legacy media-batch error', async () => {
		clearNotices()
		const { manager } = mediaManager([{ path: 'a.md', media: [] }], () => null, [{ error: 'old api' }])
		vi.spyOn(console, 'warn').mockImplementation(() => undefined)

		await manager.requests_1()

		expect(createdNotices.some((message) => message.includes('Please update AnkiConnect'))).toBe(true)
	})
})
