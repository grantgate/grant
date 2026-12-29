// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// Removing a channel, and what keeps one, against a scripted server.
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { starterDocument } from '../draft-data.ts'
import { draftAt, render, scriptedPages, sent, server, settle } from './project-pages.fixtures.tsx'
import { asPublished } from './published.fixtures.ts'

scriptedPages()

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const chatId = '11111111-1111-4111-8111-111111111111'
const releases = {
    id: 'releases',
    name: 'Releases',
    kind: 'google_chat',
    connection: chatId,
    target: 'spaces/A'
}
const oncall = { id: 'oncall', name: 'On call', kind: 'google_chat', connection: chatId, target: 'spaces/B' }

const open = async (document: unknown) => {
    server.draft = draftAt(1, document)
    await render('/projects/web/configure/channels')
}
const button = (name: string) =>
    [...window.document.querySelectorAll('button')].find(
        (each) => (each.getAttribute('aria-label') ?? each.textContent) === name
    )
const click = async (name: string) => {
    const target = button(name)
    if (!target) throw new Error(`No button "${name}" in: ${window.document.body.textContent}`)
    await act(async () => target.click())
    await settle()
}
const dialog = () => window.document.querySelector('dialog')
const channels = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { channels: unknown[] } } | undefined)?.document
        .channels

describe('removing a channel', () => {
    it('asks, removes it and puts the keyboard on the next remove button', async () => {
        await open(asPublished({ ...starter, channels: [releases, oncall] }))
        await click('Remove Releases')
        expect(dialog()?.textContent).toContain('Remove Releases?')
        expect(sent('PUT', '/draft')).toHaveLength(0)
        await click('Remove')

        expect(channels()).toEqual([{ ...oncall, locale: 'en' }])
        expect(window.document.activeElement).toBe(button('Remove On call'))
        await click('Remove On call')
        await click('Remove')
        expect(channels()).toEqual([])
        expect(window.document.activeElement?.tagName).toBe('H1')
    })

    it('lists what names it instead, each by name', async () => {
        await open({
            ...starter,
            channels: [releases],
            project: { ...(starter.project as object), defaultChannel: 'releases' },
            routing: [{ id: 'all', name: 'Everything', when: 'true', channels: ['releases'] }],
            actions: [
                {
                    id: 'deploy',
                    label: 'Deploy',
                    availability: { releaseTypes: ['release'], environments: ['production'] },
                    executor: { kind: 'manual.checklist' },
                    notify: [{ events: ['run.started'], channels: ['releases'] }]
                }
            ],
            cards: [{ event: 'release.ready', channel: 'releases', blocks: [] }]
        })
        await click('Remove Releases')

        expect(dialog()?.textContent).toContain('Releases is still used')
        expect([...(dialog()?.querySelectorAll('li') ?? [])].map((each) => each.textContent)).toEqual([
            'It is the default channel. Choose another one first.',
            'The route Everything sends to it.',
            'The action Deploy also sends to it.',
            'A card template for release.ready is for it.'
        ])
        expect(
            dialog()?.querySelector('a[href="/projects/web/configure/actions/deploy?section=notify"]')
        ).not.toBeNull()
        expect(button('Remove')).toBeUndefined()
    })

    it.each([
        ['routes', { routing: [{ id: 'r', channels: 'releases' }] }],
        ['actions', { actions: [{ id: 'a', notify: { channels: ['releases'] } }] }],
        ['card templates', { cards: 'all' }]
    ])('keeps one that %s it cannot read may use', async (names, rest) => {
        await open({ ...starter, channels: [releases], ...rest })
        await click('Remove Releases')

        expect(dialog()?.textContent).toContain('Releases may still be used')
        expect(dialog()?.textContent).toContain(`Some of the ${names} are written so that`)
        expect(button('Remove')).toBeUndefined()
    })

    it('removes one of two that share an id, as the other stays for what names it', async () => {
        await open({
            ...starter,
            channels: [releases, { ...releases, name: 'Twin' }],
            project: { ...(starter.project as object), defaultChannel: 'releases' }
        })
        await click('Remove Twin')
        await click('Remove')

        expect(channels()).toEqual([releases])
    })
})
