// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// From arrival to retirement of a release type (03 §7.7), and what is written of enrichment.
import { parseConfig } from '@grantgate/config-model'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { chooseLocale } from '../i18n.ts'
import { movedClock } from './conditions.fixtures.tsx'
import { asStored, draftAt, render, scriptedPages, sent, server, settle } from './project-pages.fixtures.tsx'

scriptedPages()
movedClock()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const base = {
    id: 'mobile',
    name: 'Mobile',
    detection: { sources: [{ kind: 'api' }] },
    matching: { tagPattern: { value: 'mobile-v*' } }
}
const open = async (type: unknown = base) => {
    server.draft = draftAt(1, { ...starter, releaseTypes: [type] })
    await render('/projects/web/configure/release-types/mobile')
}
const main = () => window.document.querySelector('main') as HTMLElement
const page = () => main().textContent ?? ''
const field = (label: string) => {
    const found = [...main().querySelectorAll('label')].find((each) => each.textContent === label)
    if (!found?.control) throw new Error(`No field "${label}" in: ${page()}`)
    return found.control as HTMLInputElement
}
const click = async (label: string) => {
    await act(async () => field(label).click())
    await settle()
}
const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { releaseTypes: any[] } } | undefined)?.document
        .releaseTypes[0]

describe('from arrival to retirement', () => {
    it('shows what holds where nothing is written', async () => {
        await open()

        expect(field('As soon as it is announced').checked).toBe(true)
        expect(field('A newer release retires the older ones').checked).toBe(true)
        expect(field('Update the release').checked).toBe(true)
        expect(page()).toContain(
            'A release is ready as soon as it is announced. A newer one retires the older ones.'
        )
        expect(page()).not.toContain('does not fetch them yet')
    })

    it('writes what differs from that, and takes it out again', async () => {
        await open()

        await click('Once every required field is there')
        await click('A newer release retires the older ones')
        await click('Refuse a different build')
        expect(saved().lifecycle).toEqual({
            readyOn: 'fields_complete',
            supersede: false,
            reannounce: 'reject'
        })
        expect(page()).toContain('Older ones stay as they are. A different build of the same tag is refused.')

        await click('As soon as it is announced')
        await click('A newer release retires the older ones')
        await click('Update the release')
        expect(saved()).toEqual(base)
    })

    /** Publishes a type as the server stores it, with every default written out, and gives that. */
    const published = (type: unknown) => {
        const document = asStored({ ...starter, releaseTypes: [type] })
        server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }

        return document.releaseTypes[0]
    }

    it('takes nothing that publishing wrote for a choice, and comes back to it after every switch', async () => {
        const stored = published(base)
        await open(stored)

        expect(page()).not.toContain('set in the JSON')
        expect(sent('PUT', '/draft')).toHaveLength(0)

        await click('Once every required field is there')
        await click('As soon as it is announced')
        await click('A newer release retires the older ones')
        await click('A newer release retires the older ones')
        await click('Refuse a different build')
        await click('Update the release')

        expect(saved()).toEqual(stored)
        expect(parseConfig({ ...starter, releaseTypes: [saved()] }).issues).toEqual([])
    })

    it('takes commits read in a project with a source for what publishing writes', async () => {
        const stored = published(base)
        const sources = [{ id: 'repo', connection: 'gh', kind: 'github', repo: 'acme/web' }]
        const enrich = { ...stored?.enrich, commits: true }
        server.draft = draftAt(1, { ...starter, sources, releaseTypes: [{ ...stored, enrich }] })
        await render('/projects/web/configure/release-types/mobile')

        expect(page()).not.toContain('set in the JSON')
    })

    it('takes no commits read for a choice once the project has a source', async () => {
        // Published before the project had one, so that publishing wrote that none are read.
        const stored = published(base)
        expect(stored?.enrich).toMatchObject({ commits: false })
        const sources = [{ id: 'repo', connection: 'gh', kind: 'github', repo: 'acme/web' }]
        server.draft = draftAt(1, { ...starter, sources, releaseTypes: [stored] })
        await render('/projects/web/configure/release-types/mobile')

        expect(page()).not.toContain('set in the JSON')
    })

    it.each([[{ commits: true }], [{ maxCommits: 100 }], [{ issues: { pattern: 'ACME-\\d+' } }]])(
        'says of enrichment somebody chose that nothing fetches it: %j',
        async (enrich) => {
            await open(published({ ...base, enrich }))

            expect(page()).toContain('Grant does not fetch them yet.')
        }
    )

    it('leaves enrichment as written, and says that nothing fetches it', async () => {
        const enrich = { commits: true }
        await open({ ...base, enrich })

        expect(page()).toContain('Grant does not fetch them yet.')
        await click('Refuse a different build')
        expect(saved().enrich).toEqual(enrich)
    })

    it('does not write over a lifecycle of another kind', async () => {
        await open({ ...base, lifecycle: 'keep' })

        expect(page()).toContain('From arrival to retirement is written as something else in this draft.')
        expect(sent('PUT', '/draft')).toHaveLength(0)
    })

    it('is said in Thai', async () => {
        await chooseLocale('th', false)
        await open()

        expect(page()).toContain('Release พร้อมเมื่อใด')
        expect(page()).toContain('เมื่อ CI แจ้ง Tag เดิมอีกครั้ง')
        await chooseLocale('en', false)
    })
})
