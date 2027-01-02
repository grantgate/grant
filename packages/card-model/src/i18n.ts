// SPDX-License-Identifier: Apache-2.0
// System strings on cards (.plan/08 §15) and the status words and icons of §4.3. Text the builder wrote
// is never translated. The web app's react-i18next catalog uses the same keys under `card.*`.

import type { RunStatus } from '@grantgate/config-model'
import type { CardEvent, Locale } from './types.ts'

/** Why a pressed button can no longer do what it showed. */
type Outdated = 'project_archived' | 'release_changed' | 'action_unavailable' | 'config_invalid'

/** What Grant answers in a chat, beside what stands on a card. Names come from people and stay as written. */
export interface ChatStrings {
    /** To who pressed a button. */
    press: {
        runsOff: string
        notFromChat: string
        unreadableButton: string
        noSuchRelease: string
        disconnected: string
        outdated: Record<Outdated, string>
        /** After `outdated.release_changed`, where another card shows the release. */
        elsewhere: string
        openRelease: string
        confirm: (action: string, tag: string, environment: string | undefined) => string
        confirmButton: string
        failed: string
    }
    /** To who wrote to the app. */
    message: {
        unknownPerson: string
        notMember: string
        couldNotCheck: string
        askAgain: string
        cut: string
        openGrant: string
        openReleases: string
        readyHeading: string
        /** How long a release has waited, in whole minutes. */
        age: (minutes: number) => string
        /** A list of names that goes on. */
        andMore: (names: string, more: number) => string
        nothingReady: string
        moreReady: string
        noProject: (someMayNot: boolean) => string
        noProjectHere: (someMayNot: boolean) => string
        restIdle: (count: number) => string
        restNotShown: (count: number) => string
        onlyFirst: (count: number) => string
        couldNotCheckThese: (names: string) => string
        failingConnection: (name: string) => string
        moreFailing: (count: number) => string
        connectionsUnread: string
    }
    /** What a Grant administrator checks where a message does not prove who wrote it. */
    identity: { noEmail: string; audienceNotAllowed: string }
    /** Where a reply's link cannot be sent. */
    noLink: string
}

