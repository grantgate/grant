// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The actions list and a new action in Thai, and a switch of language while they are shown.
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, press, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const guarded = { ...starter, environments: [{ ...starter.environments[0], protected: true }] }
const kinds = [
    {
        kind: 'manual.checklist',
        name: 'Test workflow',
        settings: [{ key: 'workflow', label: 'Workflow', help: '', type: 'text' as const, required: true }]
    }
]
const action = {
    id: 'deploy',
    label: 'Deploy',
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist', config: { workflow: 'deploy.yml' } },
    order: 0
}
const open = async (document: unknown = { ...guarded, actions: [action] }) => {
    server.localExecutors = kinds
    server.draft = draftAt(1, document)
    return render('/projects/web/configure/actions')
}
const body = () => document.body.textContent ?? ''
const field = () => document.querySelector('dialog input') as HTMLInputElement

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the list of actions in Thai', () => {
    it('says its rows in Thai, and switches while it is shown', async () => {
        await chooseLocale('th')
        await open()

        expect(body()).toContain('สร้าง Action')
        expect(body()).toContain(
            'รัน Test workflow deploy.yml บน Production, ได้รับการป้องกัน หลังยืนยัน ใช้ Passkey และได้รับอนุมัติ 1 ครั้ง'
        )

        await chooseLocale('en', false)
        await settle()
        expect(body()).toContain(
            'On Production, protected runs Test workflow deploy.yml, after a confirm, a passkey and 1 approval.'
        )

        await chooseLocale('th')
        await settle()
        expect(body()).toContain('หลังยืนยัน ใช้ Passkey')
    })

    it('keeps the name of a place as it was written, also where it looks like markup', async () => {
        const [place] = guarded.environments
        const environments = [
            { ...place, name: 'EU <b>west</b>' },
            { ...place, id: 'staging', name: 'Staging', protected: false }
        ]
        const availability = { ...action.availability, environments: ['production', 'staging'] }
        await chooseLocale('th')
        await open({ ...guarded, environments, actions: [{ ...action, availability }] })

        expect(body()).toContain('ได้รับอนุมัติ 1 ครั้ง บน EU <b>west</b>')
    })

    it('says in Thai where a moved action is now, and follows a switch', async () => {
        await chooseLocale('th')
        await open({ ...guarded, actions: [action, { ...action, id: 'notify', label: 'Notify', order: 1 }] })
        const down = document.querySelector('button[aria-label="เลื่อน Deploy ลง"]') as HTMLElement
        await act(async () => down.click())
        await settle()

        const said = () => [...document.querySelectorAll('[role="status"]')].map((each) => each.textContent)
        expect(said()).toContain('เลื่อน Deploy ไปอยู่ลำดับที่ 2 แล้ว')

        await act(async () => {
            await chooseLocale('en', false)
        })
        expect(said()).toContain('Moved Deploy to position 2.')
    })

    it('says the empty list in Thai', async () => {
        await chooseLocale('th')
        await open(starter)

        expect(body()).toContain('ยังไม่มีปุ่ม')
    })
})

describe('a new action in Thai', () => {
    it('says its fields and a missing label in Thai, and keeps what was typed across a switch', async () => {
        await chooseLocale('th')
        await open(guarded)
        await press('สร้าง Action')

        expect(body()).toContain('ข้อความบนปุ่ม')
        expect(body()).toContain('ใช้กับ Release ชนิดใด')

        await press('สร้าง')
        expect(body()).toContain('ใส่ข้อความบนปุ่ม')

        await type(field(), 'ดีพลอย')
        await chooseLocale('en', false)
        await settle()
        expect(body()).toContain('What the button says')
        expect(field().value).toBe('ดีพลอย')
        await chooseLocale('th')
        await settle()
        expect(body()).toContain('ข้อความบนปุ่ม')
        expect(field().value).toBe('ดีพลอย')
    })

    it('says a setting error and its JSON help in Thai', async () => {
        server.connections = []
        server.connectorKinds = []
        server.localExecutors = [
            {
                kind: 'manual.many',
                name: 'Many',
                settings: [
                    { key: 'text', label: 'Text', help: '', type: 'text', required: true },
                    { key: 'number', label: 'Number', help: '', type: 'number', required: true },
                    { key: 'list', label: 'List', help: '', type: 'list', required: true },
                    { key: 'map', label: 'Map', help: '', type: 'map', required: true }
                ]
            }
        ]
        server.draft = draftAt(1, guarded)
        await chooseLocale('th')
        await render('/projects/web/configure/actions')
        await press('สร้าง Action')

        const dialog = () => document.querySelector('dialog') as HTMLElement
        const fieldFor = (label: string) => {
            const found = [...dialog().querySelectorAll('label')].find((each) => each.textContent === label)
            if (!found) throw new Error(`No field ${label} in ${dialog().textContent}`)
            return document.getElementById(found.htmlFor) as HTMLInputElement | HTMLTextAreaElement
        }
        await type(fieldFor('ข้อความบนปุ่ม'), 'ดีพลอย')
        const select = dialog().querySelector('select') as HTMLSelectElement
        await act(async () => {
            select.value = 'manual.many'
            select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        await settle()
        expect(dialog().textContent).toContain('เขียนเป็น JSON')

        await type(fieldFor('Text'), '')
        await type(fieldFor('Number'), '2.5')
        await type(fieldFor('List'), '{}')
        await type(fieldFor('Map'), '[]')
        await press('สร้าง')

        expect(dialog().textContent).toContain('กรอกช่องนี้: การรันขาดไม่ได้')
        expect(dialog().textContent).toContain('เขียนเป็นจำนวนเต็ม')
        expect(dialog().textContent).toContain('เขียนเป็นลิสต์ JSON เช่น [ … ]')
        expect(dialog().textContent).toContain('เขียนเป็นออบเจกต์ JSON เช่น { … }')
    })
})
