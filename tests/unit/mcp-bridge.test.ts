import { describe, it, expect, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import {
	EXPECTED_API_VERSION,
	INSTRUCTIONS,
	SERVER_INFO,
	TOOLS,
	createHandler,
	resolveBaseUrl,
	runStdio
} from '../../mcp/obsidian-anki-mcp.mjs'

const TOKEN = 'secret-token-secret-token-1'

interface Call {
	url: string
	init: RequestInit & { headers: Record<string, string> }
}

function fakeFetch(status: number, payload: unknown, calls: Call[] = []) {
	return vi.fn(async (url: string, init: Call['init']) => {
		calls.push({ url, init })
		return { ok: status >= 200 && status < 300, status, json: async () => payload }
	}) as unknown as typeof fetch
}

function handlerWith(fetchImpl: typeof fetch, env: Record<string, string> = { OBSIDIAN_ANKI_TOKEN: TOKEN }) {
	return createHandler({ env, fetchImpl })
}

async function callTool(handle: ReturnType<typeof createHandler>, name: string, args: unknown = {}) {
	const reply = (await handle({
		jsonrpc: '2.0',
		id: 1,
		method: 'tools/call',
		params: { name, arguments: args }
	})) as { result: { content: Array<{ text: string }>; isError: boolean } }
	return reply.result
}

describe('protocol', () => {
	const handle = handlerWith(fakeFetch(200, {}))

	it('negotiates a supported protocol version and advertises tools', async () => {
		const reply = (await handle({
			jsonrpc: '2.0',
			id: 0,
			method: 'initialize',
			params: { protocolVersion: '2024-11-05' }
		})) as { result: Record<string, unknown> }
		expect(reply.result).toEqual({
			protocolVersion: '2024-11-05',
			capabilities: { tools: {} },
			serverInfo: SERVER_INFO,
			instructions: INSTRUCTIONS
		})
	})

	it('falls back to the newest known version for an unknown client version', async () => {
		const reply = (await handle({
			jsonrpc: '2.0',
			id: 0,
			method: 'initialize',
			params: { protocolVersion: '1999-01-01' }
		})) as { result: { protocolVersion: string } }
		expect(reply.result.protocolVersion).toBe('2025-06-18')
	})

	it('answers ping and ignores notifications', async () => {
		expect(await handle({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
		expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined()
	})

	it('lists every tool without leaking the request builders', async () => {
		const reply = (await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' })) as {
			result: { tools: Array<Record<string, unknown>> }
		}
		expect(reply.result.tools.map((t) => t['name'])).toEqual(TOOLS.map((t: { name: string }) => t.name))
		expect(reply.result.tools.every((t) => !('request' in t) && 'inputSchema' in t)).toBe(true)
	})

	it('marks each tool read-only or not, in a way that matches what it does', async () => {
		const reply = (await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' })) as {
			result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean }; title: string }> }
		}
		const writers = reply.result.tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)
		expect(writers.sort()).toEqual([
			'anki_import_apply',
			'anki_occlusion_pull',
			'anki_scan_file',
			'anki_scan_files',
			'anki_scan_folder',
			'anki_scan_vault'
		])
		expect(reply.result.tools.every((t) => t.title.length > 0)).toBe(true)
	})

	it('offers output schemas only to clients that negotiated them', async () => {
		const list = async (protocolVersion: string) => {
			const fresh = handlerWith(fakeFetch(200, {}))
			await fresh({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion } })
			const reply = (await fresh({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as {
				result: { tools: Array<Record<string, unknown>> }
			}
			return reply.result.tools
		}
		expect((await list('2025-06-18')).every((t) => 'outputSchema' in t)).toBe(true)
		expect((await list('2025-03-26')).some((t) => 'outputSchema' in t)).toBe(false)
	})

	it('rejects unknown methods and malformed messages', async () => {
		expect(await handle({ jsonrpc: '2.0', id: 4, method: 'nope' })).toMatchObject({ error: { code: -32601 } })
		expect(await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} })).toMatchObject({
			error: { code: -32602 }
		})
		expect(await handle([] as never)).toMatchObject({ error: { code: -32600 } })
	})
})

