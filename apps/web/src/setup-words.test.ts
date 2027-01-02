// SPDX-License-Identifier: Apache-2.0
// The pure words of the setup checklist: names, lines, counts, completion and marks.

import { describe, expect, it } from 'vitest'
import type { SetupItem } from './api.ts'
import { i18n } from './i18n.ts'
import {
    blocksCompletion,
    completeLine,
    configurationLines,
    doneCount,
    itemLines,
    markOf,
    optionalNotBegun,
    refusedCount,
    setupNamesOf
} from './setup-words.ts'

const one = (key: SetupItem['key'], state: SetupItem['state'], facts: unknown, skippable = false) =>
    ({ key, state, skippable, facts }) as SetupItem

const document = {
    actions: [
        { id: 'deploy', label: 'Deploy to production' },
        { id: 'build', label: 'Build' }
    ],
    environments: [
        { id: 'production', name: 'Production' },
        { id: 'staging', name: 'Staging' }
    ],
    releaseTypes: [{ id: 'image', name: 'Container image' }],
    sources: [{ id: 'repo', repo: 'acme/web' }],
    channels: [{ id: 'chat', target: 'Acme releases' }]
}

const names = setupNamesOf(document)
const t = i18n.getFixedT(null, 'settings')

describe('the names facts use', () => {
    it('reads the label, name, repository and target of the document', () => {
        expect(names).toEqual({
            actions: { deploy: 'Deploy to production', build: 'Build' },
            environments: { production: 'Production', staging: 'Staging' },
            releaseTypes: { image: 'Container image' },
            sources: { repo: 'acme/web' },
            channels: { chat: 'Acme releases' }
        })
    })

    it('names a channel by its id where its target may be a credential', () => {
        const channels = [
            { id: 'url', kind: 'google_chat', target: 'https://hooks.example.test/T0/SECRETKEY' },
            { id: 'token', kind: 'google_chat', mode: 'webhook', target: 'AbC-SECRETKEY' },
            { id: 'room', kind: 'google_chat', target: 'spaces/AAAA' }
        ]

        expect(setupNamesOf({ channels }).channels).toEqual({
            url: 'url',
            token: 'token',
            room: 'spaces/AAAA'
        })
    })

    it('falls back to the id, and reads nothing from what is not a document', () => {
        expect(
            setupNamesOf({
                actions: [{ id: 'deploy', label: '' }, { id: 'build', label: 7 }, { label: 'No id' }],
                environments: 'not a list'
            })
        ).toMatchObject({
            actions: { deploy: 'deploy', build: 'build' },
            environments: {}
        })
        expect(setupNamesOf(null).actions).toEqual({})
        expect(setupNamesOf({ actions: [{ id: 'other' }] }).actions.other).toBe('other')
    })
})

