// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The setup checklist in Thai: its steps and marks, a refusal, and a switch while the editor holds text.

import { afterEach, describe, expect, it } from 'vitest'
import type { SetupChecklistAnswer, SetupItem } from '../api.ts'
import { chooseLocale, i18n } from '../i18n.ts'
import {
    button,
    container,
    draftAt,
    press,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const one = (key: SetupItem['key'], state: SetupItem['state'], facts: unknown, skippable = false) =>
    ({ key, state, skippable, facts }) as SetupItem

const mixed = (): SetupChecklistAnswer => ({
    configuration: { from: 'draft', unreadable: [], checked: true },
    items: [
        one(
            'source',
            'not_done',
            {
                count: 1,
                unhealthy: [{ id: 'repo', connection: 'GitHub (acme)', status: 'error' }],
                refused: [{ id: 'repo', codes: ['CFG-201', 'CFG-202'] }]
            },
            true
        ),
        one('environments', 'done', { count: 2, names: ['Production', 'Staging'], refused: [] }),
        one('release_types', 'done', {
            count: 1,
            names: ['Container image'],
            withoutSource: [],
            refused: []
        }),
        one('first_action', 'done', { count: 2, unhealthy: [], refused: [] }),
        one('workflow', 'not_known', {
            count: 2,
            problems: [{ action: 'deploy-production', reason: 'not_checked' }]
        }),
        one('channels', 'not_done', { count: 0, unhealthy: [], refused: [] }, true),
        one('access', 'not_done', {
            count: 2,
            nobodyRuns: ['deploy-production'],
            tooFewApprovers: []
        }),
        one('publish', 'done', { revision: 2, errors: 0 }),
        one('first_release', 'not_done', { tag: null })
    ]
})

const editor = () => container.querySelector('textarea.input--code') as HTMLTextAreaElement

describe('the setup checklist in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says its steps, marks and help in Thai', async () => {
        server.draft = draftAt(2, { actions: [{ id: 'deploy-production', label: 'Deploy to production' }] })
        server.setupChecklist = mixed()
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        expect(container.textContent).toContain('ตั้งค่าโปรเจกต์นี้')
        expect(container.textContent).toContain('เชื่อม source')
        expect(container.textContent).toContain('ยังไม่เสร็จ')
        expect(container.textContent).toContain('ดูปัญหา')
        expect(button('ตรวจไฟล์ workflow')).toBeDefined()
        expect(container.querySelector('a[href="/connections"]')?.textContent).toBe('Connections')
        expect(i18n.getFixedT(null, 'settings')('checklist.connections')).toBe('Connections')

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('Set up this project')
        expect(container.textContent).toContain('Connect a source')
        expect(container.textContent).toContain('Not done')
        expect(button('Check workflow files')).toBeDefined()
    })

    it('says a refusal in Thai and keeps the editor text through a switch', async () => {
        server.draft = draftAt(2, { v: 2 })
        server.setupChecklistProblem = {
            status: 429,
            body: { code: 'rate_limited', detail: 'Too many checklist reads. Wait a minute.' }
        }
        await chooseLocale('th')
        await render('/projects/web')
        await settle()

        expect(container.textContent).toContain('Too many checklist reads.')
        expect(button('ลองอีกครั้ง')).toBeDefined()

        server.setupChecklist = mixed()
        server.setupChecklistProblem = null
        await press('ลองอีกครั้ง')
        expect(container.textContent).toContain('ตั้งค่าโปรเจกต์นี้')
        await type(editor(), '{"v":3}')

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('Set up this project')
        expect(editor().value).toBe('{"v":3}')
    })
})
