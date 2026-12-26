import { App, Modal } from 'obsidian'
import { formatDryRunSummary, type DryRunSummary } from '../dry-run'
import { formatChangeLine, formatDeckLine, groupDryRunChanges, isZeroingPlan } from '../dry-run-view'

/** Callbacks the preview owner supplies; exactly one fires per modal session. */
export interface DryRunModalCallbacks {
	onConfirm(): void
	onCancel(): void
}

/**
 * Interactive dry-run preview. Renders only — the summary is collected before
 * opening and the modal never scans. Uses the native Modal/Setting API with
 * `o2a-` classes and theme variables (no Tailwind per AGENTS.md).
 */
export class DryRunModal extends Modal {
	private settled = false

	constructor(
		app: App,
		private readonly summary: DryRunSummary,
		private readonly callbacks: DryRunModalCallbacks
	) {
		super(app)
	}

	onOpen(): void {
		const { contentEl } = this
		const zeroing = isZeroingPlan(this.summary)
		contentEl.createEl('h2', {
			text: zeroing ? `Delete every Anki card? (${this.summary.wouldDelete})` : 'Approve Anki sync'
		})
		contentEl.createEl('p', { text: formatDryRunSummary(this.summary), cls: 'o2a-modal-summary' })
		const resentMedia = this.summary.resentMedia ?? []
		if (resentMedia.length > 0) {
			contentEl.createEl('p', {
				text: `Changed media to resend (${resentMedia.length}): ${resentMedia.join(', ')}`,
				cls: 'o2a-modal-summary'
			})
		}
		if (this.summary.decks.length > 0) {
			const decks = contentEl.createEl('ul', { cls: 'o2a-modal-decks' })
			for (const stat of this.summary.decks) {
				decks.createEl('li', { text: formatDeckLine(stat) })
			}
		}
		const issues = this.summary.issues ?? []
		if (issues.length > 0) {
			const issuesBox = contentEl.createEl('div', { cls: 'o2a-modal-issues' })
			issuesBox.createEl('p', {
				text: `${issues.length} warning(s) / problem(s) to review before syncing:`,
				cls: 'o2a-modal-warning'
			})
			const issueList = issuesBox.createEl('ul')
			for (const issue of issues) {
				const loc = issue.file ? (issue.line ? `${issue.file}:${issue.line}` : issue.file) : 'batch'
				issueList.createEl('li', { text: `[${issue.kind}] ${loc}: ${issue.error}` })
			}
		}
		if (this.summary.wouldDelete > 0) {
			contentEl.createEl('p', {
				text: zeroing
					? 'This plan deletes cards without adding, updating or converting anything. Confirm only if the source blocks are really gone.'
					: 'Deletes remove cards from Anki. Removed blocks can be restored from the note history and re-synced.',
				cls: 'o2a-modal-warning'
			})
		}
		const LAZY_GROUP_THRESHOLD = 50
		const MAX_GROUP_ITEMS = 200
		const deferGroups = this.summary.changes.length > LAZY_GROUP_THRESHOLD
		for (const group of groupDryRunChanges(this.summary)) {
			const details = contentEl.createEl('details', { cls: 'o2a-modal-group' })
			details.createEl('summary', {
				text: `${group.displayFile} (${group.entries.length})`
			})
			let populated = false
			const populate = (): void => {
				if (populated) {
					return
				}
				populated = true
				const list = details.createEl('ul')
				const initialCount = Math.min(group.entries.length, MAX_GROUP_ITEMS)
				for (let i = 0; i < initialCount; i++) {
					list.createEl('li', { text: formatChangeLine(group.entries[i]) })
				}
				if (group.entries.length > MAX_GROUP_ITEMS) {
					const remaining = group.entries.length - MAX_GROUP_ITEMS
					const moreButton = details.createEl('button', {
						text: `Show remaining ${remaining} item(s)`
					})
					moreButton.addEventListener('click', () => {
						for (let i = MAX_GROUP_ITEMS; i < group.entries.length; i++) {
							list.createEl('li', { text: formatChangeLine(group.entries[i]) })
						}
						moreButton.remove()
					})
				}
			}
			if (deferGroups) {
				details.addEventListener('toggle', () => {
					if (details.open) {
						populate()
					}
				})
			} else {
				populate()
			}
		}
		const footer = contentEl.createEl('div', { cls: 'o2a-modal-footer' })
		const cancelButton = footer.createEl('button', { text: 'Cancel' })
		cancelButton.addEventListener('click', () => this.settle(false))
		const confirmButton = footer.createEl('button', {
			text: zeroing ? `Delete all ${this.summary.wouldDelete} cards` : 'Sync now',
			cls: 'mod-cta'
		})
		confirmButton.addEventListener('click', () => this.settle(true))
	}

	onClose(): void {
		// Dismiss via X/Escape counts as cancel; content cleared like Forge's
		// ReportModal pattern so a reopened modal never shows stale entries.
		if (!this.settled) {
			this.settled = true
			this.callbacks.onCancel()
		}
		this.contentEl.empty()
	}

	private settle(confirmed: boolean): void {
		if (this.settled) {
			return
		}
		this.settled = true
		if (confirmed) {
			this.callbacks.onConfirm()
		} else {
			this.callbacks.onCancel()
		}
		this.close()
	}
}
