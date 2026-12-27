// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { ActionOffer } from '../api.ts'
import { nextSteps } from './release-next.tsx'

const offer = (patch: Partial<ActionOffer> = {}): ActionOffer => ({
    id: 'ship',
    label: 'Ship',
    style: 'default',
    dangerous: false,
    recommended: false,
    recommendReason: null,
    warnings: [],
    inputs: [],
    confirm: null,
    reasonRequired: false,
    stepUp: false,
    approvalsRequired: 0,
    blocked: null,
    ...patch
})
const published = (executor: unknown) => ({
    revisionId: 'c-1',
    document: { actions: [{ id: 'other' }, { id: 'ship', executor }] }
})
const said = (steps: ReturnType<typeof nextSteps>) => steps.map(({ name, detail }) => [name, detail])
const what = (executor: unknown, revision = 'c-1') =>
    said(nextSteps(offer(), published(executor), revision))[0]

describe('what happens after Run is pressed', () => {
    it('is told in order: the passkey, the approvals, what runs, and where it shows', () => {
        const steps = nextSteps(
            offer({ stepUp: true, approvalsRequired: 2 }),
            published({
                kind: 'github.workflow_dispatch',
                config: { repo: 'acme/shop', workflow: 'deploy.yml', ref: 'main' }
            }),
            'c-1'
        )

        expect(said(steps)).toEqual([
            ['You confirm with your passkey', 'Asked if your last confirmation is more than 5 minutes old'],
            ['2 approvals are given', undefined],
            ['GitHub runs deploy.yml', 'On main, in acme/shop'],
            ['Its progress shows under Its runs', undefined]
        ])
    })

    it('names one approval as one, and says nothing of what is not asked for', () => {
        expect(
            said(nextSteps(offer({ approvalsRequired: 1 }), undefined, 'c-1')).map(([name]) => name)
        ).toEqual(['One approval is given', 'The action runs', 'Its progress shows under Its runs'])
        expect(said(nextSteps(offer(), undefined, 'c-1'))).toHaveLength(2)
    })

    it('says the default branch where none is named, and nothing of what a placeholder fills', () => {
        expect(
            what({ kind: 'github.workflow_dispatch', config: { repo: 'acme/shop', workflow: 'deploy.yml' } })
        ).toEqual(['GitHub runs deploy.yml', 'On the default branch, in acme/shop'])
        expect(
            what({
                kind: 'github.workflow_dispatch',
                config: { repo: '{{ release.fields.repo }}', workflow: '{{ x }}', ref: '{{ release.ref }}' }
            })
        ).toEqual(['GitHub runs its workflow', undefined])
    })

    it('begins what it shows with a capital, whichever part is left to show', () => {
        const config = { repo: 'acme/shop', workflow: 'deploy.yml', ref: '{{ release.ref }}' }

        expect(what({ kind: 'github.workflow_dispatch', config })).toEqual([
            'GitHub runs deploy.yml',
            'In acme/shop'
        ])
    })

    it('never says where a request goes, or what it carries', () => {
        expect(
            what({ kind: 'http.request', config: { url: 'https://hooks.acme.test/x', headers: {} } })
        ).toEqual(['Grant sends its HTTP request', undefined])
        expect(what({ kind: 'manual.checklist', config: {} })).toEqual([
            'Someone works through its checklist',
            undefined
        ])
        expect(what({ kind: 'argocd.sync', config: {} })).toEqual(['The action runs', undefined])
    })

    it('tells nothing of the action from a configuration other than the one it was offered by', () => {
        expect(what({ kind: 'http.request', config: {} }, 'c-2')).toEqual(['The action runs', undefined])
        expect(said(nextSteps(offer(), { revisionId: 'c-1', document: {} }, 'c-1'))[0]).toEqual([
            'The action runs',
            undefined
        ])
    })
})
