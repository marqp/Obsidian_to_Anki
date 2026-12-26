import { PluginSettingTab, Setting, Notice, TFolder, AbstractInputSuggest, type App } from 'obsidian'
import * as AnkiConnect from './anki'
import { describeConnectionFailure, probeAnkiStatus } from './anki-launch'
import { DEFAULTS_META } from './defaults-meta'
import type MyPlugin from '../main'

/**
 * True when the path resolves to a folder in the open vault.
 * Blank input is never a valid scan directory. Pure vault lookup, no side
 * effects — unit-testable via the App mock.
 */
export function isExistingFolder(app: App, dirPath: string): boolean {
	if (dirPath.trim() === '') {
		return false
	}
	return app.vault.getAbstractFileByPath(dirPath) instanceof TFolder
}

/**
 * Validation for custom-regexp table cells: empty means "disabled" and must
 * pass; anything else must compile. Returns an error message or null.
 */
export function regexpError(value: string): string | null {
	if (value.trim() === '') {
		return null
	}
	try {
		new RegExp(value)
		return null
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

/** Case-insensitive folder-path filter for the folder-rule picker. */
export function filterFolderPaths(paths: string[], query: string): string[] {
	const needle = query.trim().toLowerCase()
	if (needle === '') {
		return paths
	}
	return paths.filter((path) => path.toLowerCase().includes(needle))
}

/** Applies the red-border/error-title treatment shared by inline validations. */
function applyValidationStyle(el: HTMLElement, message: string | null): void {
	if (message === null) {
		el.style.borderColor = ''
		el.title = ''
	} else {
		el.style.borderColor = 'var(--text-error)'
		el.title = message
	}
}

/**
 * Native folder picker (no custom CSS): attach to a text input to get
 * type-ahead over the vault's folders.
 *
 * AbstractInputSuggest only exists in Obsidian >= 1.4.10 while this plugin
 * declares minAppVersion 0.9.20, so the subclass is built lazily behind a
 * runtime check: on older apps the input simply has no suggestions instead
 * of failing at module load.
 */
function createFolderSuggest(
	app: App,
	inputEl: HTMLInputElement,
	folders: () => string[]
): { onSelect: (cb: (value: string) => void) => void; close: () => void } | null {
	if (typeof AbstractInputSuggest !== 'function') {
		return null
	}
	class Impl extends AbstractInputSuggest<string> {
		getSuggestions(query: string): string[] {
			return filterFolderPaths(folders(), query)
		}

		renderSuggestion(value: string, el: HTMLElement): void {
			el.setText(value)
		}
	}
	return new Impl(app, inputEl)
}

const defaultDescs: Record<string, string> = Object.fromEntries(
	DEFAULTS_META.map((meta) => [meta.key, meta.description])
)

export const DEFAULT_IGNORED_FILE_GLOBS = ['**/*.excalidraw.md']

export type SettingsTabId = 'general' | 'notes' | 'folders' | 'actions'

const SETTINGS_TABS: Array<{ id: SettingsTabId; label: string }> = [
	{ id: 'general', label: 'General' },
	{ id: 'notes', label: 'Notes' },
	{ id: 'folders', label: 'Folders' },
	{ id: 'actions', label: 'Actions' }
]

export class SettingsTab extends PluginSettingTab {
	declare plugin: MyPlugin
	activeTab: SettingsTabId = 'general'
	private fieldsDictRequest?: Promise<Record<string, string[]> | null>

	/**
	 * A table-cell Setting replaces the cell element itself: the shared
	 * styling tail every row builder used to hand-roll.
	 */
	private styleRowSetting(setting: Setting, cell: HTMLElement): void {
		setting.settingEl = cell
		setting.infoEl.remove()
		setting.controlEl.className += ' anki-center'
	}

	/** Text input inside a settings-table cell, saving on every change. */
	private bindTextRow(cell: HTMLElement, initial: string, onValue: (value: string) => void): void {
		const setting = new Setting(cell).addText((text) =>
			text.setValue(initial).onChange((value) => {
				onValue(value)
				this.plugin.scheduleSave()
			})
		)
		this.styleRowSetting(setting, cell)
	}

	/**
	 * Fields dictionary for one note type, fetching from Anki when missing.
	 * Deduplicates concurrent requests so opening Settings never fires a
	 * thundering herd of modelFieldNames calls across 2*N dropdowns.
	 */
	private async ensureFieldNames(noteType: string): Promise<string[] | null> {
		const plugin = this.plugin
		if (plugin.fields_dict[noteType]) {
			return plugin.fields_dict[noteType]
		}
		if (!this.fieldsDictRequest) {
			this.fieldsDictRequest = (async () => {
				plugin.fields_dict = await plugin.loadFieldsDict()
				if (plugin.note_types.some((type) => !plugin.fields_dict[type])) {
					new Notice('Need to connect to Anki to generate fields dictionary...')
					try {
						plugin.fields_dict = await plugin.generateFieldsDict()
						await plugin.saveAllData()
						new Notice('Fields dictionary successfully generated!')
					} catch (_e) {
						new Notice(await describeConnectionFailure())
						return null
					}
				}
				return plugin.fields_dict
			})().finally(() => {
				this.fieldsDictRequest = undefined
			})
		}
		const dict = await this.fieldsDictRequest
		return dict?.[noteType] ?? null
	}

	private setupFieldDropdown(
		noteType: string,
		cell: HTMLElement,
		section: Record<string, string>,
		onValue: (value: string) => void
	): void {
		const setting = new Setting(cell).addDropdown(async (dropdown) => {
			const fieldNames = await this.ensureFieldNames(noteType)
			if (!fieldNames) {
				return
			}
			dropdown.addOption('', '(None)')
			for (const field of fieldNames) {
				dropdown.addOption(field, field)
			}
			const stored = Object.prototype.hasOwnProperty.call(section, noteType) ? section[noteType] : ''
			dropdown.setValue(stored && fieldNames.includes(stored) ? stored : '')
			dropdown.onChange((value) => {
				onValue(value)
				this.plugin.scheduleSave()
			})
		})
		this.styleRowSetting(setting, cell)
	}

	setup_custom_regexp(note_type: string, row_cells: HTMLCollection) {
		const plugin = this.plugin
		const regexp_section = plugin.settings['CUSTOM_REGEXPS']
		const cell = row_cells[1] as HTMLElement
		const initial = Object.prototype.hasOwnProperty.call(regexp_section, note_type) ? regexp_section[note_type] : ''
		const setting = new Setting(cell).addText((text) => {
			const mark = (value: string): void => {
				const error = regexpError(value)
				applyValidationStyle(text.inputEl, error === null ? null : `Invalid regular expression: ${error}`)
			}
			text.setValue(initial).onChange((value) => {
				plugin.settings['CUSTOM_REGEXPS'][note_type] = value
				plugin.scheduleSave()
				mark(value)
			})
			mark(initial)
		})
		this.styleRowSetting(setting, cell)
	}

	setup_link_field(note_type: string, row_cells: HTMLCollection) {
		this.setupFieldDropdown(
			note_type,
			row_cells[2] as HTMLElement,
			this.plugin.settings.FILE_LINK_FIELDS,
			(value) => {
				if (value) {
					this.plugin.settings.FILE_LINK_FIELDS[note_type] = value
				} else {
					delete this.plugin.settings.FILE_LINK_FIELDS[note_type]
				}
			}
		)
	}

	setup_context_field(note_type: string, row_cells: HTMLCollection) {
		this.setupFieldDropdown(
			note_type,
			row_cells[3] as HTMLElement,
			this.plugin.settings.CONTEXT_FIELDS,
			(value) => {
				if (value) {
					this.plugin.settings.CONTEXT_FIELDS[note_type] = value
				} else {
					delete this.plugin.settings.CONTEXT_FIELDS[note_type]
				}
			}
		)
	}

	setup_note_table(parent: HTMLElement) {
		const plugin = this.plugin
		parent.createEl('h3', { text: 'Note type settings' })
		const table_scroll = parent.createEl('div', { cls: 'o2a-table-scroll' })
		const note_type_table = table_scroll.createEl('table', { cls: 'anki-settings-table' })
		const head = note_type_table.createTHead()
		const header_row = head.insertRow()
		for (const header of ['Note Type', 'Custom Regexp', 'File Link Field', 'Context Field']) {
			const th = document.createElement('th')
			th.appendChild(document.createTextNode(header))
			header_row.appendChild(th)
		}
		const main_body = note_type_table.createTBody()
		// Shape is guaranteed by loadSettings migration; this path only renders.
		for (const note_type of plugin.note_types) {
			const row = main_body.insertRow()

			row.insertCell()
			row.insertCell()
			row.insertCell()
			row.insertCell()

			const row_cells = row.children

			row_cells[0].textContent = note_type
			this.setup_custom_regexp(note_type, row_cells)
			this.setup_link_field(note_type, row_cells)
			this.setup_context_field(note_type, row_cells)
		}
	}

	setup_syntax(parent: HTMLElement) {
		const plugin = this.plugin
		parent.createEl('h3', { text: 'Syntax Settings' })
		for (const key of Object.keys(plugin.settings['Syntax'])) {
			const initial = plugin.settings['Syntax'][key] ?? ''
			new Setting(parent).setName(key).addText((text) => {
				const mark = (value: string): boolean => {
					const empty = value.trim() === ''
					applyValidationStyle(text.inputEl, empty ? 'Syntax marker cannot be empty.' : null)
					return !empty
				}
				text.setValue(initial).onChange((value) => {
					if (!mark(value)) {
						return
					}
					plugin.settings['Syntax'][key] = value
					plugin.scheduleSave()
				})
				mark(initial)
			})
		}
	}

	setup_defaults(parent: HTMLElement) {
		const plugin = this.plugin
		parent.createEl('h3', { text: 'Defaults' })

		new Setting(parent)
			.setName('Scan Directories')
			.setDesc(
				defaultDescs['Scan Directories'] +
					' Invalid paths are highlighted and ignored at scan time (the scan continues with the valid ones).'
			)
			.addTextArea((text) => {
				// Read-only fallback: loadSettings migration guarantees the array,
				// but a hand-edited data.json must not crash the render.
				const storedDirs = plugin.settings.Defaults['Scan Directories'] ?? []
				const mark = (dirs: string[]): void => {
					const invalid = dirs.filter((dir) => !isExistingFolder(plugin.app, dir))
					applyValidationStyle(
						text.inputEl,
						invalid.length > 0 ? `Not a folder in this vault: ${invalid.join(', ')}` : null
					)
				}
				text.setValue(storedDirs.join('\n'))
					.setPlaceholder('path/to/folder1\npath/to/folder2')
					.onChange((value) => {
						const scanDirs = value
							.split('\n')
							.map((dir) => dir.trim())
							.filter((dir) => dir !== '')
						plugin.settings.Defaults['Scan Directories'] = scanDirs
						plugin.scheduleSave()
						mark(scanDirs)
					})
				mark(storedDirs)
				text.inputEl.rows = 5
				text.inputEl.cols = 30
			})

		for (const key of Object.keys(plugin.settings['Defaults'])) {
			// To account for removal of regex setting
			if (key === 'Regex' || key === 'Scan Directories') {
				continue
			}
			const defaultValue = plugin.settings['Defaults'][key]
			if (key === 'Local API Port' && typeof defaultValue === 'number') {
				// A port is not a 0-360 slider: free text with range validation.
				new Setting(parent)
					.setName(key)
					.setDesc(defaultDescs[key])
					.addText((text) =>
						text.setValue(String(defaultValue)).onChange((value) => {
							const port = Number(value)
							const valid = Number.isInteger(port) && port >= 1024 && port <= 65535
							applyValidationStyle(
								text.inputEl,
								valid ? null : 'Enter a whole number from 1024 to 65535.'
							)
							if (valid) {
								plugin.settings['Defaults'][key] = port
								plugin.scheduleSave()
								plugin.scheduleApiRestart()
							}
						})
					)
			} else if (typeof defaultValue === 'string') {
				new Setting(parent)
					.setName(key)
					.setDesc(defaultDescs[key])
					.addText((text) =>
						text.setValue(defaultValue).onChange((value) => {
							plugin.settings['Defaults'][key] = value
							plugin.scheduleSave()
							if (key === 'Local API Token') {
								plugin.scheduleApiRestart(() => {
									const current = plugin.settings.Defaults['Local API Token']
									if (typeof current === 'string' && current !== value) {
										text.setValue(current)
									}
								})
							}
						})
					)
			} else if (typeof defaultValue === 'boolean') {
				new Setting(parent)
					.setName(key)
					.setDesc(defaultDescs[key])
					.addToggle((toggle) =>
						toggle.setValue(defaultValue).onChange((value) => {
							plugin.settings['Defaults'][key] = value
							plugin.scheduleSave()
							if (key === 'Local API') {
								// Re-render afterwards: enabling generates the token.
								void plugin.restartApiServer().then(() => this.setup_display())
							}
						})
					)
			} else if (typeof defaultValue === 'number') {
				new Setting(parent)
					.setName(key)
					.setDesc(defaultDescs[key])
					.addSlider((slider) => {
						slider
							.setValue(defaultValue)
							.setLimits(0, 360, 5)
							.setDynamicTooltip()
							.onChange(async (value) => {
								plugin.settings['Defaults'][key] = value
								plugin.scheduleSave()
								plugin.startSchedule()
							})
					})
			}
		}
	}

	get_folders(): TFolder[] {
		const app = this.app
		const folder_list: TFolder[] = [app.vault.getRoot()]
		for (const folder of folder_list) {
			const filtered_list: TFolder[] =
				folder && folder.children
					? (folder.children.filter((element) => element.hasOwnProperty('children')) as TFolder[])
					: []
			folder_list.push(...filtered_list)
		}
		return folder_list.slice(1) //Removes initial vault folder
	}

	setup_folder_deck(folderPath: string, row_cells: HTMLCollection) {
		this.bindTextRow(row_cells[1] as HTMLElement, this.plugin.settings.FOLDER_DECKS[folderPath] || '', (value) => {
			if (value.trim()) {
				this.plugin.settings.FOLDER_DECKS[folderPath] = value.trim()
			} else {
				delete this.plugin.settings.FOLDER_DECKS[folderPath]
			}
		})
	}

	setup_folder_tag(folderPath: string, row_cells: HTMLCollection) {
		this.bindTextRow(row_cells[2] as HTMLElement, this.plugin.settings.FOLDER_TAGS[folderPath] || '', (value) => {
			if (value.trim()) {
				this.plugin.settings.FOLDER_TAGS[folderPath] = value.trim()
			} else {
				delete this.plugin.settings.FOLDER_TAGS[folderPath]
			}
		})
	}

	setup_folder_table(parent: HTMLElement) {
		const plugin = this.plugin
		parent.createEl('h3', { text: 'Folder settings' })

		// Shape (including empty-string pruning) is guaranteed by loadSettings
		// migration; this path only renders.
		const configuredPaths = Array.from(
			new Set([...Object.keys(plugin.settings.FOLDER_DECKS), ...Object.keys(plugin.settings.FOLDER_TAGS)])
		).sort()
		const configuredSet = new Set(configuredPaths)

		const allFolders = this.get_folders()
		const availableFolders = allFolders
			.map((f) => f.path)
			.filter((p) => !configuredSet.has(p))
			.sort()

		if (availableFolders.length > 0) {
			let selectedFolderToAdd = ''
			const add_rule = new Setting(parent)
				.setName('Add folder rule')
				.setDesc('Map a vault folder to a specific target Anki deck or tags. Start typing to search folders.')
			add_rule
				.addText((text) => {
					text.setPlaceholder('folder/path')
					const suggest = createFolderSuggest(plugin.app, text.inputEl, () => availableFolders)
					suggest?.onSelect((value) => {
						selectedFolderToAdd = value
						text.setValue(value)
						suggest.close()
						applyValidationStyle(text.inputEl, null)
					})
					text.onChange((value) => {
						selectedFolderToAdd = value.trim()
						const invalid = selectedFolderToAdd !== '' && !isExistingFolder(plugin.app, selectedFolderToAdd)
						applyValidationStyle(
							text.inputEl,
							invalid ? `Not a folder in this vault: ${selectedFolderToAdd}` : null
						)
					})
				})
				.addButton((button) => {
					button
						.setButtonText('Add')
						.setClass('mod-cta')
						.onClick(async () => {
							if (selectedFolderToAdd === '' || !isExistingFolder(plugin.app, selectedFolderToAdd)) {
								new Notice('Pick a folder in this vault first.')
								return
							}
							if (configuredPaths.includes(selectedFolderToAdd)) {
								new Notice('That folder already has a rule.')
								return
							}
							plugin.settings.FOLDER_DECKS[selectedFolderToAdd] = ''
							await plugin.saveAllData()
							this.setup_display()
						})
				})
		}

		const table_scroll = parent.createEl('div', { cls: 'o2a-table-scroll' })
		const folder_table = table_scroll.createEl('table', { cls: 'anki-settings-table' })
		const head = folder_table.createTHead()
		const header_row = head.insertRow()
		for (const header of ['Folder', 'Folder Deck', 'Folder Tags', 'Action']) {
			const th = document.createElement('th')
			th.appendChild(document.createTextNode(header))
			header_row.appendChild(th)
		}
		const main_body = folder_table.createTBody()

		if (configuredPaths.length === 0) {
			const emptyRow = main_body.insertRow()
			const cell = emptyRow.insertCell()
			cell.colSpan = 4
			cell.style.textAlign = 'center'
			cell.style.padding = '10px'
			cell.textContent = "No folder rules configured yet. Use 'Add folder rule' above to add one."
			return
		}

		for (const folderPath of configuredPaths) {
			const row = main_body.insertRow()

			row.insertCell()
			row.insertCell()
			row.insertCell()
			row.insertCell()

			const row_cells = row.children

			row_cells[0].textContent = folderPath
			this.setup_folder_deck(folderPath, row_cells)
			this.setup_folder_tag(folderPath, row_cells)

			const removeSetting = new Setting(row_cells[3] as HTMLElement).addButton((button) => {
				button.setButtonText('Remove').onClick(async () => {
					delete plugin.settings.FOLDER_DECKS[folderPath]
					delete plugin.settings.FOLDER_TAGS[folderPath]
					await plugin.saveAllData()
					this.setup_display()
				})
			})
			removeSetting.settingEl = row_cells[3] as HTMLElement
			removeSetting.infoEl.remove()
			removeSetting.controlEl.className += ' anki-center'
		}
	}

	setup_buttons(parent: HTMLElement) {
		const plugin = this.plugin
		parent.createEl('h3', { text: 'Actions' })
		new Setting(parent)
			.setName('Regenerate Note Type Table')
			.setDesc('Connect to Anki to regenerate the table with new note types, or get rid of deleted note types.')
			.addButton((button) => {
				button
					.setButtonText('Regenerate')
					.setClass('mod-cta')
					.onClick(async () => {
						new Notice('Need to connect to Anki to update note types...')
						try {
							plugin.note_types = await AnkiConnect.invoke('modelNames')
							// Always refresh fields_dict so renamed types and added/removed fields stay in sync.
							plugin.fields_dict = await plugin.generateFieldsDict()
							plugin.regenerateSettingsRegexps()
							await plugin.saveAllData()
							this.setup_display()
							new Notice('Note types updated!')
						} catch (_e) {
							new Notice(await describeConnectionFailure())
						}
					})
			})
		new Setting(parent)
			.setName('Test AnkiConnect Connection')
			.setDesc('Check that Anki is reachable and report whether it requires an API key.')
			.addButton((button) => {
				button
					.setButtonText('Test')
					.setClass('mod-cta')
					.onClick(async () => {
						new Notice('Testing connection to Anki...')
						const probe = await probeAnkiStatus()
						new Notice(probe.message)
					})
			})
		new Setting(parent)
			.setName('Clear Media Cache')
			.setDesc(
				`Clear the cached list of media filenames that have been added to Anki.

			The plugin will skip over adding a media file if it's added a file with the same name before and Anki still has it. Clearing also forgets what was sent, so scans stop resending changed files until each one is sent or compared again.`
			)
			.addButton((button) => {
				button
					.setButtonText('Clear')
					.setClass('mod-cta')
					.onClick(async () => {
						plugin.added_media = []
						plugin.media_records = {}
						await plugin.saveAllData()
						new Notice('Media Cache cleared successfully!')
					})
			})
		new Setting(parent)
			.setName('Clear File Hash Cache')
			.setDesc(
				`Clear the cached dictionary of file hashes that the plugin has scanned before.

			The plugin will skip over a file if the file path and the hash is unaltered.`
			)
			.addButton((button) => {
				button
					.setButtonText('Clear')
					.setClass('mod-cta')
					.onClick(async () => {
						plugin.file_hashes = {}
						await plugin.saveAllData()
						new Notice('File Hash Cache cleared successfully!')
					})
			})
	}
	setup_ignore_files(parent: HTMLElement) {
		const plugin = this.plugin
		parent.createEl('h3', { text: 'Ignored File Settings' })
		// Read-only fallback like the Scan Directories textarea above.
		const storedGlobs = plugin.settings.IGNORED_FILE_GLOBS ?? DEFAULT_IGNORED_FILE_GLOBS
		const descriptionFragment = document.createDocumentFragment()
		descriptionFragment.createEl('span', {
			text: 'Glob patterns for files to ignore. You can add multiple patterns. One per line. Have a look at the '
		})
		descriptionFragment.createEl('a', {
			text: 'README.md',
			href: 'https://github.com/marqp/Obsidian_to_Anki?tab=readme-ov-file#features'
		})
		descriptionFragment.createEl('span', { text: ' for more information, examples and further resources.' })

		new Setting(parent)
			.setName('Patterns to ignore')
			.setDesc(descriptionFragment)
			.addTextArea((text) => {
				text.setValue(storedGlobs.join('\n'))
					.setPlaceholder("Examples: '**/*.excalidraw.md', 'Templates/**'")
					.onChange((value) => {
						let ignoreLines = value.split('\n')
						ignoreLines = ignoreLines.filter((e) => e.trim() != '') //filter out empty lines and blank lines
						plugin.settings.IGNORED_FILE_GLOBS = ignoreLines

						plugin.scheduleSave()
					})
				text.inputEl.rows = 10
				text.inputEl.cols = 30
			})
	}

	setup_display() {
		const { containerEl } = this

		containerEl.empty()
		containerEl.createEl('h2', { text: 'Obsidian_to_Anki settings (marqp fork)', cls: 'o2a-title' })
		containerEl.createEl('a', {
			text: 'For more information check the wiki',
			href: 'https://github.com/marqp/Obsidian_to_Anki/tree/master/docs'
		})
		const tab_bar = containerEl.createEl('div', { cls: 'o2a-tabs' })
		const panels = new Map<SettingsTabId, HTMLElement>()
		const buttons = new Map<SettingsTabId, HTMLElement>()
		const rendered = new Set<SettingsTabId>()

		for (const tab of SETTINGS_TABS) {
			panels.set(tab.id, containerEl.createEl('div', { cls: 'o2a-tab-panel' }))
		}

		const renderPanel = (id: SettingsTabId): void => {
			if (rendered.has(id)) {
				return
			}
			const panel = panels.get(id)
			if (!panel) {
				throw new Error(`Unknown settings tab: ${id}`)
			}
			rendered.add(id)
			if (id === 'general') {
				this.setup_defaults(panel)
			} else if (id === 'notes') {
				this.setup_note_table(panel)
				this.setup_syntax(panel)
				if (this.plugin.note_types.length === 0) {
					void this.loadNoteTypes(panel)
				}
			} else if (id === 'folders') {
				this.setup_folder_table(panel)
				this.setup_ignore_files(panel)
			} else if (id === 'actions') {
				this.setup_buttons(panel)
			}
		}

		const activateTab = (id: SettingsTabId): void => {
			this.activeTab = id
			renderPanel(id)
			for (const [tabId, panel] of panels) {
				panel.style.display = tabId === id ? '' : 'none'
			}
			for (const [tabId, button] of buttons) {
				button.setAttr('aria-selected', String(tabId === id))
				if (tabId === id) {
					button.addClass('o2a-tab-active')
				} else {
					button.removeClass('o2a-tab-active')
				}
			}
		}

		for (const tab of SETTINGS_TABS) {
			const button = tab_bar.createEl('button', { cls: 'o2a-tab', text: tab.label })
			buttons.set(tab.id, button)
			button.addEventListener('click', () => activateTab(tab.id))
		}
		activateTab(this.activeTab)
	}

	/** First run with Anki closed left the table empty: fill it in if Anki answers now. */
	private async loadNoteTypes(panel: HTMLElement): Promise<void> {
		await this.plugin.ensureNoteTypes()
		if (this.plugin.note_types.length > 0 && panel.isConnected && this.activeTab === 'notes') {
			this.setup_display()
		}
	}

	async display() {
		this.setup_display()
	}
}
