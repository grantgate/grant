// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Revision history and archiving in Thai: an empty history, a refusal, and a switch while the archive question stands.

import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    button,
    container,
    draftAt,
    press,
    render,
    scriptedPages,
    server,
    settle
} from './project-pages.fixtures.tsx'

scriptedPages()

describe('revision history and archive in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says an empty revision history in Thai', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.revisions = []
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await press('แสดงประวัติรุ่น')

        expect(container.textContent).toContain('ยังไม่มีรุ่นที่ Publish')
        expect(button('ซ่อนประวัติรุ่น')).toBeDefined()
    })

    it('passes on a refused history read and offers the Thai retry', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.historyProblem = {
            status: 500,
            body: { code: 'config.history_unavailable', detail: 'The history store is down.' },
            times: 5
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await press('แสดงประวัติรุ่น')

        expect(container.textContent).toContain('โหลดประวัติการตั้งค่าไม่ได้')
        expect(button('ลองโหลดประวัติรุ่นอีกครั้ง')).toBeDefined()
    })

    it('asks the archive question in Thai, and keeps it when the language switches', async () => {
        server.draft = draftAt(2, { v: 2 })
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await press('Archive โปรเจกต์')

        expect(container.textContent).toContain('Archive Web หรือไม่?')
        expect(container.textContent).toContain('โปรเจกต์ที่ Archive แล้วจะไม่เริ่มสิ่งใหม่')
        expect(button('เก็บโปรเจกต์ไว้')).toBeDefined()

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('Archive Web?')
        expect(button('Keep the project')).toBeDefined()
    })

    it('passes on the server words when archiving is refused', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.archiveProblem = {
            status: 403,
            body: { code: 'auth.forbidden', detail: 'Your role cannot archive this project.' }
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()
        await press('Archive โปรเจกต์')
        await press('Archive โปรเจกต์')

        expect(container.textContent).toContain('Your role cannot archive this project.')
    })
})
