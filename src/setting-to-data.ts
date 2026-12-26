import { PluginSettings, ParsedSettings, CompiledCustomRegexp } from './interfaces/settings-interface'
import { App } from 'obsidian'
import * as AnkiConnect from './anki'
import { ID_REGEXP_STR, TAG_REGEXP_STR } from './note'
import { escapeRegex } from './constants'

function nonEmptyToken(token: string | undefined): string | null {
	return typeof token === 'string' && token.trim() !== '' ? token : null
}

/** Precompile the 4 tag/ID variants for one custom note regexp (validating the base pattern first). */
export function compileCustomRegexp(regexpStr: string): CompiledCustomRegexp {
	try {
		new RegExp(regexpStr, 'gm')
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error), variants: [] }
	}
	const variants: CompiledCustomRegexp['variants'] = []
	for (const searchId of [true, false]) {
		for (const searchTags of [true, false]) {
			const idStr = searchId ? ID_REGEXP_STR : ''
			const tagStr = searchTags ? TAG_REGEXP_STR : ''
			try {
				variants.push({ searchId, searchTags, regexp: new RegExp(regexpStr + tagStr + idStr, 'gm') })
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error), variants: [] }
			}
		}
	}
	return { variants }
}

function compileCustomRegexps(customRegexps: Record<string, string>): Map<string, CompiledCustomRegexp> {
	const compiled = new Map<string, CompiledCustomRegexp>()
	for (const [noteType, regexpStr] of Object.entries(customRegexps)) {
		if (regexpStr) {
			compiled.set(noteType, compileCustomRegexp(regexpStr))
		}
	}
	return compiled
}

/**
 * Everything the scan pipeline needs, derived from stored settings plus the
 * live Anki note list. Built as a single object literal (no partial-cast
 * placeholder), so a missing field is a compile error instead of an
 * undefined at scan time.
 */
export async function settingToData(
	app: App,
	settings: PluginSettings,
	fields_dict: Record<string, string[]>
): Promise<ParsedSettings> {
	const frozenToken = nonEmptyToken(settings.Syntax['Frozen Fields Line'])
	const deckToken = nonEmptyToken(settings.Syntax['Target Deck Line'])
	const tagToken = nonEmptyToken(settings.Syntax['File Tags Line'])
	const beginToken = nonEmptyToken(settings.Syntax['Begin Note'])
	const endToken = nonEmptyToken(settings.Syntax['End Note'])
	const beginInlineToken = nonEmptyToken(settings.Syntax['Begin Inline Note'])
	const endInlineToken = nonEmptyToken(settings.Syntax['End Inline Note'])
	const deleteToken = nonEmptyToken(settings.Syntax['Delete Note Line'])

	return {
		// Some processing required
		vault_name: app.vault.getName(),
		fields_dict,
		custom_regexps: settings.CUSTOM_REGEXPS,
		compiled_custom_regexps: compileCustomRegexps(settings.CUSTOM_REGEXPS),
		file_link_fields: settings.FILE_LINK_FIELDS,
		context_fields: settings.CONTEXT_FIELDS,
		folder_decks: settings.FOLDER_DECKS,
		folder_tags: settings.FOLDER_TAGS,
		template: {
			deckName: settings.Defaults.Deck,
			modelName: '',
			fields: {},
			options: {
				allowDuplicate: true
			},
			tags: [settings.Defaults.Tag]
		},
		// Filled on demand by FileManager (see loadExistingIds): a scan with
		// no changed files must not enumerate the whole Anki collection.
		EXISTING_IDS: new Set<number>(),
		loadExistingIds: () => AnkiConnect.invoke<number[]>('findNotes', { query: '' }),

		// RegExp section (empty syntax markers compile to never-matching regexes so
		// a cleared Delete/Inline marker can never wipe notes or match every char).
		// Supports both LF (\n) and Windows CRLF (\r\n) line endings (ADR 0004).
		FROZEN_REGEXP: frozenToken
			? new RegExp(escapeRegex(frozenToken) + String.raw` - (.*?):\r?\n((?:[^\r\n][\r\n]?)+)`, 'g')
			: /(?!)/g,
		DECK_REGEXP: deckToken
			? new RegExp(String.raw`^` + escapeRegex(deckToken) + String.raw`(?:\r?\n|: )([^\r\n]*)`, 'm')
			: /(?!)/m,
		TAG_REGEXP: tagToken
			? new RegExp(String.raw`^` + escapeRegex(tagToken) + String.raw`(?:\r?\n|: )([^\r\n]*)`, 'm')
			: /(?!)/m,
		NOTE_REGEXP:
			beginToken && endToken
				? new RegExp(
						String.raw`^` +
							escapeRegex(beginToken) +
							String.raw`[ ]*\r?\n([\s\S]*?\r?\n)` +
							escapeRegex(endToken) +
							String.raw`[ ]*`,
						'gm'
					)
				: /(?!)/gm,
		INLINE_REGEXP:
			beginInlineToken && endInlineToken
				? new RegExp(escapeRegex(beginInlineToken) + String.raw`(.*?)` + escapeRegex(endInlineToken), 'g')
				: /(?!)/g,
		EMPTY_REGEXP: deleteToken ? new RegExp(escapeRegex(deleteToken) + ID_REGEXP_STR, 'g') : /(?!)/g,

		// Just a simple transfer
		curly_cloze: settings.Defaults.CurlyCloze,
		highlights_to_cloze: settings.Defaults['CurlyCloze - Highlights to Clozes'],
		add_file_link: settings.Defaults['Add File Link'],
		comment: settings.Defaults['ID Comments'],
		add_context: settings.Defaults['Add Context'],
		add_obs_tags: settings.Defaults['Add Obsidian Tags'],
		sync_to_ankiweb: settings.Defaults['Sync to AnkiWeb'] ?? false,
		delete_removed_notes: settings.Defaults['Delete Removed Notes'] ?? true,
		allow_note_type_changes: settings.Defaults['Allow Note Type Changes'] ?? false,
		ignored_file_globs: settings.IGNORED_FILE_GLOBS ?? []
	}
}
