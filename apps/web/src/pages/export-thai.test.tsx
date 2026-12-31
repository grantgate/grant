// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The export page in Thai: an empty project, a refusal, and a switch while a template id is typed.

import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    press,
    queries,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const doc = {
    schemaVersion: 1,
    project: { slug: 'web', name: 'Web' },
    sources: [],
    variables: []
}

const published = () =>
    ({
        revisionId: 'r-1',
        number: 3,
        publishedAt: '2026-12-10T10:00:00.000Z',
        document: doc
    }) as const

describe('the export page in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says an empty project in Thai, and switches while a template id is typed', async () => {
        server.published = null
        await chooseLocale('th')
        await render('/projects/web/export')
        await settle()

        expect(container.textContent).toContain('โปรเจกต์นี้ยังไม่มีการตั้งค่าที่ Publish แล้ว')

        server.published = published()
        await act(async () => queries.invalidateQueries({ queryKey: ['config', 'o-1', 'web'] }))
        await settle()
        expect(container.textContent).toContain('ส่งออกเป็น')
        expect(button('ส่งออก')).toBeDefined()

        await act(async () =>
            (container.querySelectorAll('input[name="kind"]')[1] as HTMLInputElement).click()
        )
        await settle()
        const id = [...container.querySelectorAll('label')]
            .find((each) => each.querySelector('span.label')?.textContent === 'Id')
            ?.querySelector('input') as HTMLInputElement
        await type(id, 'my-app')

        await chooseLocale('en', false)
        await settle()
        expect(button('Export')).toBeDefined()
        expect(container.textContent).toContain('Export as')
        const idField = [...container.querySelectorAll('label')]
            .find((each) => each.querySelector('span.label')?.textContent === 'Id')
            ?.querySelector('input') as HTMLInputElement
        expect(idField.value).toBe('my-app')
    })

    // The words are what the server's own tests say each of these refusals names.
    it.each([
        [
            'a publish since the choices were made',
            {
                code: 'export.revision_changed',
                detail: 'Revision 4 is published now, not revision 3 that you chose from: what it adds was not offered to leave out.',
                hint: 'Look at the choices again for the revision published now, then export.',
                words: { id: 'export.revision_changed', params: { published: 4, chosen: 3 } }
            },
            ['ตอนนี้รุ่นที่ Publish อยู่คือรุ่น 4 ไม่ใช่รุ่น 3', 'ดูตัวเลือกของรุ่นที่ Publish อยู่ตอนนี้อีกครั้ง']
        ],
        [
            'nothing published',
            {
                code: 'project.not_published',
                detail: 'Project web has no published configuration to export.',
                hint: 'Publish its configuration first: an export is of what is published.',
                words: { id: 'project.not_published.export', params: { slug: 'web' } }
            },
            ['โปรเจกต์ web ยังไม่มีการตั้งค่าที่ Publish แล้วให้ส่งออก', 'Publish การตั้งค่าก่อน']
        ],
        [
            'a file import would refuse',
            {
                code: 'export.invalid',
                detail: 'Import would refuse this file for what is listed in errors: fix each, then export again.',
                words: { id: 'export.invalid.file' },
                errors: [
                    {
                        code: 'CFG-102',
                        severity: 'error',
                        path: 'metadata',
                        pointer: ['metadata'],
                        message: 'A template needs `metadata` with id, name, version and description',
                        words: { id: 'CFG-102.metadata' }
                    }
                ]
            },
            ['การนำเข้าจะปฏิเสธไฟล์นี้เพราะสิ่งที่อยู่ในรายการ']
        ],
        [
            'a value that cannot be left out',
            {
                code: 'validation.failed',
                detail: 'Variable NOTE is empty, which a placeholder cannot take: leave it in, or change it to one line of 1 to 1000 characters and publish.',
                words: { id: 'validation.failed.unfit_values', params: { names: ['NOTE'] } },
                errors: [
                    {
                        code: 'invalid',
                        path: 'choices.variables.0',
                        pointer: '/choices/variables/0',
                        message:
                            'Variable NOTE is empty, which a placeholder cannot take: leave it in, or change it to one line of 1 to 1000 characters and publish.',
                        words: { id: 'invalid.export_value', params: { name: 'NOTE', why: 'empty' } }
                    }
                ]
            },
            ['ค่าของ Variable NOTE เว้นไว้ให้กรอกไม่ได้', 'ค่าของ Variable NOTE ว่างอยู่ จึงเว้นไว้ให้กรอกไม่ได้']
        ]
    ])('says in Thai that the export was refused for %s', async (_name, body, said) => {
        server.published = published()
        server.exportAnswer = { status: 409, body }
        await chooseLocale('th')
        await render('/projects/web/export')
        await settle()
        await press('ส่งออก')

        for (const sentence of said) expect(container.textContent).toContain(sentence)
        expect(container.textContent).not.toContain(body.detail)
        expect([...container.querySelectorAll('[lang="en"]')].map((each) => each.textContent)).toEqual([])
    })

    it('says in whole Thai sentences why each value cannot be left out, before a publish and after', async () => {
        const holding = (number: number, values: string[]) => ({
            ...published(),
            revisionId: `r-${number}`,
            number,
            document: {
                ...doc,
                variables: ['EMPTY', 'LINES', 'LONG', 'SPACES'].map((key, at) => ({ key, value: values[at] }))
            }
        })
        const boxes = () =>
            [...container.querySelectorAll('label.check')].filter((each) =>
                each.textContent?.startsWith('ค่าของ Variable')
            )
        server.published = holding(3, ['a', 'b', 'c', 'd'])
        await chooseLocale('th')
        await render('/projects/web/export')
        await settle()
        for (const box of boxes()) {
            await act(async () => (box.querySelector('input') as HTMLInputElement).click())
        }

        // Published over with values no placeholder could take back, while they are ticked.
        server.published = holding(4, ['', 'one\ntwo', 'x'.repeat(1001), ' eu '])
        await act(async () => queries.invalidateQueries({ queryKey: ['config', 'o-1', 'web'] }))
        await settle()

        const why = ['ว่างอยู่', 'มีหลายบรรทัดหรือมีอักขระควบคุม', 'ยาวเกิน 1000 ตัวอักษร', 'มีเว้นวรรคนำหน้าหรือตามหลัง']
        expect(boxes().map((box) => box.querySelector('.help')?.textContent?.trim())).toEqual(
            why.map((each) => `(คงไว้: ค่านี้${each} และช่องว่างรับได้หนึ่งบรรทัด ยาว 1 ถึง 1000 ตัวอักษร)`)
        )
        for (const [at, key] of ['EMPTY', 'LINES', 'LONG', 'SPACES'].entries()) {
            expect(container.textContent).toContain(`Variable ${key} (ค่า${why[at]})`)
        }
        expect(container.textContent).not.toMatch(/is empty|spans lines|is longer than|has spaces/)
    })

    it('passes on the server words of a refusal among Thai ones', async () => {
        server.published = published()
        server.exportAnswer = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your role cannot export this project.' }
        }
        await chooseLocale('th')
        await render('/projects/web/export')
        await settle()
        await press('ส่งออก')

        expect(alert()).toContain('Your role cannot export this project.')
        expect(button('ส่งออก')).toBeDefined()
    })
})
