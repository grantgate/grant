// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The projects page in Thai: its list, its form, a refusal and a switch while a name is typed.

import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { chooseLocale } from '../i18n.ts'
import {
    alert,
    button,
    container,
    render,
    scriptedPages,
    server,
    settle,
    type
} from './project-pages.fixtures.tsx'

scriptedPages()

const fields = () => [...container.querySelectorAll('form input:not([type])')] as HTMLInputElement[]

describe('the projects page in Thai', () => {
    afterEach(async () => {
        await chooseLocale('en', false)
    })

    it('says the list and the form in Thai, and keeps a typed name when the language switches', async () => {
        server.projects = []
        await chooseLocale('th')
        await render('/projects')
        await settle()

        expect(container.textContent).toContain('องค์กรนี้ยังไม่มีโปรเจกต์')
        expect(container.textContent).toContain('โปรเจกต์ใหม่')
        expect(button('สร้างโปรเจกต์')).toBeDefined()
        await type(fields()[0] as HTMLInputElement, 'ร้านของเรา')

        await chooseLocale('en', false)
        await settle()
        expect(container.textContent).toContain('This organization has no project yet.')
        expect(button('Create project')).toBeDefined()
        expect(fields()[0]?.value).toBe('ร้านของเรา')
    })

    it('passes on the server words of a refusal among Thai ones', async () => {
        server.createProblem = {
            status: 409,
            body: {
                code: 'project.slug_taken',
                detail: 'This organization already has a project web. Choose another slug.'
            }
        }
        await chooseLocale('th')
        await render('/projects')
        await settle()

        const [name, slug] = fields()
        await type(name as HTMLInputElement, 'Shop')
        await type(slug as HTMLInputElement, 'shop')
        await act(async () => container.querySelector('form')?.requestSubmit())
        await settle()

        expect(alert()).toContain('already has a project web')
        expect(container.textContent).toContain('สร้างโปรเจกต์')
    })
})
