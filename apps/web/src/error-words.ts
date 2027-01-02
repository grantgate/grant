// SPDX-License-Identifier: Apache-2.0
// The dashboard's own error words, kept as keys in the errors namespace and said when drawn.

export type ErrorWord =
    | 'server.answered'
    | 'etag.changed'
    | 'etag.missing'
    | 'etag.hint'
    | 'json.tooDeep'
    | 'json.outOfRange'
    | 'json.unstorable'
    | 'repositories.duplicate'

/** What the builder says when an edit or a take is not done, as keys of the build namespace. */
export type DraftWord =
    | 'draft.readingAgain'
    | 'draft.cannotSave'
    | 'draft.holdsOther'
    | 'draft.listGone'
    | 'draft.notInDraft'
    | 'draft.goneNotTaken'
    | 'draft.goneKept'

export type ErrorTerms =
    | {
          ns?: 'errors'
          key: ErrorWord
          values?: Record<string, string | number>
          hintKey?: ErrorWord
          hintValues?: Record<string, string | number>
      }
    | {
          ns: 'build'
          key: DraftWord
          values?: Record<string, string | number>
      }
    | {
          ns: 'settings'
          key: SettingsErrorWord
          values?: Record<string, string | number>
      }

/** The dashboard's own refusal words in the settings namespace, for ConfigErrorNote and ImportErrorNote. */
export type SettingsErrorWord =
    | 'config.error.draftGone'
    | 'config.error.draftGoneHint'
    | 'config.error.closedDiscarded'
    | 'config.error.closedPublished'
    | 'config.error.closedDiscardedMore'
    | 'config.error.closedPublishedMore'
    | 'config.error.reloadDirty'
    | 'config.error.reload'
    | 'config.error.reloadCheck'
    | 'config.error.reloadAdd'
    | 'config.error.copyFirst'
    | 'config.error.noDraft'
    | 'config.error.startedElsewhere'
    | 'config.error.startedElsewhereHint'
    | 'config.error.changedElsewhere'
    | 'config.error.pending'
    | 'config.error.targetRefused'
    | 'config.error.pendingHint'
    | 'config.error.warnings'
    | 'config.error.warningsHint'
    | 'config.error.values'
    | 'config.error.valuesHint'
    | 'config.error.rebaseStarting'
    | 'config.error.rebaseStartingHint'
    | 'config.error.rebaseApproving'
    | 'config.error.rebaseApprovingHint'
    | 'config.error.rebaseDrafting'
    | 'config.error.rebaseDraftingHint'
    | 'config.error.organizationChanged'
    | 'config.error.organizationChangedHint'
    | 'config.error.stepUp'
    | 'config.error.stepUpHint'
    | 'config.error.approving'
    | 'config.error.publishing'
    | 'config.error.sessionEnded'
    | 'config.error.sessionEndedHint'
    | 'config.error.invalidApproving'
    | 'config.error.invalidHint'
    | 'config.error.notJson'
    | 'config.error.notObject'
    | 'config.error.pageCouldNotShow'
    | 'config.error.etagMissing'
    | 'config.error.reloadPage'
    | 'import.notJson'
    | 'import.notJsonHint'
    | 'import.fileUnread'
    | 'import.fileUnreadHint'
