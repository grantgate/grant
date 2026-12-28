// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Lock, Notify and Result sections in Thai, and a switch of language while a typed value is shown.
import { afterEach, describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { draftAt, render, scriptedPages, server, settle, type } from './project-pages.fixtures.tsx'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const draft = {
    ...starter,
    channels: [
        { id: 'ship', name: 'Ship', locale: 'th' },
        { id: 'ops', name: 'Ops', locale: 'en' }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['release'], environments: ['production'] },
            executor: { kind: 'manual.checklist', config: {} },
            lock: { scope: 'release', group: 'ship' },
            result: { mode: 'callback', timeout: '30m' },
            notify: [{ events: ['run.finished'], channels: ['ship'] }]
        }
    ]
}

const open = async (section: string) => {
    server.localExecutors = [{ kind: 'manual.checklist', name: 'Test workflow', settings: [] }]
    server.draft = draftAt(1, draft)
    await render(`/projects/web/configure/actions/deploy?section=${section}`)
    await settle()
}
const at = (section: string) => document.getElementById(`section-${section}`) as HTMLElement

afterEach(async () => {
    await chooseLocale('en', false)
})

describe('Lock, Notify and Result in Thai', () => {
    it('says the Lock section in Thai', async () => {
        await chooseLocale('th')
        await open('lock')

        expect(at('lock').textContent).toContain('รันพร้อมกันได้แค่ไหน')
        expect(at('lock').textContent).toContain('ครั้งละหนึ่ง Run ต่อ Release')
        expect(at('lock').textContent).toContain('กลุ่ม Lock')
        expect(at('lock').textContent).toContain('ไม่มี Action อื่นในกลุ่มนี้')
        expect(at('lock').textContent).toContain('การรันอีกครั้ง')
        expect(at('lock').textContent).toContain('เฉพาะหลังจากล้มเหลว')
    })

    it('says the Notify section in Thai', async () => {
        await chooseLocale('th')
        await open('notify')

        expect(at('notify').textContent).toContain('ช่องทาง')
        expect(at('notify').textContent).toContain('ต้องอนุมัติ')
        expect(at('notify').textContent).toContain('เริ่ม')
        expect(at('notify').textContent).toContain('จบ')
        expect(at('notify').textContent).toContain('ช่องทางที่เลือก')
    })

    it('says the Result section in Thai and keeps a typed timeout across a switch', async () => {
        await chooseLocale('th')
        await open('result')
        const field = () => at('result').querySelector('input.input') as HTMLInputElement

        expect(at('result').textContent).toContain('รู้ผลของ Run อย่างไร')
        expect(at('result').textContent).toContain('เลิกรอหลัง')
        expect(at('result').textContent).toContain('ชื่อเมื่อสำเร็จ')
        expect(at('result').textContent).toContain('เว้นว่าง')
        expect(field().value).toBe('30m')

        await type(field(), '45m')
        await chooseLocale('en', false)
        expect(at('result').textContent).toContain('Give up waiting after')
        expect(field().value).toBe('45m')

        await chooseLocale('th')
        expect(at('result').textContent).toContain('เลิกรอหลัง')
        expect(field().value).toBe('45m')
    })
})
