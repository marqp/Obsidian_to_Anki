import { describe, it, expect, vi } from 'vitest'
import { SettingsTab } from '../../src/settings'
import { App } from '../mocks/obsidian'

describe('SettingsTab Folder Table Optimizations', () => {
	function createMockPlugin(initialDecks: Record<string, string> = {}, initialTags: Record<string, string> = {}) {
		return {
			app: new App(),
			settings: {
				FOLDER_DECKS: { ...initialDecks },
				FOLDER_TAGS: { ...initialTags },
				CUSTOM_REGEXPS: {},
				FILE_LINK_FIELDS: {},
				CONTEXT_FIELDS: {},
				Syntax: {},
				Defaults: {},
				IGNORED_FILE_GLOBS: []
			},
			saveAllData: vi.fn().mockResolvedValue(undefined),
			scheduleSave: vi.fn(),
			loadFieldsDict: vi.fn().mockResolvedValue({}),
			generateFieldsDict: vi.fn().mockResolvedValue({}),
			note_types: [],
			fields_dict: {},
			added_media: [],
			file_hashes: {}
		} as any
	}

	it('setup_folder_deck trims values, schedules save, and deletes key when empty', () => {
		const plugin = createMockPlugin({ Math: 'ExistingDeck' }, {})
		const tab = new SettingsTab(plugin.app, plugin)

		const deckCell: Record<string, unknown> = { className: '', remove: vi.fn() }
		const mockCells = [{}, deckCell, {}] as unknown as HTMLCollection

		tab.setup_folder_deck('Math', mockCells)
		const setting = deckCell['__lastSetting'] as { textOnChange: (v: string) => void }
		expect(setting).toBeDefined()

		setting.textOnChange('  NewDeck  ')
		expect(plugin.settings.FOLDER_DECKS['Math']).toBe('NewDeck')
		expect(plugin.scheduleSave).toHaveBeenCalledTimes(1)

		setting.textOnChange('   ')
		expect(plugin.settings.FOLDER_DECKS['Math']).toBeUndefined()
		expect(plugin.scheduleSave).toHaveBeenCalledTimes(2)
	})

	it('setup_folder_tag trims values, schedules save, and deletes key when empty', () => {
		const plugin = createMockPlugin({}, { History: 'HistTag' })
		const tab = new SettingsTab(plugin.app, plugin)

		const tagCell: Record<string, unknown> = { className: '', remove: vi.fn() }
		const mockCells = [{}, {}, tagCell] as unknown as HTMLCollection

		tab.setup_folder_tag('History', mockCells)
		const setting = tagCell['__lastSetting'] as { textOnChange: (v: string) => void }
		expect(setting).toBeDefined()

		setting.textOnChange('  tag1 tag2  ')
		expect(plugin.settings.FOLDER_TAGS['History']).toBe('tag1 tag2')
		expect(plugin.scheduleSave).toHaveBeenCalledTimes(1)

		setting.textOnChange('')
		expect(plugin.settings.FOLDER_TAGS['History']).toBeUndefined()
		expect(plugin.scheduleSave).toHaveBeenCalledTimes(2)
	})

	it('renders note types and folder paths with textContent (never innerHTML)', () => {
		const payload = '<img src=x onerror=alert(1)>'
		const plugin = createMockPlugin({ [payload]: 'Deck' }, {})
		plugin.note_types = [payload]
		plugin.fields_dict = { [payload]: ['Front'] }
		const tab = new SettingsTab(plugin.app, plugin)
		tab.get_folders = () => []

		tab.setup_display()
		// Tabs render lazily on first visit: switch to Notes and Folders to populate both tables.
		const containerChildren = tab.containerEl.children as unknown as Array<Record<string, unknown>>
		const tabBar = containerChildren.find((c) => c['cls'] === 'o2a-tabs')
		const tabButtons = (tabBar?.['children'] as Array<Record<string, unknown>>) ?? []
		;(tabButtons.find((b) => b['textContent'] === 'Notes')?.['click'] as () => void)()
		;(tabButtons.find((b) => b['textContent'] === 'Folders')?.['click'] as () => void)()

		const collectCells = (nodes: Array<Record<string, unknown>>): Array<Record<string, unknown>> => {
			const out: Array<Record<string, unknown>> = []
			for (const node of nodes) {
				if (node['tag'] === 'td') {
					out.push(node)
				}
				out.push(...collectCells((node['children'] as Array<Record<string, unknown>>) ?? []))
			}
			return out
		}
		const cells = collectCells(containerChildren)
		const matching = cells.filter((c) => c['textContent'] === payload)
		expect(matching.length).toBeGreaterThanOrEqual(2)
		for (const cell of cells) {
			expect(cell['innerHTML']).toBe('')
		}
	})

	it('refuses to save blank Syntax markers and keeps the previous value', () => {
		const plugin = createMockPlugin()
		plugin.settings.Syntax = { 'Delete Note Line': 'DELETE' }
		const tab = new SettingsTab(plugin.app, plugin)
		const panel = tab.containerEl.createEl('div') as unknown as HTMLElement

		tab.setup_syntax(panel)
		const setting = (
			panel as unknown as { __lastSetting: { textOnChange: (v: string) => void; inputEl: { title: string } } }
		).__lastSetting
		setting.textOnChange('   ')
		expect(plugin.settings.Syntax['Delete Note Line']).toBe('DELETE')
		expect(setting.inputEl.title).toMatch(/empty/i)
		expect(plugin.scheduleSave).not.toHaveBeenCalled()

		setting.textOnChange('REMOVE')
		expect(plugin.settings.Syntax['Delete Note Line']).toBe('REMOVE')
		expect(setting.inputEl.title).toBe('')
		expect(plugin.scheduleSave).toHaveBeenCalledTimes(1)
	})

	it('includes an explicit (None) option in field dropdowns and deduplicates ensureFieldNames', async () => {
		const plugin = createMockPlugin()
		plugin.note_types = ['Basic', 'Cloze']
		plugin.fields_dict = {}
		plugin.generateFieldsDict = vi.fn().mockResolvedValue({ Basic: ['Front', 'Back'], Cloze: ['Text'] })
		const tab = new SettingsTab(plugin.app, plugin)
		const cellA: Record<string, unknown> = { className: '', remove: vi.fn() }
		const cellB: Record<string, unknown> = { className: '', remove: vi.fn() }
		const cellC: Record<string, unknown> = { className: '', remove: vi.fn() }
		const cellD: Record<string, unknown> = { className: '', remove: vi.fn() }

		tab.setup_link_field('Basic', [{}, {}, cellA, {}] as unknown as HTMLCollection)
		tab.setup_context_field('Basic', [{}, {}, {}, cellB] as unknown as HTMLCollection)
		tab.setup_link_field('Cloze', [{}, {}, cellC, {}] as unknown as HTMLCollection)
		tab.setup_context_field('Cloze', [{}, {}, {}, cellD] as unknown as HTMLCollection)
		await new Promise((resolve) => setTimeout(resolve, 0))

		expect(plugin.generateFieldsDict).toHaveBeenCalledTimes(1)
		const dropdownSetting = cellB['__lastSetting'] as {
			dropdownOptions: Array<[string, string]>
			dropdownValue: string
			dropdownOnChange: (v: string) => void
		}
		expect(dropdownSetting.dropdownOptions[0]).toEqual(['', '(None)'])
		expect(dropdownSetting.dropdownValue).toBe('')
		dropdownSetting.dropdownOnChange('Back')
		expect(plugin.settings.CONTEXT_FIELDS['Basic']).toBe('Back')
		dropdownSetting.dropdownOnChange('')
		expect(plugin.settings.CONTEXT_FIELDS['Basic']).toBeUndefined()
	})

	it.each([true, false])(
		'asks Anki for missing note types when the Notes tab opens (Anki open: %s)',
		async (open) => {
			const plugin = createMockPlugin()
			plugin.ensureNoteTypes = vi.fn(async () => {
				plugin.note_types = open ? ['Basic'] : []
				return open
			})
			const tab = new SettingsTab(plugin.app, plugin)
			tab.get_folders = () => []
			tab.activeTab = 'notes'
			const render = vi.spyOn(tab, 'setup_display')
			const table = vi.spyOn(tab, 'setup_note_table').mockImplementation((panel) => {
				Object.assign(panel, { isConnected: true })
			})
			vi.spyOn(tab, 'setup_syntax').mockImplementation(() => undefined)

			tab.setup_display()
			await new Promise((resolve) => setTimeout(resolve, 0))

			expect(plugin.ensureNoteTypes).toHaveBeenCalledTimes(1)
			expect(render).toHaveBeenCalledTimes(open ? 2 : 1)
			expect(table).toHaveBeenCalledTimes(open ? 2 : 1)
		}
	)

	it('renders tabbed settings with the fork title and one visible panel', () => {
		const plugin = createMockPlugin({}, {})
		const tab = new SettingsTab(plugin.app, plugin)
		tab.get_folders = () => []
		plugin.note_types = []

		tab.setup_display()

		const children = tab.containerEl.children as unknown as Array<Record<string, unknown>>
		const title = children.find((c) => c['tag'] === 'h2')
		expect(title?.['textContent']).toBe('Obsidian_to_Anki settings (marqp fork)')
		const tabBar = children.find((c) => c['cls'] === 'o2a-tabs')
		const tabButtons = (tabBar?.['children'] as Array<Record<string, unknown>>) ?? []
		expect(tabButtons.map((b) => b['textContent'])).toEqual(['General', 'Notes', 'Folders', 'Actions'])
		const panels = children.filter((c) => c['cls'] === 'o2a-tab-panel')
		expect(panels.length).toBe(4)
		const visible = panels.filter((p) => (p['style'] as Record<string, string>)['display'] !== 'none')
		expect(visible.length).toBe(1)
	})

	it('switching tabs shows exactly one panel and survives re-render', () => {
		const plugin = createMockPlugin({}, {})
		const tab = new SettingsTab(plugin.app, plugin)
		tab.get_folders = () => []
		plugin.note_types = []

		tab.setup_display()
		const children = () => tab.containerEl.children as unknown as Array<Record<string, unknown>>
		const buttons = () =>
			(children().find((c) => c['cls'] === 'o2a-tabs')?.['children'] as Array<Record<string, unknown>>) ?? []
		const clickTab = (label: string) => {
			const button = buttons().find((b) => b['textContent'] === label)
			expect(button).toBeDefined()
			;(button?.['click'] as () => void)()
		}
		clickTab('Folders')
		expect(tab.activeTab).toBe('folders')
		// Re-render (as Add/Remove/Regenerate handlers do) keeps the active tab.
		tab.setup_display()
		expect(tab.activeTab).toBe('folders')
		const panels = children().filter((c) => c['cls'] === 'o2a-tab-panel')
		const visible = panels.filter((p) => (p['style'] as Record<string, string>)['display'] !== 'none')
		expect(visible.length).toBe(1)
	})

	it('renders the folder-rule picker when unconfigured folders exist', () => {
		const plugin = createMockPlugin({}, {})
		const tab = new SettingsTab(plugin.app, plugin)
		const folder = { path: 'Cards', children: [] }
		tab.get_folders = () => [folder as never]

		expect(() => tab.setup_folder_table(tab.containerEl as unknown as HTMLElement)).not.toThrow()
	})

	it('settings tables render as real tables inside scrollers (overflow regression)', () => {
		const plugin = createMockPlugin({ 'Notes/Biology': 'BiologyDeck' }, { 'Notes/Tag': 'MedTag' })
		const tab = new SettingsTab(plugin.app, plugin)
		tab.get_folders = () => []
		plugin.note_types = []

		tab.setup_display()
		const containerChildren = tab.containerEl.children as unknown as Array<Record<string, unknown>>
		const tabBar = containerChildren.find((c) => c['cls'] === 'o2a-tabs')
		const tabButtons = (tabBar?.['children'] as Array<Record<string, unknown>>) ?? []
		;(tabButtons.find((b) => b['textContent'] === 'Folders')?.['click'] as () => void)()
		const findIn = (nodes: Array<Record<string, unknown>>, cls: string): Array<Record<string, unknown>> => {
			const found: Array<Record<string, unknown>> = []
			for (const node of nodes) {
				if (node['cls'] === cls) {
					found.push(node)
				}
				found.push(...findIn((node['children'] as Array<Record<string, unknown>>) ?? [], cls))
			}
			return found
		}
		const tables = findIn(containerChildren, 'anki-settings-table')
		expect(tables.length).toBeGreaterThanOrEqual(1)
		for (const table of tables) {
			expect(table['tag']).toBe('table')
		}
		const scrollers = findIn(containerChildren, 'o2a-table-scroll')
		expect(scrollers.length).toBeGreaterThanOrEqual(1)
	})

	it('renders tabs lazily and avoids re-walking vault folders when switching tabs back and forth', () => {
		const plugin = createMockPlugin({}, {})
		const tab = new SettingsTab(plugin.app, plugin)
		const getFolders = vi.fn(() => [])
		tab.get_folders = getFolders
		plugin.note_types = []

		tab.setup_display()
		// Opening on General does not walk vault folders.
		expect(getFolders).not.toHaveBeenCalled()

		const tabBar = (tab.containerEl.children as unknown as Array<Record<string, unknown>>).find(
			(c) => c['cls'] === 'o2a-tabs'
		)
		const tabButtons = (tabBar?.['children'] as Array<Record<string, unknown>>) ?? []
		const click = (label: string) => (tabButtons.find((b) => b['textContent'] === label)?.['click'] as () => void)()

		click('Folders')
		expect(getFolders).toHaveBeenCalledTimes(1)
		click('General')
		click('Folders')
		// Panel was already rendered: switching back does not rebuild or re-walk folders.
		expect(getFolders).toHaveBeenCalledTimes(1)
	})
})
