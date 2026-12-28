// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Mapping section in Thai, and a switch of language while a typed value is shown.
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const kinds = [
    {
        kind: 'manual.checklist',
        name: 'Test workflow',
        settings: [{ key: 'workflow', label: 'Workflow', help: '', type: 'text' as const, required: true }],
        mapping: { target: 'request', valueType: 'string' as const }
    }
]
const action = {
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: { workflow: 'deploy.yml' } },
    mapping: { tag: '{{ release.tag }}' }
}
const draft = { ...starter, actions: [action] }

const open = async () => {
    server.localExecutors = kinds
    server.draft = draftAt(1, draft)
    await render('/projects/web/configure/actions/deploy?section=mapping')
    await settle()
}
const section = () => document.getElementById('section-mapping') as HTMLElement
const value = () => section().querySelector('textarea') as HTMLTextAreaElement

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the Mapping section in Thai', () => {
    it('says its labels and its rows in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(section().textContent).toContain('คีย์')
        expect(section().textContent).toContain('ค่า')
        expect(section().textContent).toContain('เพิ่มคีย์')
        expect(section().textContent).toContain('ลบ')
        expect(value().value).toBe('{{ release.tag }}')
    })

    it('keeps a typed value across a switch of language', async () => {
        await chooseLocale('th')
        await open()
        await type(value(), '{{ release.version.raw }}')
        expect(value().value).toBe('{{ release.version.raw }}')

        await chooseLocale('en', false)
        expect(section().textContent).toContain('Add a key')
        expect(value().value).toBe('{{ release.version.raw }}')

        await chooseLocale('th')
        expect(section().textContent).toContain('เพิ่มคีย์')
        expect(value().value).toBe('{{ release.version.raw }}')
    })

    it('says a mapping it cannot show in Thai', async () => {
        await chooseLocale('th')
        server.localExecutors = kinds
        server.draft = draftAt(1, { ...draft, actions: [{ ...action, mapping: 'tag' }] })
        await render('/projects/web/configure/actions/deploy?section=mapping')
        await settle()

        expect(section().textContent).toContain('สิ่งที่ Action นี้ส่งเขียนไว้เป็นรูปแบบที่ตัวสร้างแสดงไม่ได้')
    })
})
