const ANKI_PORT: number = 8765

import { requestUrl } from 'obsidian'
import { AnkiConnectNote } from './interfaces/note-interface'

export class AnkiConnectError extends Error {
	constructor(
		public action: string,
		public ankiError: string
	) {
		super(`AnkiConnect [${action}]: ${ankiError}`)
		this.name = 'AnkiConnectError'
	}
}

export interface AnkiTransport {
	readonly hasApiKey?: boolean
	invoke(action: string, params?: Record<string, unknown>): Promise<unknown>
}

/** Upper bound for a single AnkiConnect round-trip (previously unbounded). */
export const REQUEST_TIMEOUT_MS = 30_000

/**
 * Race a transport promise against a timeout. Renderer-safe (globalThis
 * timers, no Node imports) so both transports share it. The timer is always
 * cleared; slow-but-finite bulk multis on huge vaults stay well under it.
 */
export function withRequestTimeout<T>(
	promise: Promise<T>,
	action: string,
	ms = REQUEST_TIMEOUT_MS,
	onTimeout?: () => void
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<T>((_, reject) => {
		timer = setTimeout(() => {
			onTimeout?.()
			reject(new Error(`AnkiConnect request timed out after ${ms}ms: ${action}`))
		}, ms)
	})
	return Promise.race([promise, timeout]).finally(() => {
		if (timer !== undefined) {
			clearTimeout(timer)
		}
	})
}

/**
 * Reject non-object AnkiConnect bodies (proxy HTML, empty resets) instead of
 * silently returning undefined. Plain {} stays lenient (legacy + test mock).
 */
export function assertResponseShape(action: string, data: unknown): void {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) {
		throw new AnkiConnectError(action, 'malformed response from AnkiConnect')
	}
}

export function buildPayload(action: string, params: Record<string, unknown>, apiKey = ''): Record<string, unknown> {
	if (apiKey) {
		return { action, version: 6, params, key: apiKey }
	}
	return { action, version: 6, params }
}

export interface PermissionResult {
	permission: string
	requireApiKey?: boolean
	requireApikey?: boolean
	version?: number
}

export function requiresApiKey(result: PermissionResult): boolean {
	return result.requireApiKey ?? result.requireApikey ?? false
}

export function connectionMessage(result: PermissionResult, hasKey: boolean): { ok: boolean; message: string } {
	if (result.permission !== 'granted') {
		return { ok: false, message: 'Anki denied permission. Check the AnkiConnect webCorsOriginList.' }
	}
	if (requiresApiKey(result) && !hasKey) {
		return {
			ok: false,
			message: 'AnkiConnect requires an API key. Set it in the plugin settings (Anki API Key).'
		}
	}
	const version = result.version ?? 'unknown'
	return { ok: true, message: `Connected to AnkiConnect (version ${version}).` }
}

export class ObsidianRequestUrlTransport implements AnkiTransport {
	constructor(
		private port: number = ANKI_PORT,
		private apiKey = ''
	) {}

	get hasApiKey(): boolean {
		return this.apiKey.length > 0
	}

	async invoke(action: string, params: Record<string, unknown> = {}): Promise<unknown> {
		try {
			const res = await withRequestTimeout(
				requestUrl({
					url: 'http://127.0.0.1:' + this.port.toString(),
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(buildPayload(action, params, this.apiKey))
				}),
				action
			)
			const data = res.json
			assertResponseShape(action, data)
			if (data.error) {
				throw new AnkiConnectError(action, data.error)
			}
			return data.result
		} catch (e) {
			if (e instanceof AnkiConnectError) throw e
			throw new Error(`Failed to connect to Anki: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
		}
	}
}

export class FetchTransport implements AnkiTransport {
	constructor(
		private port: number = ANKI_PORT,
		private apiKey = ''
	) {}

	get hasApiKey(): boolean {
		return this.apiKey.length > 0
	}

	async invoke(action: string, params: Record<string, unknown> = {}): Promise<unknown> {
		try {
			const controller = typeof AbortController === 'function' ? new AbortController() : undefined
			const data = await withRequestTimeout(
				(async () => {
					const res = await fetch('http://127.0.0.1:' + this.port.toString(), {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(buildPayload(action, params, this.apiKey)),
						...(controller ? { signal: controller.signal } : {})
					})
					if (res.ok === false) {
						throw new Error(`Unexpected HTTP status ${res.status}`)
					}
					return await res.json()
				})(),
				action,
				REQUEST_TIMEOUT_MS,
				() => controller?.abort()
			)
			assertResponseShape(action, data)
			if (data.error) {
				throw new AnkiConnectError(action, data.error)
			}
			return data.result
		} catch (e) {
			if (e instanceof AnkiConnectError) throw e
			throw new Error(`Failed to connect to Anki: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
		}
	}
}

let activeTransport: AnkiTransport = new ObsidianRequestUrlTransport()

export function setTransport(transport: AnkiTransport): void {
	activeTransport = transport
}

/** True when the active transport sends an AnkiConnect API key. */
export function hasConfiguredApiKey(): boolean {
	return activeTransport.hasApiKey === true
}

export interface AnkiConnectRequest {
	action: string
	version: 6
	params: Record<string, unknown>
}

/**
 * Waits between attempts while Anki holds its collection, about 15 s in all.
 * An AnkiWeb sync holds it for around 2 s, and a scan that syncs starts one.
 */
const COLLECTION_BUSY_WAITS_MS = [250, 500, 1000, 1000, 2000, 2000, 4000, 4000]

function isCollectionBusy(error: unknown): error is AnkiConnectError {
	return error instanceof AnkiConnectError && error.ankiError.includes('Collection lifecycle operation is active')
}

/**
 * Sends one AnkiConnect request. While Anki holds its collection it refuses the
 * whole request, including every action of a `multi`, so nothing has run and
 * sending it again cannot apply anything twice.
 */
export async function invoke<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
	for (const wait of COLLECTION_BUSY_WAITS_MS) {
		try {
			return (await activeTransport.invoke(action, params)) as T
		} catch (error) {
			if (!isCollectionBusy(error)) {
				throw error
			}
		}
		await new Promise((resolve) => setTimeout(resolve, wait))
	}
	try {
		return (await activeTransport.invoke(action, params)) as T
	} catch (error) {
		if (isCollectionBusy(error)) {
			throw new AnkiConnectError(
				action,
				'Anki is busy with its collection, probably syncing. Try again in a moment.'
			)
		}
		throw error
	}
}