interface Catalog {
    chat: ChatStrings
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
    /** The card a builder sends to see that a channel gets cards; no release and no run is behind it. */
    testCard: {
        title: string
        project: string
        channel: string
        sentBy: string
        sentAt: string
        nothing: string
    }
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
        chat: {
            press: {
                runsOff: 'Runs are not turned on here, so nothing was started. Ask your Grant administrator.',
                notFromChat:
                    'Nothing is approved, rejected or cancelled from chat. Open the run in Grant: the buttons of a newer card lead there.',
                unreadableButton: 'Grant cannot read this button. Use the buttons on a newer card.',
                noSuchRelease: 'This button does not match a release here. Use the buttons on a newer card.',
                disconnected: 'This card is no longer connected here. Open Grant instead.',
                outdated: {
                    project_archived: 'This project is archived, so nothing can be run in it.',
                    release_changed: 'This card is out of date: the release has changed since it was posted.',
                    action_unavailable:
                        'This card is out of date: that action is not available for this release any more.',
                    config_invalid:
                        'Grant cannot read this project’s published configuration. Ask a project builder to publish it again.'
                },
                elsewhere: 'Another card in this space shows where this release stands now.',
                openRelease: 'Open the release',
                confirm: (action, tag, environment) =>
                    `To run “${action}” for ${tag}${environment === undefined ? '' : ` on ${environment}`}, confirm it in Grant. Sign in with an account of this organization that may run it. The link works for 24 hours.`,
                confirmButton: 'Confirm in Grant',
                failed: 'Grant could not check this just now. Press the button again in a moment.'
            },
            message: {
                unknownPerson:
                    'Grant cannot tell from this message who you are, so it shows releases only in Grant, once you sign in.',
                notMember:
                    'No member of this organization has your email address. Ask an admin to invite it, then mention me again.',
                couldNotCheck: 'Grant could not check this just now. Ask again in a moment, or open Grant.',
                askAgain: 'Ask again in a minute.',
                cut: 'Not everything fits here: open Grant for the rest.',
                openGrant: 'Open Grant',
                openReleases: 'Open releases',
                readyHeading: 'Ready to release',
                age: (minutes) => {
                    if (minutes < 1) return 'just now'
                    if (minutes < 60) return `${minutes} min ago`
                    if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`

                    return `${Math.floor(minutes / (24 * 60))} days ago`
                },
                andMore: (names, more) => `${names} and ${more} more`,
                nothingReady: 'Nothing is ready.',
                moreReady: 'More are ready in Grant.',
                noProject: (someMayNot) =>
                    `No project has a published configuration yet (${someMayNot ? 'archived projects, and those that may not use this connection, are left out' : 'archived projects are left out'}).`,
                noProjectHere: (someMayNot) =>
                    `No project posts cards to this space through this connection (${someMayNot ? 'archived projects, and those that may not use this connection, are left out' : 'archived projects are left out'}). To see its releases here, add this space as a channel in a project’s configuration, and use it in a route or as the default channel.`,
                restIdle: (count) =>
                    `Nothing is ready in ${count} more ${count === 1 ? 'project' : 'projects'}.`,
                restNotShown: (count) =>
                    `${count} more ${count === 1 ? 'project is' : 'projects are'} not shown here: open Grant.`,
                onlyFirst: (count) =>
                    `Only the first ${count} projects were checked: open Grant for the others.`,
                couldNotCheckThese: (names) => `Could not check: ${names}. Ask again, or open Grant.`,
                failingConnection: (name) =>
                    `Connection “${name}” has a failing check. Open Connections in Grant to fix it.`,
                moreFailing: (count) => `More connections have failing checks: ${count}.`,
                connectionsUnread: 'Could not check the connections.'
            },
            identity: {
                noEmail:
                    'Google Chat sent no email address with it: a Grant admin can check that the add-on asks for the scope to read the user’s email, and the connection’s “User token audiences”.',
                audienceNotAllowed:
                    'A Grant admin can check that “User token audiences” on the Google Chat connection holds the add-on’s OAuth client ID, as the Google Cloud console shows it.'
            },
            noLink: 'The link is missing because GRANT_BASE_URL is not an https address. A Grant administrator can correct it.'
        },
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
        testCard: {
            title: 'Test card',
            project: 'Project',
            channel: 'Channel',
            sentBy: 'Sent by',
            sentAt: 'Sent at',
            nothing: 'This is a test. Nothing was released or run.'
        },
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
        chat: {
            press: {
                runsOff: 'ที่นี่ยังไม่ได้เปิดใช้ Run จึงยังไม่ได้เริ่มอะไร ถามผู้ดูแลระบบ Grant',
                notFromChat: 'อนุมัติ ปฏิเสธ หรือยกเลิกจากแชตไม่ได้ เปิด Run ใน Grant โดยกดปุ่มบนการ์ดที่ใหม่กว่า',
                unreadableButton: 'Grant อ่านปุ่มนี้ไม่ได้ ใช้ปุ่มบนการ์ดที่ใหม่กว่า',
                noSuchRelease: 'ปุ่มนี้ไม่ตรงกับ Release ไหนที่นี่ ใช้ปุ่มบนการ์ดที่ใหม่กว่า',
                disconnected: 'การ์ดนี้ไม่ได้เชื่อมต่อกับที่นี่แล้ว เปิด Grant แทน',
                outdated: {
                    project_archived: 'โปรเจกต์นี้ถูก Archive จึงรันสิ่งใดในนี้ไม่ได้',
                    release_changed: 'การ์ดนี้ล้าสมัย: Release เปลี่ยนนับตั้งแต่โพสต์',
                    action_unavailable: 'การ์ดนี้ล้าสมัย: Action นั้นไม่พร้อมสำหรับ Release นี้อีกต่อไป',
                    config_invalid: 'Grant อ่านการตั้งค่าที่ Publish ของโปรเจกต์นี้ไม่ได้ ขอให้ผู้สร้างโปรเจกต์ Publish อีกครั้ง'
                },
                elsewhere: 'มีการ์ดอีกใบในห้องนี้ที่บอกสถานะล่าสุดของ Release นี้',
                openRelease: 'เปิด Release',
                confirm: (action, tag, environment) =>
                    `จะรัน “${action}” ให้ ${tag}${environment === undefined ? '' : ` บน ${environment}`} ต้องยืนยันใน Grant เข้าสู่ระบบด้วยบัญชีในองค์กรนี้ที่มีสิทธิ์รัน ลิงก์ใช้ได้ 24 ชั่วโมง`,
                confirmButton: 'ยืนยันใน Grant',
                failed: 'ตอนนี้ Grant ตรวจสอบไม่ได้ กดปุ่มอีกครั้งในอีกสักครู่'
            },
            message: {
                unknownPerson: 'ข้อความนี้ไม่ได้บอก Grant ว่าคุณเป็นใคร จึงดู Release ได้เฉพาะใน Grant หลังเข้าสู่ระบบ',
                notMember: 'ไม่มีสมาชิกในองค์กรนี้ที่ใช้อีเมลของคุณ ขอให้ผู้ดูแลองค์กรเชิญอีเมลนี้ก่อน แล้ว mention อีกครั้ง',
                couldNotCheck: 'ตอนนี้ Grant ตรวจสอบไม่ได้ ถามอีกครั้งในอีกสักครู่ หรือเปิด Grant',
                askAgain: 'ถามใหม่ในอีกหนึ่งนาที',
                cut: 'แสดงที่นี่ได้ไม่หมด เปิด Grant เพื่อดูส่วนที่เหลือ',
                openGrant: 'เปิด Grant',
                openReleases: 'เปิดรายการ Release',
                readyHeading: 'พร้อมปล่อย',
                age: (minutes) => {
                    if (minutes < 1) return 'เมื่อสักครู่'
                    if (minutes < 60) return `${minutes} นาทีที่แล้ว`
                    if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} ชม. ที่แล้ว`

                    return `${Math.floor(minutes / (24 * 60))} วันที่แล้ว`
                },
                andMore: (names, more) => `${names} และอีก ${more} รายการ`,
                nothingReady: 'ยังไม่มีอะไรพร้อม',
                moreReady: 'มีที่พร้อมอีกใน Grant',
                noProject: (someMayNot) =>
                    `ยังไม่มีโปรเจกต์ที่ Publish การตั้งค่าแล้ว (${someMayNot ? 'ไม่นับโปรเจกต์ที่ Archive และที่ใช้ Connection นี้ไม่ได้' : 'ไม่นับโปรเจกต์ที่ Archive'})`,
                noProjectHere: (someMayNot) =>
                    `ไม่มีโปรเจกต์ที่ส่งการ์ดมาห้องนี้ผ่าน Connection นี้ (${someMayNot ? 'ไม่นับโปรเจกต์ที่ Archive และที่ใช้ Connection นี้ไม่ได้' : 'ไม่นับโปรเจกต์ที่ Archive'}) ถ้าจะดู Release ของโปรเจกต์ใดที่นี่ ให้เพิ่มห้องนี้เป็น Channel ในการตั้งค่าโปรเจกต์ แล้วใช้ใน Route หรือเป็น Channel หลัก`,
                restIdle: (count) => `อีก ${count} โปรเจกต์ยังไม่มีอะไรพร้อม`,
                restNotShown: (count) => `อีก ${count} โปรเจกต์ไม่ได้แสดงที่นี่ เปิด Grant`,
                onlyFirst: (count) => `ตรวจแค่ ${count} โปรเจกต์แรก เปิด Grant เพื่อดูที่เหลือ`,
                couldNotCheckThese: (names) => `ตรวจสอบไม่ได้: ${names} ถามอีกครั้ง หรือเปิด Grant`,
                failingConnection: (name) =>
                    `Connection “${name}” ตรวจไม่ผ่าน เปิดหน้า Connection ใน Grant เพื่อแก้`,
                moreFailing: (count) => `ยังมี Connection ที่ตรวจไม่ผ่านอีก ${count} รายการ`,
                connectionsUnread: 'ตรวจ Connection ไม่ได้'
            },
            identity: {
                noEmail:
                    'Google Chat ไม่ได้ส่งอีเมลมาด้วย ให้ผู้ดูแลระบบ Grant ตรวจว่า add-on ขอ scope อ่านอีเมลของผู้ใช้ และตรวจ “User token audiences” ของ Connection',
                audienceNotAllowed:
                    'ให้ผู้ดูแลระบบ Grant ตรวจว่า “User token audiences” ของ Connection Google Chat มี OAuth client ID ของ add-on ตามที่ Google Cloud console แสดง'
            },
            noLink: 'ไม่มีลิงก์ เพราะ GRANT_BASE_URL ไม่ใช่ที่อยู่แบบ https ให้ผู้ดูแลระบบ Grant แก้'
        },
        events: {
            'release.ready': 'Release พร้อมแล้ว',
            'release.failed': 'Release ล้มเหลว',
            'run.awaiting_approval': 'รออนุมัติ',
            'run.started': 'Run เริ่มแล้ว',
            'run.finished': 'Run จบแล้ว',
            'environment.frozen': 'Environment อยู่ในช่วง Freeze'
        },
        status: {
            created: 'สร้างแล้ว',
            awaiting_approval: 'รออนุมัติ',
            blocked: 'ถูกบล็อก',
            rejected: 'ถูกปฏิเสธ',
            expired: 'หมดอายุ',
            queued: 'อยู่ในคิว',
            cancelled: 'ยกเลิกแล้ว',
            dispatch_failed: 'ส่งไม่สำเร็จ',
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
            release_failed: 'Release ล้มเหลวระหว่างรออนุมัติ จึงยังไม่ได้รันอะไร สั่งรันอีกครั้งเมื่อ Release พร้อมแล้ว'
        },
        decisions: { approved: 'อนุมัติ', rejected: 'ปฏิเสธ' },
        decide: { approve: 'อนุมัติ', reject: 'ปฏิเสธ', cancel: 'ยกเลิก Run' },
        unknownPerson: 'ไม่ทราบชื่อผู้ใช้',
        more: (count) => `… และอีก ${count} รายการ`,
        moreActions: 'Action อื่น',
        moreFacts: 'เพิ่มเติม',
        seeAll: 'ดูทั้งหมดใน Grant',
        details: 'รายละเอียด',
        openInGrant: 'เปิดใน Grant',
        testCard: {
            title: 'การ์ดทดสอบ',
            project: 'โปรเจกต์',
            channel: 'Channel',
            sentBy: 'ส่งโดย',
            sentAt: 'ส่งเมื่อ',
            nothing: 'นี่คือการทดสอบ ไม่มี Release หรือ Run เกิดขึ้น'
        },
        releaseNotes: 'Release notes',
        buildLog: 'Build log',
        runLog: 'Log ของ Run',
        commits: (count) => `${count} Commit`,
        defaults: {
            approvalNeeded: 'รออนุมัติ',
            howToApprove: 'อนุมัติหรือปฏิเสธด้วยเซสชันที่เข้าสู่ระบบแล้ว การปฏิเสธต้องใส่ความเห็น',
            earlierBuild: 'เป็นของบิลด์ก่อนหน้า มีการเริ่มบิลด์ใหม่กว่าแล้ว',
            of: 'จาก',
            isFrozen: 'อยู่ในช่วง Freeze',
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
            nothingPublished: 'ไม่มีสิ่งใดถูก Publish จึงไม่มีอะไรให้ deploy',
            outcomeReplaces: 'ผลลัพธ์จะแทนที่การ์ดนี้',
            deploysPaused: 'การ deploy ไปยัง Environment นี้หยุดไว้จนถึงเวลานั้น'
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
