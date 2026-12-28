// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Inputs section in Thai, and a switch of language while a typed label is shown.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const draft = {
    ...starter,
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: ['production'] },
            executor: { kind: 'manual.checklist', config: {} },
            inputs: [{ key: 'ticket', label: 'Ticket', type: 'text' }]
        }
    ]
}

const open = async () => {
    server.localExecutors = [{ kind: 'manual.checklist', name: 'Test workflow', settings: [] }]
    server.draft = draftAt(1, draft)
    await render('/projects/web/configure/actions/deploy?section=inputs')
    await settle()
}
const section = () => document.getElementById('section-inputs') as HTMLElement
const rowName = () =>
    [...section().querySelectorAll('button')].find((each) => each.textContent === 'Ticket') as HTMLElement
const field = () => section().querySelectorAll('input.input')[0] as HTMLInputElement

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the Inputs section in Thai', () => {
    it('says its rows and fields in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(section().textContent).toContain('เพิ่มอินพุต')
        expect(section().textContent).toContain('ชนิดของอินพุตใหม่')
        await act(async () => rowName().click())
        await settle()

        expect(section().textContent).toContain('ป้ายชื่อ')
        expect(section().textContent).toContain('ชนิด')
        expect(section().textContent).toContain('ต้องกรอก')
        expect(section().textContent).toContain('คีย์')
    })

    it('keeps a typed label across a switch of language', async () => {
        await chooseLocale('th')
        await open()
        await act(async () => rowName().click())
        await settle()
        await type(field(), 'ตั๋ว')

        await chooseLocale('en', false)
        expect(section().textContent).toContain('Label')
        expect(field().value).toBe('ตั๋ว')

        await chooseLocale('th')
        expect(section().textContent).toContain('ป้ายชื่อ')
        expect(field().value).toBe('ตั๋ว')
    })

    it('says what reads an input, and names the order buttons, in Thai', async () => {
        await chooseLocale('th')
        server.localExecutors = [{ kind: 'manual.checklist', name: 'Test workflow', settings: [] }]
        server.draft = draftAt(1, {
            ...draft,
            actions: [{ ...draft.actions[0], mapping: { body: '{{ inputs.ticket }}' } }]
        })
        await render('/projects/web/configure/actions/deploy?section=inputs')
        await settle()

        expect(section().querySelector('button[aria-label*="อินพุต Ticket"]')).not.toBeNull()
        const remove = [...section().querySelectorAll('button')].find(
            (each) => each.textContent?.trim() === 'ลบ'
        ) as HTMLElement
        await act(async () => remove.click())
        await settle()

        const alert = section().querySelector('[role="alert"]')?.textContent ?? ''
        expect(alert).toContain('การแมป')
        expect(alert).not.toContain('the mapping')
    })

    it('says an inputs value it cannot show in Thai', async () => {
        await chooseLocale('th')
        server.localExecutors = [{ kind: 'manual.checklist', name: 'Test workflow', settings: [] }]
        server.draft = draftAt(1, { ...draft, actions: [{ ...draft.actions[0], inputs: 'ticket' }] })
        await render('/projects/web/configure/actions/deploy?section=inputs')
        await settle()

        expect(section().textContent).toContain('อินพุตไม่ใช่รายการที่ตัวสร้างแสดงได้ แก้ได้ใน JSON')
    })
})
