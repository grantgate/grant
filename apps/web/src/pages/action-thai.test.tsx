// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The page of one action in Thai, and a switch of language while a typed value is shown.
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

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
const open = async (shown: Record<string, unknown> = { ...guarded, actions: [action] }) => {
    server.localExecutors = kinds
    server.draft = draftAt(1, shown)
    await render('/projects/web/configure/actions/deploy')
    await settle()
}
const body = () => document.body.textContent ?? ''
const sentence = () => document.querySelector('.sentence')?.textContent
const fold = (name: string) => document.getElementById(`section-${name}`)
const label = () => document.querySelector('details#section-basics label.label')?.textContent

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('the page of an action in Thai', () => {
    it('says its sentence, sections and section lines in Thai', async () => {
        await chooseLocale('th')
        await open()

        expect(document.querySelector('h1')?.textContent).toBe('Deploy')
        expect(sentence()).toBe(
            'เมื่อ Deployer หรือ Project admin กด Deploy บน Release ชนิด Release ใน Production, ได้รับการป้องกัน ' +
                'Grant จะขอการยืนยัน การใช้ Passkey และการอนุมัติ 1 ครั้ง แล้วจึงรัน deploy.yml'
        )
        expect(
            [...document.querySelectorAll('nav[aria-label="ส่วนต่างๆ"] button')].map((each) => each.textContent)
        ).toEqual([
            'พื้นฐาน',
            'ความพร้อมใช้งาน',
            'อินพุต',
            'Executor',
            'การแมป',
            'Guards',
            'Lock',
            'Rules',
            'ผลลัพธ์',
            'การแจ้งเตือน'
        ])
        expect(fold('guards')?.querySelector('summary')?.textContent).toBe(
            'Guardsการยืนยัน การใช้ Passkey และการอนุมัติ 1 ครั้ง'
        )
        expect(fold('availability')?.querySelector('summary')?.textContent).toBe(
            'ความพร้อมใช้งานRelease บน Production'
        )
    })

    it('says the empty lines in Thai', async () => {
        await chooseLocale('th')
        await open({
            ...guarded,
            actions: [
                {
                    ...action,
                    executor: undefined,
                    availability: { releaseTypes: ['release'], environments: [] },
                    lock: { scope: 'release' }
                }
            ]
        })

        expect(fold('executor')?.querySelector('summary')?.textContent).toContain('ยังไม่มี')
        expect(fold('inputs')?.querySelector('summary')?.textContent).toContain('ไม่มี: กดครั้งเดียว')
        expect(fold('lock')?.querySelector('summary')?.textContent).toContain('ครั้งละหนึ่ง Run ต่อ Release')
        expect(sentence()).toContain('ยังไม่มี')
        expect(sentence()).not.toContain('nothing yet')
    })

    it('shows a name with markup as text in the executor and guards lines', async () => {
        await chooseLocale('th')
        const environments = [
            { id: 'dev', name: 'Ship <b>now</b>', color: 'cyan', policies: { approvals: { required: 1 } } },
            { id: 'production', name: 'Ship <b>now</b> too', color: 'orange', protected: true }
        ]
        server.localExecutors = [
            {
                kind: 'manual.checklist',
                name: 'Ship <b>now</b>',
                settings: [
                    { key: 'workflow', label: 'Workflow', help: '', type: 'text' as const, required: true }
                ]
            }
        ]
        server.draft = draftAt(1, {
            ...starter,
            environments,
            actions: [
                {
                    ...action,
                    availability: { releaseTypes: ['release'], environments: ['dev', 'production'] },
                    executor: { kind: 'manual.checklist', config: { workflow: 'Ship <b>now</b>' } }
                }
            ]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        const executorLine = fold('executor')?.querySelector('summary') as HTMLElement
        expect(executorLine.textContent).toContain('Ship <b>now</b>')
        expect(executorLine.querySelector('b')).toBeNull()

        const guardsLine = fold('guards')?.querySelector('summary') as HTMLElement
        expect(guardsLine.textContent).toContain('Ship <b>now</b>')
        expect(guardsLine.textContent).toContain('Ship <b>now</b> too')
        expect(guardsLine.querySelector('b')).toBeNull()
        expect(guardsLine.textContent).not.toContain('และหลังจาก')

        const said = document.querySelector('.sentence') as HTMLElement
        expect(said.textContent).toContain('Ship <b>now</b>')
        expect(said.querySelector('b')).toBeNull()
    })

    it('keeps what is typed while the language is switched', async () => {
        await chooseLocale('th')
        await open()
        expect(label()).toBe('ข้อความบนปุ่ม')

        const field = document.querySelector('details#section-basics input.input') as HTMLInputElement
        await type(field, 'ดีพลอย')
        await chooseLocale('en', false)
        expect(label()).toBe('What the button says')
        expect((document.querySelector('details#section-basics input.input') as HTMLInputElement).value).toBe(
            'ดีพลอย'
        )

        await chooseLocale('th')
        expect(label()).toBe('ข้อความบนปุ่ม')
        expect((document.querySelector('details#section-basics input.input') as HTMLInputElement).value).toBe(
            'ดีพลอย'
        )
    })

    it('says an environment that is chosen and not there as missing, in Thai', async () => {
        await chooseLocale('th')
        await open({
            ...guarded,
            actions: [
                {
                    ...action,
                    availability: { releaseTypes: ['release'], environments: ['preview'] }
                }
            ]
        })

        const line = fold('availability')?.querySelector('summary')?.textContent ?? ''
        expect(line).toContain('ไม่พบ: preview')
        expect(line).not.toContain('missing: preview')
    })

    it('says what is to fix in Thai', async () => {
        await chooseLocale('th')
        server.localExecutors = kinds
        server.draft = draftAt(1, {
            ...guarded,
            actions: [{ ...action, availability: { releaseTypes: ['gone'], environments: ['production'] } }]
        })
        await render('/projects/web/configure/actions/deploy')
        await settle()

        expect(body()).toContain('ต้องแก้')
        expect(body()).toContain('ความพร้อมใช้งาน')
        // The line at the top quotes the first of what is wrong.
        const line = document.querySelector('.fault button')?.textContent
        expect(line).toContain('โปรเจกต์นี้ไม่มี Release type `gone`')
        expect(line).not.toContain('Unknown')
    })
})