export function parse<T>(response: { error: string | null; result: T }): T {
	// Helper function for parsing the result of a multi
	if (response.error) {
		throw new AnkiConnectError('parse', response.error)
	}
	return response.result
}

// All the rest of these functions only return request objects as opposed to actually carrying out the action. For efficiency!

function request(action: string, params: Record<string, unknown> = {}): AnkiConnectRequest {
	return { action, version: 6, params }
}

export function multi(actions: AnkiConnectRequest[]): AnkiConnectRequest {
	return request('multi', { actions: actions })
}

export function addNote(note: AnkiConnectNote): AnkiConnectRequest {
	return request('addNote', { note: note })
}

export function createDeck(deck: string): AnkiConnectRequest {
	return request('createDeck', { deck: deck })
}

export function deleteNotes(note_ids: number[]): AnkiConnectRequest {
	return request('deleteNotes', { notes: note_ids })
}

export function updateNoteFields(id: number, fields: Record<string, string>): AnkiConnectRequest {
	return request('updateNoteFields', {
		note: {
			id: id,
			fields: fields
		}
	})
}

export function notesInfo(note_ids: number[]): AnkiConnectRequest {
	return request('notesInfo', {
		notes: note_ids
	})
}

export function changeDeck(card_ids: number[], deck: string): AnkiConnectRequest {
	return request('changeDeck', {
		cards: card_ids,
		deck: deck
	})
}

export function updateNoteTags(note_id: number, tags: string[]): AnkiConnectRequest {
	return request('updateNoteTags', {
		note: note_id,
		tags: tags
	})
}

export function getTags(): AnkiConnectRequest {
	return request('getTags')
}

export function requestPermission(): AnkiConnectRequest {
	return request('requestPermission')
}

export function sync(): AnkiConnectRequest {
	return request('sync')
}

export function guiBrowse(query: string): AnkiConnectRequest {
	return request('guiBrowse', { query })
}

export function guiEditNote(noteId: number): AnkiConnectRequest {
	return request('guiEditNote', { note: noteId })
}

export function updateNote(id: number, fields: Record<string, string>, tags: string[]): AnkiConnectRequest {
	return request('updateNote', { note: { id, fields, tags } })
}

export function updateNoteModel(
	id: number,
	modelName: string,
	fields: Record<string, string>,
	tags: string[]
): AnkiConnectRequest {
	return request('updateNoteModel', { note: { id, modelName, fields, tags } })
}

export interface ApiReflectResult {
	scopes: string[]
	actions?: string[]
}

/**
 * Ask the running AnkiConnect which of the given actions it supports.
 *
 * Late actions such as `updateNote` shipped without bumping the frozen API
 * version (still 6), so `version` cannot gate them. `apiReflect` reports the
 * action list of the live daemon. Any failure degrades to the empty set,
 * which routes callers onto the legacy, always-supported code paths.
 */
export async function detectSupportedActions(actions: string[]): Promise<Set<string>> {
	try {
		const result = await invoke<ApiReflectResult>('apiReflect', { scopes: ['actions'], actions })
		return new Set(Array.isArray(result.actions) ? result.actions : [])
	} catch (_e) {
		return new Set()
	}
}

export function storeMediaFile(filename: string, data: string): AnkiConnectRequest {
	return request('storeMediaFile', {
		filename: filename,
		data: data
	})
}

export function storeMediaFileByPath(filename: string, path: string): AnkiConnectRequest {
	return request('storeMediaFile', {
		filename: filename,
		path: path
	})
}
