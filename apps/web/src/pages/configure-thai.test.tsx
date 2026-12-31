// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The builder's draft bar in Thai: what stands in the way of a discard or a save is said as the configuration
// page says it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import {
    draftAt,
    press,
    render,
    scriptedPages,
    server,
    settle,
    type,
    waitInAct
} from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const named = (name: string) => ({ ...starter, project: { slug: 'web', name } })
const field = () => document.querySelector('input[aria-label="Project name"]') as HTMLInputElement
const main = () => document.querySelector('main') as HTMLElement
const alerts = () =>
    [...document.querySelectorAll('[role="alert"]')].map((each) => each.textContent).join(' ')
const english = () => [...main().querySelectorAll('[lang="en"]')].map((each) => each.textContent)

describe('the draft bar in Thai', () => {
    beforeEach(async () => {
        vi.stubGlobal('confirm', () => true)
        server.published = {
            revisionId: 'r-0',
            number: 1,
            publishedAt: '2026-12-01T10:00:00.000Z',
            document: named('Web')
        }
        server.draft = draftAt(1, named('Ours'))
        await chooseLocale('th')
        await render('/projects/web/configure/probe')
    })
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it.each([
        [
            'changed',
            () => {
                server.draft = draftAt(2, named('Theirs'))
            },
            'มีคนเปลี่ยนฉบับร่างหลังจากคุณโหลดหน้านี้ จึงไม่ได้ทำอะไร'
        ],
        [
            'sent for approval',
            () => {
                server.draft = { ...draftAt(1, named('Ours')), status: 'pending_approval' }
            },
            'ฉบับร่างถูกส่งขออนุมัติระหว่างนี้ จึงเปลี่ยนไม่ได้แล้ว'
        ],
        [
            'published',
            () => {
                server.once = {
                    status: 412,
                    body: { code: 'config.draft_published', detail: 'The draft you read was published.' }
                }
            },
            'ฉบับร่างถูก Publish ระหว่างนี้ จึงไม่ได้ทำอะไร'
        ],
        [
            'discarded, with another opened since',
            () => {
                server.once = {
                    status: 412,
                    body: {
                        code: 'config.draft_discarded',
                        detail: 'The draft you read was discarded.',
                        draftVersion: 1
                    }
                }
            },
            'ฉบับร่างถูกทิ้งระหว่างนี้และมีฉบับร่างใหม่เปิดแล้ว จึงไม่ได้ทำอะไร'
        ]
    ])('says that the draft was %s when a discard is refused', async (_name, happen, said) => {
        happen()

        await press('ทิ้งฉบับร่าง')

        expect(alerts()).toContain(said)
        expect(english()).toEqual([])
    })

    it.each([
        ['changing', 'config.draft_conflict', 'มีคนเปลี่ยนฉบับร่างหลังจากคุณโหลดหน้านี้ จึงไม่ได้ทำอะไร'],
        [
            'being published over',
            'config.rebase_required',
            'มีคน Publish การตั้งค่าระหว่างนี้ จึงเริ่มฉบับร่างจากการตั้งค่าที่แสดงอยู่ไม่ได้'
        ]
    ])('says why it gave up saving a draft that keeps %s', async (_name, code, said) => {
        server.draftMoving = code

        await type(field(), 'Mine')
        await waitInAct(() => new Promise((resolve) => setTimeout(resolve, 900)))
        await settle()

        expect(main().textContent).toContain(said)
        expect(main().textContent).not.toContain('The draft changed')
    })
})