describe('tool calls', () => {
	it('anki_status sends an authorised GET', async () => {
		const calls: Call[] = []
		const result = await callTool(
			handlerWith(fakeFetch(200, { apiVersion: EXPECTED_API_VERSION }, calls)),
			'anki_status'
		)
		expect(calls[0].url).toBe('http://127.0.0.1:27180/status')
		expect(calls[0].init.method).toBe('GET')
		expect(calls[0].init.headers['Authorization']).toBe(`Bearer ${TOKEN}`)
		expect(result.isError).toBe(false)
		expect(JSON.parse(result.content[0].text)).toEqual({ apiVersion: EXPECTED_API_VERSION })
	})

	it('warns when the loaded plugin is not the version this bridge expects', async () => {
		const result = await callTool(handlerWith(fakeFetch(200, { apiVersion: 1 })), 'anki_status')

		expect(JSON.parse(result.content[0].text).warning).toContain('reload')
	})

	it.each([
		['anki_validate', {}, '/validate', {}],
		['anki_validate', { path: 'a.md', content: 'x' }, '/validate', { path: 'a.md', content: 'x' }],
		['anki_search_notes', { query: 'tag:x', limit: 5 }, '/notes/search', { query: 'tag:x', limit: 5 }],
		['anki_get_notes', { ids: [1, 2] }, '/notes/get', { ids: [1, 2] }],
		['anki_study_overview', { deck: 'D' }, '/study/overview', { deck: 'D' }],
		['anki_difficult_cards', { minLapses: 8 }, '/study/difficult', { minLapses: 8 }],
		['anki_import_preview', { query: 'deck:A' }, '/import/preview', { query: 'deck:A' }],
		['anki_import_apply', { query: 'deck:A' }, '/import/apply', { query: 'deck:A' }],
		['anki_occlusion_pull', { noteIds: [1], apply: true }, '/occlusion/pull', { noteIds: [1], apply: true }]
	])('%s %j posts to its route', async (name, args, route, body) => {
		const calls: Call[] = []
		await callTool(handlerWith(fakeFetch(200, { issues: [] }, calls)), name, args)
		expect(calls[0].url).toBe(`http://127.0.0.1:27180${route}`)
		expect(calls[0].init.method).toBe('POST')
		expect(JSON.parse(calls[0].init.body as string)).toEqual(body)
	})

	it('anki_get_metadata sends a GET', async () => {
		const calls: Call[] = []
		await callTool(handlerWith(fakeFetch(200, { decks: [] }, calls)), 'anki_get_metadata')
		expect(calls[0].url).toBe('http://127.0.0.1:27180/metadata')
		expect(calls[0].init.method).toBe('GET')
	})

	it('returns the same data as compact text and as structured content', async () => {
		const payload = { outcome: 'completed', issues: [] }
		const result = (await callTool(handlerWith(fakeFetch(200, payload)), 'anki_scan_vault')) as unknown as {
			content: Array<{ text: string }>
			structuredContent: unknown
		}
		expect(result.content[0].text).toBe(JSON.stringify(payload))
		expect(result.structuredContent).toEqual(payload)
	})

	it('anki_scan_file forwards the path as JSON', async () => {
		const calls: Call[] = []
		await callTool(handlerWith(fakeFetch(200, { outcome: 'completed' }, calls)), 'anki_scan_file', {
			path: 'a/b.md'
		})
		expect(calls[0].url).toBe('http://127.0.0.1:27180/scan-file')
		expect(JSON.parse(calls[0].init.body as string)).toEqual({ path: 'a/b.md' })
		expect(calls[0].init.headers['Content-Type']).toBe('application/json')
	})

	it('anki_scan_folder and anki_scan_files post to their routes', async () => {
		const calls: Call[] = []
		const handle = handlerWith(fakeFetch(200, { outcome: 'completed' }, calls))
		await callTool(handle, 'anki_scan_folder', { path: 'Notes' })
		await callTool(handle, 'anki_scan_files', { paths: ['a.md', 'b.md'] })
		expect(calls.map((c) => c.url)).toEqual([
			'http://127.0.0.1:27180/scan-folder',
			'http://127.0.0.1:27180/scan-files'
		])
		expect(JSON.parse(calls[0].init.body as string)).toEqual({ path: 'Notes' })
		expect(JSON.parse(calls[1].init.body as string)).toEqual({ paths: ['a.md', 'b.md'] })
	})

	it('anki_dry_run omits the path for a whole-vault preview', async () => {
		const calls: Call[] = []
		const handle = handlerWith(fakeFetch(200, {}, calls))
		await callTool(handle, 'anki_dry_run')
		await callTool(handle, 'anki_dry_run', { path: 'x.md' })
		expect(JSON.parse(calls[0].init.body as string)).toEqual({})
		expect(JSON.parse(calls[1].init.body as string)).toEqual({ path: 'x.md' })
	})

	it('anki_dry_run passes everyFile on, alone or with a path', async () => {
		const calls: Call[] = []
		const handle = handlerWith(fakeFetch(200, {}, calls))
		await callTool(handle, 'anki_dry_run', { everyFile: true })
		await callTool(handle, 'anki_dry_run', { path: 'x.md', everyFile: true })
		expect(JSON.parse(calls[0].init.body as string)).toEqual({ everyFile: true })
		expect(JSON.parse(calls[1].init.body as string)).toEqual({ path: 'x.md', everyFile: true })
	})

	it('anki_dry_run passes includeDiff on, and leaves it out when not asked', async () => {
		const calls: Call[] = []
		const handle = handlerWith(fakeFetch(200, {}, calls))
		await callTool(handle, 'anki_dry_run', { path: 'x.md', includeDiff: true })
		await callTool(handle, 'anki_dry_run', { path: 'x.md' })
		expect(JSON.parse(calls[0].init.body as string)).toEqual({ path: 'x.md', includeDiff: true })
		expect(JSON.parse(calls[1].init.body as string)).toEqual({ path: 'x.md' })
	})

	it('anki_scan_vault posts to /scan and honours a custom URL', async () => {
		const calls: Call[] = []
		const env = { OBSIDIAN_ANKI_TOKEN: TOKEN, OBSIDIAN_ANKI_URL: 'http://localhost:9999' }
		await callTool(handlerWith(fakeFetch(200, {}, calls), env), 'anki_scan_vault')
		expect(calls[0].url).toBe('http://localhost:9999/scan')
	})

	it('trims a huge dry-run change list and says how much was omitted', async () => {
		const adds = Array.from({ length: 250 }, () => ({ kind: 'add' }))
		const changes = [...adds, { kind: 'update' }, { kind: 'delete' }, { kind: 'convert' }]
		const result = await callTool(handlerWith(fakeFetch(200, { details: { decks: [], changes } })), 'anki_dry_run')
		const { details } = JSON.parse(result.content[0].text)
		expect(details.changes).toHaveLength(200)
		expect(details.changesOmitted).toBe(53)
		expect(details.changesByKind).toEqual({ add: 250, update: 1, delete: 1, convert: 1 })
		// A cut must never hide the changes that destroy something.
		expect(details.changes.slice(0, 3).map((c: { kind: string }) => c.kind)).toEqual([
			'delete',
			'convert',
			'update'
		])
	})

	it('keeps errors when warnings alone would fill the cut', async () => {
		const warnings = Array.from({ length: 250 }, () => ({ kind: 'literal-field-label', severity: 'warning' }))
		const issues = [...warnings, { kind: 'unterminated-block', severity: 'error' }]
		const result = await callTool(handlerWith(fakeFetch(200, { issues })), 'anki_validate')
		const body = JSON.parse(result.content[0].text)
		expect(body.issues[0].severity).toBe('error')
		expect(body.issues).toHaveLength(200)
	})

	it('adds a count by kind to a short change list and leaves out the omitted count', async () => {
		const changes = [{ kind: 'add' }, { kind: 'add' }]
		const result = await callTool(handlerWith(fakeFetch(200, { details: { changes } })), 'anki_dry_run')
		const { details } = JSON.parse(result.content[0].text)
		expect(details.changesByKind).toEqual({ add: 2 })
		expect(details).not.toHaveProperty('changesOmitted')
	})

	it('trims a huge issue list and keeps the counts', async () => {
		const issues = [
			...Array.from({ length: 250 }, () => ({ kind: 'literal-field-label' })),
			{ kind: 'stale-note-id' }
		]
		const result = await callTool(handlerWith(fakeFetch(200, { issues })), 'anki_validate')
		const body = JSON.parse(result.content[0].text)
		expect(body.issues).toHaveLength(200)
		expect(body.issuesOmitted).toBe(51)
		expect(body.issuesByKind).toEqual({ 'literal-field-label': 250, 'stale-note-id': 1 })
	})

	it('reports an unknown tool as a tool error', async () => {
		const result = await callTool(handlerWith(fakeFetch(200, {})), 'nope')
		expect(result.isError).toBe(true)
	})
})

