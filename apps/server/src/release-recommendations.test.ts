// SPDX-License-Identifier: Apache-2.0
import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { parseVersion, type ReleaseRecord, releaseButtons, releasePlaces } from '@grantgate/core'
import type { ProjectRow } from '@grantgate/db'
import { describe, expect, it } from 'vitest'
import { releaseRecommendations } from './release-recommendations.ts'

const CONNECTION = '0193d1f2-0000-7000-8000-0000000000c9'
const NOW = new Date('2026-12-11T11:00:00Z')

const action = (id: string, environments: string[], more: object = {}) => ({
    id,
    label: id[0]?.toUpperCase() + id.slice(1),
    availability: { releaseTypes: ['web'], environments, releaseStatuses: ['ready'] },
    executor: { connection: CONNECTION, kind: 'http.request', config: { path: '/go' } },
    ...more
})

const rule = (id: string, then: object, more: object = {}) => ({
    id,
    name: id,
    when: 'true',
    // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
    then,
    reason: `Because ${id}.`,
    ...more
})

function configOf(change: (document: Record<string, any>) => void = () => {}) {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'production', name: 'Production', order: 2 },
            { id: 'staging', name: 'Staging', order: 1 }
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: [action('ship', ['staging', 'production']), action('hold', ['staging', 'production'])],
        rules: [rule('usual', { recommend: 'ship' })]
    }
    change(document)
    const parsed = parseConfig(document)

    if (!parsed.config) throw new Error(JSON.stringify(parsed.issues))

    return parsed.config
}

const version = parseVersion('v1.2.0', { scheme: 'semver' })
const release = {
    id: '0193d1f2-0000-7000-8000-0000000000e1',
    releaseTypeId: 'web',
    tag: 'v1.2.0',
    version,
    commitSha: null,
    ref: null,
    url: null,
    status: 'ready',
    source: 'api',
    fields: {},
    revision: 1,
    readyAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    supersededBy: null,
    authors: [],
    changes: [],
    changesCount: 0,
    buildUrl: null
} as unknown as ReleaseRecord
const project = { id: '0193d1f2-0000-7000-8000-0000000000b1', slug: 'web', name: 'Web' } as ProjectRow

const recommended = (change?: (document: Record<string, any>) => void) =>
    releaseRecommendations({ deploymentRuns: [], release, config: configOf(change), project, now: NOW })
const names = (change?: (document: Record<string, any>) => void) =>
    recommended(change).map(({ name }) => name)

describe('what a release card says is recommended', () => {
    it('names the action for each environment, in the environments’ order, with the rule’s reason', () => {
        expect(recommended()).toEqual([
            {
                name: 'Ship · Staging',
                actionId: 'ship',
                actionLabel: 'Ship',
                environmentId: 'staging',
                environmentName: 'Staging',
                reason: 'Because usual.'
            },
            expect.objectContaining({ name: 'Ship · Production' })
        ])
    })

    it('takes the first rule that recommends, for each environment by itself', () => {
        expect(
            names((document) => {
                document.rules.unshift(
                    rule('careful', { recommend: 'hold' }, { appliesTo: { environments: ['production'] } })
                )
            })
        ).toEqual(['Ship · Staging', 'Hold · Production'])
    })

    it.each(['hide', 'disable'])('leaves out an action that a rule would %s', (outcome) => {
        expect(
            names((document) => {
                document.rules.push(
                    rule('stop', { [outcome]: ['ship'] }, { appliesTo: { environments: ['production'] } })
                )
            })
        ).toEqual(['Ship · Staging'])
    })

    it('leaves in one a rule only warns of', () => {
        expect(names((document) => document.rules.push(rule('mind', { warn: ['ship'] })))).toHaveLength(2)
    })

    it('leaves out an action that cannot be run there', () => {
        expect(
            names((document) => {
                document.actions[0].availability.environments = ['staging']
            })
        ).toEqual(['Ship · Staging'])
        expect(
            names((document) => {
                document.actions[0].availability.visibleWhen = 'environment.id != "staging"'
            })
        ).toEqual(['Ship · Production'])
    })

    it('leaves out an action that a rule it cannot judge would have stopped', () => {
        expect(
            names((document) => {
                document.rules.push(
                    rule('broken', { disable: ['ship'] }, { when: 'release.fields.missing == "x"' })
                )
            })
        ).toEqual([])
    })

    it('recommends nothing where the calendar cannot be read', () => {
        const config = configOf()
        // More dates than any configuration may hold.
        Object.assign(config.environments[0] as object, { policies: { freezeDates: Array(10_000) } })

        expect(
            releaseRecommendations({ deploymentRuns: [], release, config, project, now: NOW }).map(
                ({ name }) => name
            )
        ).toEqual(['Ship · Staging'])
    })

    it('names an action that runs in no environment by itself', () => {
        expect(
            names((document) => {
                document.actions = [action('tell', [])]
                document.rules = [rule('usual', { recommend: 'tell' })]
            })
        ).toEqual(['Tell'])
    })

    it('says the same of places handed in, which the buttons have asked already', () => {
        const config = configOf((document) => {
            document.actions[0].availability.visibleWhen = 'release.tag.startsWith("v1")'
            document.rules.push(
                rule('held', { disable: ['hold'] }, { when: 'environment.id == "production"' })
            )
        })
        const places = releasePlaces({ deploymentRuns: [], release, config, project, now: NOW })
        releaseButtons({ deploymentRuns: [], release, config, project, now: NOW, revision: 1, places })

        const handed = releaseRecommendations({
            deploymentRuns: [],
            release,
            config,
            project,
            now: NOW,
            places
        })

        expect(handed).toEqual(
            releaseRecommendations({ deploymentRuns: [], release, config, project, now: NOW })
        )
        expect(handed).toHaveLength(2)
    })

    it('says nothing where no rule recommends', () => {
        expect(names((document) => (document.rules = []))).toEqual([])
    })
})
