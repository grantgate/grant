// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noThenProperty: a rule of a configuration has a `then`
// A project with one rule, and the ways to look at its page and change it, for the tests of that page.
import { act } from 'react'
import { starterDocument } from '../draft-data.ts'
import { draftAt, render, sent, server, settle } from './project-pages.fixtures.tsx'

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const action = (id: string, label: string) => ({
    id,
    label,
    availability: { releaseTypes: ['release'], environments: ['production'] },
    executor: { kind: 'manual.checklist' }
})
export const patch = {
    id: 'patch',
    name: 'Patch releases',
    when: 'release.version.patch == 0',
    then: { recommend: 'deploy', warn: ['back'] },
    reason: 'A patch of 0.'
}
export const document_ = {
    ...starter,
    actions: [action('deploy', 'Deploy'), action('back', 'Roll back')],
    rules: [patch]
}
export const published = (document: unknown) => {
    server.published = { revisionId: 'r-0', number: 1, publishedAt: '2026-12-01T10:00:00.000Z', document }
}
export const open = async (document: unknown = document_, path = '/projects/web/configure/rules/patch') => {
    server.draft = draftAt(1, document)
    return render(path)
}

export const main = () => window.document.querySelector('main') as HTMLElement
export const page = () => main().textContent ?? ''
export const sentence = () => main().querySelector('.sentence')?.textContent
export const control = <Element extends HTMLElement>(label: string) => {
    // A label of its own for a field, not one that holds its box.
    const found = [...main().querySelectorAll('label')].find(
        (each) => each.htmlFor && each.textContent === label
    )
    if (!found) throw new Error(`No field "${label}" in: ${page()}`)
    return window.document.getElementById(found.htmlFor) as unknown as Element
}
export const box = (label: string) => control<HTMLTextAreaElement>(label)
export const tick = async (name: string) => {
    const found = [...main().querySelectorAll('label.check')].find((each) => each.textContent === name)
    const input = found?.querySelector('input')
    if (!input) throw new Error(`No box "${name}" in: ${page()}`)
    await act(async () => input.click())
    await settle()
}
export const choose = async (select: HTMLSelectElement, value: string) => {
    await act(async () => {
        select.value = value
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await settle()
}
export const leave = async (field: HTMLElement) => {
    await act(async () => {
        field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    await settle()
}
type Rules = Record<string, unknown>[]
export const saved = () =>
    (sent('PUT', '/draft').at(-1)?.body as { document: { rules: Rules } } | undefined)?.document.rules
export const asked = () =>
    sent('POST', '/rules/test').map((request) => request.body as { document: { rules: Rules } })
export const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': status < 400 ? 'application/json' : 'application/problem+json',
            ...headers
        }
    })

/** Chooses one of the two ways to write the condition. */
export const tab = async (name: 'Conditions' | 'Expression') => {
    const found = [...main().querySelectorAll('.seg label')].find((each) => each.textContent === name)
    const input = found?.querySelector('input')
    if (!input) throw new Error(`No tab "${name}" in: ${page()}`)
    await act(async () => input.click())
    await settle()
}