describe('failure handling', () => {
	it('requires the token and never calls the network without it', async () => {
		const fetchImpl = fakeFetch(200, {})
		const result = await callTool(handlerWith(fetchImpl, {}), 'anki_status')
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toContain('OBSIDIAN_ANKI_TOKEN')
		expect(fetchImpl).not.toHaveBeenCalled()
	})

	it('refuses a non-loopback URL so the token cannot leak', async () => {
		const fetchImpl = fakeFetch(200, {})
		const env = { OBSIDIAN_ANKI_TOKEN: TOKEN, OBSIDIAN_ANKI_URL: 'http://evil.example.com:27180' }
		const result = await callTool(handlerWith(fetchImpl, env), 'anki_status')
		expect(result.isError).toBe(true)
		expect(fetchImpl).not.toHaveBeenCalled()
		expect(() => resolveBaseUrl('https://127.0.0.1:1')).toThrow()
	})

	it.each([
		[401, {}, 'rejected the token'],
		[409, {}, 'already running'],
		[503, { message: 'Anki is closed.' }, 'Anki is not ready'],
		[404, { error: 'Not a file in this vault: x.md' }, 'x.md'],
		[500, { error: 'boom' }, 'boom']
	])('explains HTTP %i', async (status, payload, expected) => {
		const result = await callTool(handlerWith(fakeFetch(status, payload)), 'anki_scan_vault')
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toContain(expected)
	})

	it('explains an unreachable plugin', async () => {
		const fetchImpl = vi
			.fn()
			.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
		const result = await callTool(handlerWith(fetchImpl as never), 'anki_status')
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toContain('Local API')
		expect(result.content[0].text).toContain('ECONNREFUSED')
	})

	it('says the plugin is out of date when it does not know the route', async () => {
		const result = await callTool(
			handlerWith(fakeFetch(404, { error: 'Unknown route /notes/search.' })),
			'anki_search_notes',
			{ query: 'x' }
		)
		expect(result.isError).toBe(true)
		expect(result.content[0].text).toContain('reload')
	})

	it('explains a timeout', async () => {
		const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
		const result = await callTool(handlerWith(vi.fn().mockRejectedValue(timeout) as never), 'anki_status')
		expect(result.content[0].text).toContain('Timed out')
	})

	it('survives a non-JSON error body', async () => {
		const fetchImpl = vi.fn(async () => ({
			ok: false,
			status: 502,
			json: async () => {
				throw new Error('not json')
			}
		}))
		const result = await callTool(handlerWith(fetchImpl as never), 'anki_status')
		expect(result.content[0].text).toContain('502')
	})

	it('fails closed on non-JSON 200 OK responses and falls back to default URL on empty OBSIDIAN_ANKI_URL', async () => {
		const fetchImpl = vi.fn(async () => ({
			ok: true,
			status: 200,
			json: async () => {
				throw new Error('unexpected token <')
			}
		}))
		const res = await callTool(handlerWith(fetchImpl as never), 'anki_status')
		expect(res.isError).toBe(true)
		expect(res.content[0].text).toContain('non-JSON')
		expect(resolveBaseUrl('')).toBe('http://127.0.0.1:27180')
	})

	it('uses redirect:error, omits structuredContent on 2024-11-05, and ignores non-string method safely', async () => {
		const calls: Call[] = []
		const handle = handlerWith(
			fakeFetch(200, { apiVersion: EXPECTED_API_VERSION, anki: { status: 'ready' } }, calls)
		)
		await handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
		const reply = (await handle({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'anki_status', arguments: {} }
		})) as { result: Record<string, unknown> }
		expect(calls[0].init.redirect).toBe('error')
		expect('structuredContent' in reply.result).toBe(false)

		const badMethod = (await handle({ jsonrpc: '2.0', id: 2, method: 123 as never })) as {
			error: { code: number }
		}
		expect(badMethod.error.code).toBe(-32600)
	})

	it('aborts an in-flight tool call on notifications/cancelled', async () => {
		let capturedSignal: AbortSignal | undefined
		const fetchImpl = vi.fn(
			(_url: string, init: RequestInit) =>
				new Promise((_resolve, reject) => {
					capturedSignal = init.signal ?? undefined
					init.signal?.addEventListener('abort', () =>
						reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
					)
				})
		)
		const handle = handlerWith(fetchImpl as never)
		const pending = handle({
			jsonrpc: '2.0',
			id: 42,
			method: 'tools/call',
			params: { name: 'anki_status', arguments: {} }
		})
		await Promise.resolve()
		await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } })
		const reply = (await pending) as { result: { isError: boolean; content: Array<{ text: string }> } }
		expect(capturedSignal?.aborted).toBe(true)
		expect(reply.result.isError).toBe(true)
		expect(reply.result.content[0].text).toContain('cancelled')
	})
})

