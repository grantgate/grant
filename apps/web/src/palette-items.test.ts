// SPDX-License-Identifier: Apache-2.0
// What the palette offers, finds and the order it draws: the pure half of the palette.
import { describe, expect, it } from 'vitest'
import en from '../locales/en/common.json'
import type { Me } from './api.ts'
import type { FrameLabelKey } from './frame-pages.ts'
import { grouped, itemsOf, matching } from './palette-items.ts'

const me = (permissions: string[] = []): Me => ({
    user: { id: 'u-1', email: 'alice@acme.test', name: 'Alice', isInstanceAdmin: false },
    organizations: [{ id: 'o-1', name: 'Acme', slug: 'acme' }],
    activeOrganizationId: 'o-1',
    workingOrganizationId: 'o-1',
    permissions: permissions as Me['permissions']
})
const document = {
    actions: [
        { id: 'deploy', label: 'Deploy' },
        { id: 'deploy', label: 'Second deploy' }
    ],
    rules: [
        { id: 'patch', name: 'Patches' },
        { id: 'patch', name: 'Second patches' }
    ],
    releaseTypes: []
}
const words = (key: FrameLabelKey) => {
    const [, word] = key.split('.') as [string, keyof typeof en.nav]

    return en.nav[word]
}
const items = (over: Parameters<typeof itemsOf>[0] extends infer P ? Partial<P> : never = {}) =>
    itemsOf({
        name: words,
        me: me(),
        project: 'web',
        organization: 'o-1',
        projects: [{ id: 'p-1', slug: 'web', name: 'Web' }],
        document,
        releases: [],
        passkey: false,
        ...over
    })
const names = (group: { items: { label: string }[] }) => group.items.map((each) => each.label)

describe('what the palette offers', () => {
    it('offers each action and rule once, the first twin, and the shared pages', () => {
        const found = items()

        expect(found.filter((each) => each.id === 'action-deploy')).toHaveLength(1)
        expect(found.find((each) => each.id === 'action-deploy')?.label).toBe('Deploy')
        expect(found.find((each) => each.id === 'rule-patch')?.label).toBe('Patches')
        expect(found.some((each) => each.id === 'connections')).toBe(true)
    })

    it('offers each release type that has an id, by its name', () => {
        const releaseTypes = [{ id: 'mobile', name: 'Mobile' }, { name: 'No id' }]
        const found = items({ document: { releaseTypes } })

        expect(found.filter((each) => each.hint === 'Release type')).toEqual([
            {
                id: 'release-type-mobile',
                group: 'This project',
                label: 'Mobile',
                hint: 'Release type',
                to: '/projects/$project/configure/release-types/$type',
                params: { project: 'web', type: 'mobile' }
            }
        ])
    })

    it('offers the organization and the project Audit pages apart', () => {
        const found = items({ me: me(['audit.read']) })

        expect(found.some((each) => each.id === 'audit' && each.to === '/audit')).toBe(true)
        expect(
            found.some((each) => each.id === 'project-audit' && each.to === '/projects/$project/audit')
        ).toBe(true)
    })

    it('offers project Access only where the project role may manage it', () => {
        expect(items().some((each) => each.id === 'access')).toBe(false)
        expect(
            items({ projectPermissions: ['project.access.manage'] }).some((each) => each.id === 'access')
        ).toBe(true)
    })

    it('offers pages the person may open, and Passkeys without an organization', () => {
        const withTokens = items({ me: me(['token.manage']), passkey: true })
        expect(withTokens.some((each) => each.id === 'tokens')).toBe(true)
        expect(withTokens.some((each) => each.id === 'passkeys')).toBe(true)

        const home = items({ organization: undefined, project: undefined, projects: [], passkey: true })
        expect(home.map((each) => each.id)).toEqual(['passkeys'])
        expect(items({ organization: undefined, projects: [], passkey: false })).toEqual([])
    })
})

describe('how the palette searches and orders', () => {
    it('finds every word in the label, hint or group, best match first', () => {
        const found = matching(items(), 'patch')
        expect(found.map((each) => each.label)).toEqual(['Patches'])
        expect(matching(items(), 'zzz')).toEqual([])
    })

    it('draws groups by their best match, items by rank within each', () => {
        const drawn = grouped(items(), 'p', true)
        expect(drawn.map((each) => each.name)).toEqual(['This project', 'Elsewhere', 'Projects'])
        expect(names(drawn[0] as { items: { label: string }[] })[0]).toBe('Patches')
        const flat = drawn.flatMap((each) => names(each))
        expect(flat.slice(0, 3)).toEqual(['Patches', 'Deploy', 'Export'])
    })

    it('puts this project first with no query, then projects, then elsewhere', () => {
        expect(grouped(items(), '', true).map((each) => each.name)).toEqual([
            'This project',
            'Projects',
            'Elsewhere'
        ])
        expect(grouped(items(), '', false).map((each) => each.name)).toEqual(['Projects', 'Elsewhere'])
    })
})