describe('the counts and lines of a step', () => {
    it('counts the refused codes, not the refused things', () => {
        expect(
            refusedCount(
                one('source', 'not_done', {
                    count: 1,
                    unhealthy: [],
                    refused: [
                        { id: 'repo', codes: ['CFG-201', 'CFG-202'] },
                        { id: null, codes: ['CFG-203'] }
                    ]
                })
            )
        ).toBe(3)
        expect(refusedCount(one('workflow', 'not_known', { count: 1, problems: [] }))).toBe(0)
        expect(
            refusedCount(one('access', 'not_done', { count: 1, nobodyRuns: [], tooFewApprovers: [] }))
        ).toBe(0)
        expect(refusedCount(one('first_release', 'not_done', { tag: null }))).toBe(0)
        expect(refusedCount(one('publish', 'not_done', { revision: 2, errors: 2 }))).toBe(2)
        expect(refusedCount(one('source', 'not_done', undefined))).toBe(0)
    })

    it('says what a source, an action or a channel holds, with names and refused codes', () => {
        expect(
            itemLines(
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
                names,
                t
            )
        ).toEqual([
            '1 source.',
            'acme/web uses GitHub (acme), which is error.',
            'Publishing would refuse 2 things here.'
        ])
        expect(
            itemLines(
                one('first_action', 'not_done', {
                    count: 1,
                    unhealthy: [{ id: 'deploy', connection: null, status: 'missing' }],
                    refused: [{ id: 'deploy', codes: ['CFG-201'] }]
                }),
                names,
                t
            )
        ).toEqual([
            '1 action.',
            'Deploy to production has no connection.',
            'Publishing would refuse 1 thing here.'
        ])
        expect(
            itemLines(
                one('channels', 'not_done', {
                    count: 1,
                    unhealthy: [{ id: 'chat', connection: 'Google Chat', status: 'error' }],
                    refused: []
                }),
                names,
                t
            )
        ).toEqual(['1 channel.', 'Acme releases uses Google Chat, which is error.'])
        expect(
            itemLines(
                one('channels', 'not_done', {
                    count: 1,
                    unhealthy: [{ id: 'chat', connection: 'Google Chat', status: 'not_allowed' }],
                    refused: []
                }),
                names,
                t
            )
        ).toEqual([
            '1 channel.',
            'Acme releases uses Google Chat, which this project may not use. Ask an owner or admin of the organization to allow the project.'
        ])
        expect(
            itemLines(one('source', 'not_done', { count: 0, unhealthy: [], refused: [] }), names, t)
        ).toEqual(['No source yet.'])
    })

    it('says what environments and release types hold, and which releases reach none', () => {
        expect(
            itemLines(
                one('environments', 'done', { count: 2, names: ['Production', 'Staging'], refused: [] }),
                names,
                t
            )
        ).toEqual(['2 environments: Production, Staging.'])
        expect(
            itemLines(
                one('release_types', 'done', {
                    count: 1,
                    names: ['Container image'],
                    withoutSource: ['image'],
                    refused: []
                }),
                names,
                t
            )
        ).toEqual(['1 release type: Container image.', 'No release can reach: Container image.'])
    })

    it('says why a workflow is not known or does not fit, with names and inputs', () => {
        expect(itemLines(one('workflow', 'not_done', { count: 0, problems: [] }), names, t)).toEqual([
            'No action starts a GitHub workflow.'
        ])
        expect(itemLines(one('workflow', 'done', { count: 2, problems: [] }), names, t)).toEqual([
            '2 GitHub workflow actions take what they send.'
        ])
        expect(
            itemLines(
                one('workflow', 'not_known', {
                    count: 2,
                    problems: [
                        { action: 'deploy', reason: 'not_checked' },
                        { action: 'deploy', reason: 'missing_inputs', missing: ['tag'] }
                    ]
                }),
                names,
                t
            )
        ).toEqual([
            'Deploy to production: workflow files have not been checked yet.',
            'Deploy to production: the workflow does not take every input the action sends (tag).'
        ])
        expect(
            itemLines(
                one('workflow', 'not_done', {
                    count: 1,
                    problems: [{ action: 'build', reason: 'unsent_inputs', unsent: ['channel'] }]
                }),
                names,
                t
            )
        ).toEqual(['Build: the workflow needs inputs the action does not send (channel).'])
    })

    it('says who may press and approve, with names and no ids', () => {
        expect(
            itemLines(
                one('access', 'not_done', {
                    count: 2,
                    nobodyRuns: ['deploy'],
                    tooFewApprovers: [
                        { action: 'deploy', environment: 'production', required: 2, eligible: 0 },
                        { action: 'build', environment: null, required: 1, eligible: 1 }
                    ]
                }),
                names,
                t
            )
        ).toEqual([
            'No one can run: Deploy to production.',
            'Needs 2 eligible approvers for Deploy to production in Production (0 eligible).',
            'Needs 1 eligible approver for Build in any environment (1 eligible).'
        ])
        expect(
            itemLines(one('access', 'done', { count: 1, nobodyRuns: [], tooFewApprovers: [] }), names, t)
        ).toEqual(['Every action has someone who can run it.'])
    })

    it('says what publishing found, and what is not settled without facts', () => {
        expect(itemLines(one('publish', 'not_done', { revision: null, errors: 0 }), names, t)).toEqual([
            'Nothing is published yet.'
        ])
        expect(itemLines(one('publish', 'not_known', { revision: 2, errors: null }), names, t)).toEqual([
            'Published revision 2. Publishing was not checked.'
        ])
        expect(itemLines(one('publish', 'not_done', { revision: 2, errors: 2 }), names, t)).toEqual([
            'Publishing would refuse 2 things here.'
        ])
        expect(itemLines(one('first_release', 'not_done', { tag: null }), names, t)).toEqual([
            'No release yet.'
        ])
        expect(itemLines(one('first_release', 'done', { tag: 'v1.2.0' }), names, t)).toEqual([
            'Newest release: v1.2.0.'
        ])
        expect(itemLines(one('environments', 'not_known', undefined), names, t)).toEqual([
            'The configuration could not be read, so this step is not settled.'
        ])
    })

    it('says what the configuration was read from, and whether checks are used up', () => {
        expect(configurationLines({ from: 'draft', unreadable: [], checked: true }, t)).toEqual([
            'Read from the draft configuration.'
        ])
        expect(configurationLines({ from: null, unreadable: [], checked: true }, t)).toEqual([
            'Nothing is written yet.'
        ])
        expect(
            configurationLines({ from: null, unreadable: ['draft', 'published'], checked: false }, t)
        ).toEqual([
            'Could not read the draft and published configuration.',
            'Your checks are used up for this minute, so what publishing would refuse is not known. Load the page again in a minute.'
        ])
    })
})