describe('stdio transport', () => {
	it('answers newline-delimited requests, skips notifications and reports parse errors', async () => {
		const input = new PassThrough()
		const output = new PassThrough()
		runStdio(handlerWith(fakeFetch(200, {})), input as never, output as never)
		const received = new Promise<string[]>((resolve) => {
			let data = ''
			output.on('data', (chunk) => {
				data += chunk
				const lines = data.split('\n').filter(Boolean)
				if (lines.length === 2) {
					resolve(lines)
				}
			})
		})
		input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
		input.write('{"jsonrpc":"2.0","id":7,"method":"ping"}\n')
		input.write('this is not json\n')
		const lines = await received
		const replies = lines.map((l) => JSON.parse(l))
		expect(replies).toContainEqual({ jsonrpc: '2.0', id: 7, result: {} })
		expect(replies).toContainEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
		input.end()
	})

	it('answers a handler that throws with an internal error, and never answers a notification', async () => {
		const input = new PassThrough()
		const output = new PassThrough()
		const failing = vi.fn(async () => {
			throw new Error('handler exploded')
		})
		runStdio(failing as never, input as never, output as never)
		const reply = new Promise<string>((resolve) => output.once('data', (chunk) => resolve(String(chunk))))
		input.write('{"jsonrpc":"2.0","method":"notifications/test"}\n')
		input.write('{"jsonrpc":"2.0","id":42,"method":"tools/call"}\n')
		expect(JSON.parse(await reply)).toEqual({
			jsonrpc: '2.0',
			id: 42,
			error: { code: -32603, message: 'handler exploded' }
		})
		input.end()
	})

	it('answers a batch that makes the handler throw', async () => {
		const input = new PassThrough()
		const output = new PassThrough()
		const failing = vi.fn(async () => {
			throw new Error('handler exploded')
		})
		runStdio(failing as never, input as never, output as never)
		const reply = new Promise<string>((resolve) => output.once('data', (chunk) => resolve(String(chunk))))
		input.write('[]\n')
		expect(JSON.parse(await reply)).toMatchObject({ id: null, error: { code: -32603 } })
		input.end()
	})
})
