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
