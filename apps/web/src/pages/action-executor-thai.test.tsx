// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Executor section in Thai, and a switch of language while a typed setting is shown.
import { act } from 'react'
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
        description: 'A checklist someone follows',
        settings: [
            {
                key: 'workflow',
                label: 'Workflow',
                help: 'The file to run.',
                type: 'text' as const,
                required: true
            }
        ]
    }
]
const action = {
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: { workflow: 'deploy.yml' } }
}
const draft = { ...starter, actions: [action] }

const open = async () => {
    server.localExecutors = kinds
    server.draft = draftAt(1, draft)
    await render('/projects/web/configure/actions/deploy?section=executor')
    await settle()
}
const section = () => document.getElementById('section-executor') as HTMLElement
const field = () => section().querySelector('input.input') as HTMLInputElement

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the Executor section in Thai', () => {
    it('says its labels, choices and help in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(section().textContent).toContain('Connection')
        expect(section().textContent).toContain('สิ่งที่รัน')
        expect(section().textContent).toContain('ไม่มี: Grant รันเอง')
        expect(section().textContent).toContain('ไม่เจอที่ต้องการ?')
        expect(section().textContent).toContain('เพิ่ม Connection')
        expect(field().value).toBe('deploy.yml')
    })

    it('keeps a typed setting across a switch of language', async () => {
        await chooseLocale('th')
        await open()
        await type(field(), 'ship.yml')
        expect(field().value).toBe('ship.yml')

        await chooseLocale('en', false)
        expect(section().textContent).toContain('None: Grant runs it itself')
        expect(field().value).toBe('ship.yml')

        await chooseLocale('th')
        expect(section().textContent).toContain('ไม่มี: Grant รันเอง')
        expect(field().value).toBe('ship.yml')
    })

    it('shows a name written with markup as text in the clear question', async () => {
        await chooseLocale('th')
        server.localExecutors = [
            {
                kind: 'manual.checklist',
                name: 'Ship <b>now</b>',
                settings: [
                    {
                        key: 'workflow',
                        label: 'Ship <b>now</b>',
                        help: '',
                        type: 'text' as const,
                        required: true
                    }
                ]
            },
            { kind: 'other.kind', name: 'Ship <b>now</b> too', settings: [] }
        ]
        server.draft = draftAt(1, {
            ...draft,
            actions: [
                {
                    ...action,
                    executor: { kind: 'manual.checklist', config: { workflow: 'Ship <b>now</b>' } }
                }
            ]
        })
        await render('/projects/web/configure/actions/deploy?section=executor')
        await settle()

        const runs = section().querySelectorAll('select')[1] as HTMLSelectElement
        await act(async () => {
            runs.value = 'other.kind'
            runs.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()

        expect(document.body.textContent).toContain('Ship <b>now</b> too')
        expect(document.body.textContent).toContain('การตั้งค่า Ship <b>now</b>')
        expect(document.body.querySelectorAll('b')).toHaveLength(0)
    })

    it('says what it runs is unreadable in Thai', async () => {
        await chooseLocale('th')
        server.localExecutors = kinds
        server.draft = draftAt(1, { ...draft, actions: [{ ...action, executor: 'checklist' }] })
        await render('/projects/web/configure/actions/deploy?section=executor')
        await settle()

        expect(section().textContent).toContain('สิ่งที่ Action นี้รันเขียนไว้เป็นรูปแบบที่ตัวสร้างแสดงไม่ได้')
    })
})
