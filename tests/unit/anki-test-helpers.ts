import { vi } from 'vitest'
import * as AnkiConnect from '../../src/anki'
import { FileManager } from '../../src/files-manager'
import { AllFile } from '../../src/file'
import { createFileData } from '../../src/scan-optimizations'
import { ID_REGEXP_STR } from '../../src/note'
import { escapeRegex } from '../../src/constants'
import type { ParsedSettings } from '../../src/interfaces/settings-interface'
import type { App, CachedMetadata } from 'obsidian'

export function createParsedSettings(overrides: Partial<ParsedSettings> = {}): ParsedSettings {
	return {
		fields_dict: { Basic: ['Front', 'Back'], Cloze: ['Text'] },
		custom_regexps: {},
		file_link_fields: {},
		context_fields: {},
		template: {
			deckName: 'Default',
			modelName: '',
			fields: {},
			options: { allowDuplicate: true },
			tags: ['Obsidian_to_Anki']
		},
		EXISTING_IDS: new Set<number>(),
		vault_name: 'test-vault',
		FROZEN_REGEXP: /FROZEN/g,
		DECK_REGEXP: new RegExp(String.raw`^` + escapeRegex('TARGET DECK') + String.raw`(?:\n|: )(.*)`, 'm'),
		TAG_REGEXP: new RegExp(String.raw`^` + escapeRegex('FILE TAGS') + String.raw`(?:\n|: )(.*)`, 'm'),
		NOTE_REGEXP: new RegExp(
			String.raw`^` +
				escapeRegex('START') +
				String.raw`[ ]*\n([\s\S]*?\n)` +
				escapeRegex('END') +
				String.raw`[ ]*`,
			'gm'
		),
		INLINE_REGEXP: new RegExp(escapeRegex('STARTI') + String.raw`(.*?)` + escapeRegex('ENDI'), 'g'),
		EMPTY_REGEXP: new RegExp(escapeRegex('DELETE') + ID_REGEXP_STR, 'g'),
		curly_cloze: false,
		highlights_to_cloze: false,
		comment: true,
		add_context: false,
		add_obs_tags: false,
		add_file_link: false,
		folder_decks: {},
		folder_tags: {},
		ignored_file_globs: [],
		sync_to_ankiweb: false,
		delete_removed_notes: false,
		allow_note_type_changes: false,
		...overrides
	}
}

export function createTestFile(data: ParsedSettings): AllFile {
	const file = new AllFile('', 'note.md', '', createFileData(data, 'Default', ['fileTag']), {} as CachedMetadata)
	file.global_tags = 'fileTag'
	file.notes_to_edit = [
		{
			identifier: 55,
			note: {
				deckName: 'Default',
				modelName: 'Cloze',
				fields: { Text: 'cloze content' },
				options: { allowDuplicate: true },
				tags: ['noteTag']
			}
		}
	]
	return file
}

export interface ManagerOptions {
	supportedActions: string[]
	allowNoteTypeChanges?: boolean
	localModelName?: string
	ankiModelName?: string
	/** Tags that Anki's search finds on the note. */
	ankiStatusTags?: string[]
}

export function createManager(options: ManagerOptions) {
	const parsed = createParsedSettings({ allow_note_type_changes: options.allowNoteTypeChanges ?? false })
	const app = {
		vault: { getName: () => 'vault', process: vi.fn(), adapter: { getFullPath: (p: string) => p } },
		metadataCache: { getFirstLinkpathDest: () => null }
	} as unknown as App
	const manager = new FileManager(app, parsed, [], {}, [])
	const file = createTestFile(parsed)
	file.notes_to_edit[0].note.modelName = options.localModelName ?? 'Cloze'
	manager.ownFiles = [file]

	const noteInfo = {
		noteId: 55,
		modelName: options.ankiModelName ?? 'Cloze',
		tags: ['noteTag', ...(options.ankiStatusTags ?? [])],
		fields: {},
		cards: [777]
	}
	const multiResponse = [
		{ error: null, result: [] },
		{ error: null, result: [{ error: null, result: [] }] },
		{ error: null, result: [{ error: null, result: [noteInfo] }] },
		{ error: null, result: ['noteTag'] },
		{ error: null, result: [{ error: null, result: [] }] },
		{ error: null, result: [null] },
		{ error: null, result: [] }
	]
	const invokeMock = vi.fn(async (action: string, params?: Record<string, unknown>) => {
		if (action === 'apiReflect') {
			return { scopes: ['actions'], actions: options.supportedActions }
		}
		if (action === 'notesInfo') {
			return [noteInfo]
		}
		if (action === 'cardsInfo') {
			return [{ cardId: 777, deckName: 'Default' }]
		}
		if (action === 'findNotes') {
			const tag = String(params?.['query']).replace('tag:', '')
			return (options.ankiStatusTags ?? []).includes(tag) ? [55] : []
		}
		return multiResponse
	})
	// setTransport is the seam that also intercepts anki.ts-internal calls
	// (detectSupportedActions calls invoke() locally, not via the namespace).
	AnkiConnect.setTransport({ invoke: invokeMock })
	return { manager, invokeMock }
}

function multiCalls(
	invokeMock: ReturnType<typeof vi.fn>
): Array<[string, { actions: AnkiConnect.AnkiConnectRequest[] }]> {
	return invokeMock.mock.calls.filter(([action]) => action === 'multi') as Array<
		[string, { actions: AnkiConnect.AnkiConnectRequest[] }]
	>
}

export function mainMultiActions(invokeMock: ReturnType<typeof vi.fn>): AnkiConnect.AnkiConnectRequest[] {
	return multiCalls(invokeMock)[0][1].actions
}

export function requests2Payload(invokeMock: ReturnType<typeof vi.fn>): string {
	const second = multiCalls(invokeMock)[1]
	return second ? JSON.stringify(second[1]) : ''
}
