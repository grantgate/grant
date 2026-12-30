// SPDX-License-Identifier: Apache-2.0
// System strings on cards (.plan/08 §15) and the status words and icons of §4.3. Text the builder wrote
// is never translated. The web app's react-i18next catalog uses the same keys under `card.*`.

import type { RunStatus } from '@grantgate/config-model'
import type { CardEvent, Locale } from './types.ts'

interface Catalog {
    /** A card's title when its template's title renders empty (08 §4.2). */
    events: Record<CardEvent, string>
    status: Record<RunStatus, string>
    /** A status word with the person it is owed to. */
    statusBy: (status: string, name: string) => string
    mayStillBeRunning: string
    /** Why a request that waited expired, by the reason its status change records (.plan/10 §14). */
    expired: {
        approval_expired: string
        config_changed: string
        release_changed: string
        release_failed: string
    }
    /** As the approvals list says each decision. */
    decisions: Record<'approved' | 'rejected', string>
    /** The buttons of the card that asks, each a link to the run's page. */
    decide: Record<'approve' | 'reject' | 'cancel', string>
    /** Stands for someone who decided and whose name Grant no longer has. */
    unknownPerson: string
    more: (count: number) => string
    moreActions: string
    moreFacts: string
    seeAll: string
    /** A collapsible's title when its template's title renders empty. */
    details: string
    openInGrant: string
    releaseNotes: string
    buildLog: string
    runLog: string
    commits: (count: number) => string
    /** The builder-visible text of the default cards (08 §7, §15); no `{{`, no markdown-lite markers. */
    defaults: {
        approvalNeeded: string
        /** Of the line the approval card had before it had buttons, to know it on a saved copy. */
        howToApprove: string
        /** On news of a run whose release has been built again: the build it was follows. */
        earlierBuild: string
        /** Between two counts: "1 of 2". */
        of: string
        isFrozen: string
        commit: string
        recommended: string
        authors: string
        changes: string
        requestedBy: string
        reason: string
        expires: string
        decisions: string
        startedBy: string
        approvedBy: string
        duration: string
        next: string
        until: string
        nothingPublished: string
        outcomeReplaces: string
        deploysPaused: string
    }
}

const plural = (locale: Locale, count: number, forms: { one: string; other: string }) =>
    new Intl.PluralRules(locale).select(count) === 'one' ? forms.one : forms.other

