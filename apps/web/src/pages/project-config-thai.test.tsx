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
