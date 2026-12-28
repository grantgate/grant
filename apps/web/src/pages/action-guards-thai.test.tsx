// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Guards section in Thai, and a switch of language while a typed value is shown.
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const environments = [
    { id: 'dev', name: 'Development', color: 'cyan' },
    { id: 'production', name: 'Production', color: 'orange', protected: true }
]
const draft = {
    ...starter,
    environments,
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: ['dev', 'production'] },
            executor: { kind: 'manual.checklist', config: {} }
        }
    ]
}

const open = async () => {
    server.draft = draftAt(1, draft)
    await render('/projects/web/configure/actions/deploy?section=guards')
    await settle()
}
const section = () => document.getElementById('section-guards') as HTMLElement
const controlFor = (legend: string) =>
    [...section().querySelectorAll('legend, label')]
        .find((each) => each.textContent === legend)
        ?.closest('.control')
const lines = (legend: string) =>
    [...(controlFor(legend)?.querySelectorAll('.holds li') ?? [])].map((each) => each.textContent)

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the Guards section in Thai', () => {
    it('says its fields and what holds in each environment', async () => {
        await chooseLocale('th')
        await open()

        expect(section().textContent).toContain('ใครรันได้')
        expect(section().textContent).toContain('ใครอนุมัติได้')
        expect(section().textContent).toContain('จำนวนผู้อนุมัติ')
        expect(section().textContent).toContain('ผู้ขออนุมัติเองไม่ได้')
        expect(section().textContent).toContain('เพิ่มกลุ่มได้ใน')
        expect(lines('จำนวนผู้อนุมัติ')).toEqual([
            'Development: ไม่มี',
            'Production: 1 ซึ่งเป็นขั้นต่ำของ Environment ที่ได้รับการป้องกัน'
        ])
        expect(lines('การยืนยัน')).toEqual([
            'Development: ไม่ต้องยืนยัน',
            'Production: หน้าต่างยืนยัน เนื่องจาก Environment นี้ได้รับการป้องกัน'
        ])
    })

    it('keeps a typed email across a switch of language', async () => {
        await chooseLocale('th')
        await open()
        const box = () => section().querySelector('input[aria-label="เพิ่มคนในรายชื่อผู้รัน"]') as HTMLInputElement

        await type(box(), 'ann@acme.test')
        expect(box().value).toBe('ann@acme.test')

        await chooseLocale('en', false)
        const english = section().querySelector(
            'input[aria-label="Add a person to who can run it"]'
        ) as HTMLInputElement
        expect(english.value).toBe('ann@acme.test')
        expect(section().textContent).toContain('A reason is needed')

        await chooseLocale('th')
        expect(box().value).toBe('ann@acme.test')
        expect(section().textContent).toContain('ต้องมีเหตุผล')
    })

    it('says a guards value it cannot show in Thai', async () => {
        await chooseLocale('th')
        server.draft = draftAt(1, { ...draft, actions: [{ ...draft.actions[0], guards: 'open' }] })
        await render('/projects/web/configure/actions/deploy?section=guards')
        await settle()

        expect(section().textContent).toContain('Guards เขียนไว้เป็นรูปแบบที่ตัวสร้างแสดงไม่ได้')
    })
})