const CATALOGS: Record<Locale, Catalog> = {
    en: {
        events: {
            'release.ready': 'Release ready',
            'release.failed': 'Release failed',
            'run.awaiting_approval': 'Approval needed',
            'run.started': 'Run started',
            'run.finished': 'Run finished',
            'environment.frozen': 'Environment frozen'
        },
        status: {
            created: 'Created',
            awaiting_approval: 'Awaiting approval',
            blocked: 'Blocked',
            rejected: 'Rejected',
            expired: 'Expired',
            queued: 'Queued',
            cancelled: 'Cancelled',
            dispatch_failed: 'Failed',
            running: 'Running',
            succeeded: 'Succeeded',
            failed: 'Failed',
            timed_out: 'Timed out'
        },
        statusBy: (status, name) => `${status} by ${name}`,
        mayStillBeRunning: 'may still be running',
        expired: {
            approval_expired:
                'It did not get enough approvals in time, so nothing was run. Run the action again to ask anew.',
            config_changed:
                'The project configuration changed while it waited, so nothing was run. Run the action again to ask anew.',
            release_changed:
                'The release was built again while it waited, so nothing was run. Run the action on the new build.',
            release_failed:
                'The release failed while it waited, so nothing was run. Run the action again once the release is ready.'
        },
        decisions: { approved: 'approved', rejected: 'rejected' },
        decide: { approve: 'Approve', reject: 'Reject', cancel: 'Cancel run' },
        unknownPerson: 'Unknown user',
        more: (count) => `… and ${count} more`,
        moreActions: 'More actions',
        moreFacts: 'More',
        seeAll: 'See all in Grant',
        details: 'Details',
        openInGrant: 'Open in Grant',
        releaseNotes: 'Release notes',
        buildLog: 'Build log',
        runLog: 'Run log',
        commits: (count) => `${count} ${plural('en', count, { one: 'commit', other: 'commits' })}`,
        defaults: {
            approvalNeeded: 'Approval needed',
            howToApprove: 'Approve or reject it with a signed-in session; a rejection needs a comment',
            earlierBuild: 'Of an earlier build; a newer one has been started since',
            of: 'of',
            isFrozen: 'is frozen',
            commit: 'Commit',
            recommended: 'Recommended',
            authors: 'Authors',
            changes: 'Changes',
            requestedBy: 'Requested by',
            reason: 'Reason',
            expires: 'Expires',
            decisions: 'Decisions',
            startedBy: 'Started by',
            approvedBy: 'Approved by',
            duration: 'Duration',
            next: 'Next',
            until: 'Until',
            nothingPublished: 'Nothing was published, so there is nothing to deploy.',
            outcomeReplaces: 'The outcome replaces this card.',
            deploysPaused: 'Deploys to this environment are paused until then.'
        }
    },
    th: {
        events: {
            'release.ready': 'Release พร้อมแล้ว',
            'release.failed': 'Release ล้มเหลว',
            'run.awaiting_approval': 'รออนุมัติ',
            'run.started': 'เริ่มทำงานแล้ว',
            'run.finished': 'ทำงานเสร็จแล้ว',
            'environment.frozen': 'Environment ถูกระงับชั่วคราว'
        },
        status: {
            created: 'สร้างแล้ว',
            awaiting_approval: 'รออนุมัติ',
            blocked: 'ถูกระงับ',
            rejected: 'ถูกปฏิเสธ',
            expired: 'หมดอายุ',
            queued: 'อยู่ในคิว',
            cancelled: 'ยกเลิกแล้ว',
            dispatch_failed: 'ล้มเหลว',
            running: 'กำลังทำงาน',
            succeeded: 'สำเร็จ',
            failed: 'ล้มเหลว',
            timed_out: 'หมดเวลา'
        },
        statusBy: (status, name) => `${status}โดย ${name}`,
        mayStillBeRunning: 'อาจยังทำงานอยู่',
        expired: {
            approval_expired: 'ได้รับอนุมัติไม่ครบภายในเวลาที่กำหนด จึงยังไม่ได้รันอะไร สั่งรันอีกครั้งเพื่อขออนุมัติใหม่',
            config_changed: 'การตั้งค่าโปรเจกต์เปลี่ยนระหว่างรออนุมัติ จึงยังไม่ได้รันอะไร สั่งรันอีกครั้งเพื่อขออนุมัติใหม่',
            release_changed: 'Release ถูกบิลด์ใหม่ระหว่างรออนุมัติ จึงยังไม่ได้รันอะไร สั่งรันกับบิลด์ใหม่',
            release_failed: 'Release ล้มเหลวระหว่างรออนุมัติ จึงยังไม่ได้รันอะไร สั่งรันอีกครั้งเมื่อ release พร้อมแล้ว'
        },
        decisions: { approved: 'อนุมัติ', rejected: 'ปฏิเสธ' },
        decide: { approve: 'อนุมัติ', reject: 'ปฏิเสธ', cancel: 'ยกเลิก Run' },
        unknownPerson: 'ไม่ทราบชื่อผู้ใช้',
        more: (count) => `… และอีก ${count} รายการ`,
        moreActions: 'การทำงานอื่น',
        moreFacts: 'เพิ่มเติม',
        seeAll: 'ดูทั้งหมดใน Grant',
        details: 'รายละเอียด',
        openInGrant: 'เปิดใน Grant',
        releaseNotes: 'Release notes',
        buildLog: 'Build log',
        runLog: 'Run log',
        commits: (count) => `${count} commit`,
        defaults: {
            approvalNeeded: 'รออนุมัติ',
            howToApprove: 'อนุมัติหรือปฏิเสธด้วยเซสชันที่ลงชื่อเข้าใช้ การปฏิเสธต้องใส่ความเห็น',
            earlierBuild: 'เป็นของบิลด์ก่อนหน้า มีการเริ่มบิลด์ใหม่กว่าแล้ว',
            of: 'จาก',
            isFrozen: 'ถูกระงับชั่วคราว',
            commit: 'Commit',
            recommended: 'แนะนำ',
            authors: 'ผู้เขียน',
            changes: 'การเปลี่ยนแปลง',
            requestedBy: 'ขอโดย',
            reason: 'เหตุผล',
            expires: 'หมดอายุ',
            decisions: 'การตัดสินใจ',
            startedBy: 'เริ่มโดย',
            approvedBy: 'อนุมัติโดย',
            duration: 'ระยะเวลา',
            next: 'ขั้นต่อไป',
            until: 'จนถึง',
            nothingPublished: 'ไม่มีสิ่งใดถูกเผยแพร่ จึงไม่มีอะไรให้ deploy',
            outcomeReplaces: 'ผลลัพธ์จะแทนที่ card นี้',
            deploysPaused: 'การ deploy ไปยัง environment นี้หยุดไว้จนถึงเวลานั้น'
        }
    }
}

/** Every language a card can be written in. */
export const locales = () => Object.keys(CATALOGS) as Locale[]

export const strings = (locale: Locale): Catalog => CATALOGS[locale]

/** 03 §8.8: a run's title where no other is given, in the channel's language: "Deploy succeeded". */
export const defaultRunTitle = (label: string, status: RunStatus, locale: Locale) =>
    `${label} ${strings(locale).status[status].toLocaleLowerCase(locale)}`

/** Google Chat material icon and Slack emoji per status (08 §4.3). Decoration only: the word is always shown. */
export const STATUS_ICONS: Record<RunStatus, { material: string; emoji: string }> = {
    created: { material: 'schedule', emoji: ':clock3:' },
    awaiting_approval: { material: 'front_hand', emoji: ':raised_hand:' },
    blocked: { material: 'lock', emoji: ':lock:' },
    queued: { material: 'schedule', emoji: ':clock3:' },
    running: { material: 'autorenew', emoji: ':arrows_counterclockwise:' },
    succeeded: { material: 'check_circle', emoji: ':white_check_mark:' },
    failed: { material: 'cancel', emoji: ':x:' },
    dispatch_failed: { material: 'cancel', emoji: ':x:' },
    cancelled: { material: 'block', emoji: ':no_entry_sign:' },
    rejected: { material: 'block', emoji: ':no_entry_sign:' },
    expired: { material: 'block', emoji: ':no_entry_sign:' },
    timed_out: { material: 'hourglass_bottom', emoji: ':hourglass:' }
}