describe('completion and marks', () => {
    it('lets an optional step nobody began pass, and blocks one that holds something', () => {
        expect(optionalNotBegun(one('source', 'not_done', { count: 0 }, true))).toBe(true)
        expect(optionalNotBegun(one('source', 'not_done', { count: 1 }, true))).toBe(false)
        expect(optionalNotBegun(one('source', 'not_done', { count: 0 }, false))).toBe(false)
        expect(optionalNotBegun(one('source', 'not_done', undefined, true))).toBe(true)

        expect(blocksCompletion(one('environments', 'done', { count: 1 }))).toBe(false)
        expect(blocksCompletion(one('environments', 'not_known', undefined))).toBe(false)
        expect(blocksCompletion(one('environments', 'not_done', { count: 0 }))).toBe(true)
        expect(blocksCompletion(one('source', 'not_done', { count: 0 }, true))).toBe(false)
        expect(blocksCompletion(one('source', 'not_done', { count: 1 }, true))).toBe(true)
        expect(blocksCompletion(one('source', 'not_known', undefined, true))).toBe(false)
    })

    it('counts what is done and says what complete means', () => {
        expect(
            doneCount([
                one('environments', 'done', {}),
                one('source', 'not_done', {}, true),
                one('publish', 'done', {})
            ])
        ).toBe(2)
        expect(completeLine(one('workflow', 'not_known', {}), t)).toBe(
            'Setup complete. The workflow files were not checked.'
        )
        expect(completeLine(one('access', 'not_known', {}), t)).toBe(
            'Setup complete. Who can press and approve is not known.'
        )
        expect(completeLine(undefined, t)).toBe('Setup complete.')
    })

    it('says the server reason when a workflow could not be checked rather than that it was unchecked', () => {
        const names = setupNamesOf({ actions: [{ id: 'deploy-production', label: 'Deploy to production' }] })
        const item = one('workflow', 'not_known', {
            count: 1,
            problems: [{ action: 'deploy-production', reason: 'rate_limited' }]
        })
        expect(completeLine(item, t, names)).toBe(
            'Setup complete. Deploy to production: workflow files could not all be checked now.'
        )
        expect(completeLine(item, t, names)).not.toContain('The workflow files were not checked.')
        expect(
            completeLine(
                one('workflow', 'not_known', {
                    count: 1,
                    problems: [{ action: 'deploy-production', reason: 'not_checked' }]
                }),
                t,
                names
            )
        ).toBe('Setup complete. The workflow files were not checked.')
    })

    it('gives each state its mark: open for not done, locked only for what is held back', () => {
        expect(markOf(one('environments', 'done', { count: 1 }), t)).toEqual({
            tone: 'pass',
            glyph: 'pass',
            word: 'Done'
        })
        expect(markOf(one('environments', 'not_done', { count: 0 }), t)).toEqual({
            tone: 'wait',
            glyph: 'queue',
            word: 'Not done'
        })
        expect(markOf(one('environments', 'not_known', undefined), t)).toEqual({
            tone: 'quiet',
            glyph: 'wait',
            word: 'Not known'
        })
        expect(markOf(one('source', 'not_done', { count: 0 }, true), t)).toEqual({
            tone: 'quiet',
            glyph: 'stop',
            word: 'Not set up'
        })
    })
})
