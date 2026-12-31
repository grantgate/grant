// SPDX-License-Identifier: Apache-2.0
// A notice a page carries to another one: a key (with its namespace) and its values, some of them, or words
// the server wrote. Nothing translated is kept, so a language switch still follows.

import type { Words } from '@grantgate/words'
import type { TOptions } from 'i18next'
import { i18n } from './i18n.ts'
import { shownWords } from './server-words.ts'

export type NoticeKey =
    | 'build:builder.checkedBeforeReview'
    | 'build:builder.checkFailed'
    | 'settings:import.importedNotice'
    | 'settings:import.publishingUnbound'
    | 'settings:import.noSecrets'
    | 'settings:import.fixFindings'
    | 'settings:import.reviewPublish'
    | 'settings:config.publishedNotice'
    | 'settings:config.saved'
    | 'settings:config.startedNotice'
    | 'settings:config.sentForApproval'
    | 'settings:config.withdrawnNotice'
    | 'settings:config.sentBackNotice'
    | 'settings:config.discardedNotice'

export interface SaidPart {
    key: NoticeKey
    values?: Record<string, string | number>
}

/** What the server wrote, with what names it where it has words. */
export interface ServerPart {
    text: string
    words?: Words | undefined
}

export type Notice = SaidPart | ServerPart | { parts: Array<SaidPart | ServerPart> }

export const said = (key: NoticeKey, values?: Record<string, string | number>): SaidPart => ({ key, values })

const server = ({ text, words }: ServerPart) => shownWords(words, 'detail', text).text

/** The words of a notice, in the language of the page now. */
export const noticeText = (notice: Notice | string): string => {
    if (typeof notice === 'string') return notice
    if ('text' in notice) return server(notice)
    if ('parts' in notice) {
        return notice.parts
            .map((part) => ('text' in part ? server(part) : i18n.t(part.key, part.values as TOptions)))
            .join(' ')
    }

    return i18n.t(notice.key, notice.values as TOptions)
}
