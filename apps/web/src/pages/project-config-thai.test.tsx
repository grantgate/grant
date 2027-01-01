// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The configuration page in Thai: its first draft, a refusal, and a switch while the editor holds text.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    draftAt,
    press,
    refetchDraft,
    render,
    scriptedPages,
    sent,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const editor = () => container.querySelector('textarea.input--code') as HTMLTextAreaElement

describe('the configuration page in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says a project without a configuration in Thai', async () => {
        server.published = null
        server.draft = null
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        expect(container.textContent).toContain(
            'ยังไม่มีการ Publish: Release ที่ประกาศเข้ามาจะถูกปฏิเสธจนกว่าจะ Publish การตั้งค่า'
        )
        expect(button('เริ่มฉบับร่าง')).toBeDefined()
        expect(container.querySelector('h1')?.textContent).toBe('โปรเจกต์ web')
    })

    it('says a refusal in Thai, and keeps the editor text when the language switches', async () => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        expect(container.textContent).toContain('ฉบับร่าง')
        expect(button('Publish')).toBeDefined()
        expect(button('ตรวจหาปัญหา')).toBeDefined()
        await type(editor(), '{"v":3}')
        await press('บันทึก')
        expect(container.textContent).toContain('บันทึกแล้ว')

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('Saved.')
        expect(button('Save')).toBeDefined()
        expect(editor().value).toBe('{\n  "v": 3\n}')
        expect(container.querySelector('textarea.input--code')?.getAttribute('aria-label')).toBe(
            'Configuration document'
        )
    })

    it('does not claim kept edits when a newer draft arrives without edits', async () => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        server.draft = draftAt(3, { v: 3 })
        await refetchDraft()

        expect(container.textContent).toContain(
            'มีคนบันทึกฉบับร่างที่ใหม่กว่า การดำเนินการกับฉบับที่เห็นอยู่จะถูกปฏิเสธ โหลดล่าสุดเพื่อดู'
        )
        expect(container.textContent).not.toContain('การแก้ไขของคุณเก็บไว้ข้างกันให้คัดลอก')
    })

    it('says its own ETag refusals in Thai, with the hint', async () => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        server.stripEtag = true
        await type(editor(), '{"v": 3}')
        await press('บันทึก')

        const alerts = [...container.querySelectorAll('[role="alert"]')].map((each) => each.textContent)
        expect(alerts.some((each) => each?.includes('บันทึกแล้ว'))).toBe(true)
        expect(container.textContent).toContain('Grant ตอบโดยไม่มี ETag จึงบันทึกฉบับร่างอย่างปลอดภัยไม่ได้')
        expect(container.textContent).toContain('ตรวจว่าไม่มี proxy ระหว่างคุณกับ Grant')
    })

    it('says a proxy changed the ETag in Thai', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.proxyEtag = () => '"5d41402abc4b2a76"'
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        expect(alert()).toContain('proxy เปลี่ยน ETag ของ Grant ("5d41402abc4b2a76")')
        expect(alert()).toContain('ตรวจว่าไม่มี proxy ระหว่างคุณกับ Grant')
    })

    it('says a server answer with no words in Thai', async () => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await type(editor(), '{"v": 3}')
        server.once = { status: 500, body: {} }
        await press('บันทึก')

        expect(alert()).toContain('เซิร์ฟเวอร์ตอบ 500 ลองอีกครั้ง')
    })

    it.each([
        ['U+0000', '{"v": "a\\u0000"}'],
        ['half of a surrogate pair', '{"v\\ud800": 1}']
    ])('says in Thai that %s cannot be saved, and sends nothing', async (_name, text) => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await type(editor(), text)
        await press('บันทึก')

        expect(alert()).toContain('JSON มีอักขระ U+0000 หรือ surrogate pair ครึ่งเดียวในค่าหรือ key')
        expect(sent('PUT', '/draft')).toEqual([])
    })

    it('says a JSON number out of range in Thai', async () => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await type(editor(), '{"v": 1e400}')
        await press('บันทึก')

        expect(alert()).toContain('ตัวเลขอยู่นอกช่วง JSON ที่รองรับ')
    })

    it('says the server’s sentences among its own in Thai', async () => {
        server.userId = 'u-approver'
        server.draft = { ...draftAt(2), status: 'pending_approval', editors: ['u-author'] }
        server.approve = {
            status: 422,
            body: {
                code: 'config.invalid',
                detail: '1 error must be fixed before it can be published.',
                words: { id: 'config.invalid.publish', params: { n: 1 } },
                errors: [],
                warnings: []
            }
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await press('อนุมัติและ Publish')

        expect(alert()).toContain('ต้องแก้ข้อผิดพลาด 1 ข้อก่อนจึงจะ Publish ได้ ยังอนุมัติไม่ได้')
    })

    it('says in Thai why a published revision waits for approval', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.publish = {
            status: 202,
            body: {
                status: 'pending_approval',
                revisionId: 'r-2',
                detail: 'Someone who can publish must approve it.',
                words: { id: 'config.submitted.publisher' }
            }
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await press('Publish')

        expect(container.textContent).toContain('ส่งขออนุมัติแล้ว ต้องให้คนที่ Publish ได้เป็นผู้อนุมัติ')
    })

    it('says in Thai to an approver that the draft changed before it could be checked', async () => {
        server.draft = { ...draftAt(4), status: 'pending_approval', editors: ['u-author'] }
        server.once = {
            status: 412,
            body: {
                code: 'config.draft_conflict',
                title: 'The draft changed',
                detail: 'The draft is now "r-1.5", not the one you read.',
                draftVersion: 5
            }
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        expect(alert()).toContain('มีคนเปลี่ยนฉบับร่างหลังจากคุณโหลดหน้านี้ จึงไม่ได้ทำอะไร')
        expect(alert()).not.toContain('not the one you read')
        expect(button('โหลดฉบับร่างล่าสุดเพื่อรีวิว')).toBeTruthy()
    })

    it('passes the page words of a refusal in Thai', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.once = {
            status: 422,
            body: { code: 'config.draft_conflict', detail: 'The draft moved.' }
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await type(editor(), '{"v":3}')
        await press('บันทึก')

        expect(alert()).toContain('ฉบับร่างนี้ไม่ได้เปิดอยู่แล้ว จึงไม่ได้ทำอะไร')
        expect(alert()).toContain('โหลดการตั้งค่าล่าสุด')
    })
})
