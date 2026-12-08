// SPDX-License-Identifier: Apache-2.0
// System strings on cards (.plan/08 §15) and the status words and icons of §4.3. Text the builder wrote
// is never translated. The web app's react-i18next catalog uses the same keys under `card.*`.

import type { RunStatus } from '@grantgate/config-model'
import type { CardEvent, Locale } from './types.ts'

interface Catalog {
    /** A card's title when its template's title renders empty (08 §4.2). */
    events: Record<CardEvent, string>
    status: Record<RunStatus, string>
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
        more: (count) => `… and ${count} more`,
        moreActions: 'More actions',
        moreFacts: 'More',
        seeAll: 'See all in Grant',
        details: 'Details',
        openInGrant: 'Open in Grant',
        releaseNotes: 'Release notes',
        buildLog: 'Build log',
        runLog: 'Run log',
        commits: (count) => `${count} ${plural('en', count, { one: 'commit', other: 'commits' })}`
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
        more: (count) => `… และอีก ${count} รายการ`,
        moreActions: 'การทำงานอื่น',
        moreFacts: 'เพิ่มเติม',
        seeAll: 'ดูทั้งหมดใน Grant',
        details: 'รายละเอียด',
        openInGrant: 'เปิดใน Grant',
        releaseNotes: 'Release notes',
        buildLog: 'Build log',
        runLog: 'Run log',
        commits: (count) => `${count} commit`
    }
}

export const strings = (locale: Locale): Catalog => CATALOGS[locale]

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
