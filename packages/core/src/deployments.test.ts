// SPDX-License-Identifier: Apache-2.0
import { type ProjectConfig, parseConfig } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { type DeploymentRun, deploymentsOf, readsDeployments, succeededEnvironments } from './deployments.ts'

const action = (id: string) => ({
    id,
    label: id,
    availability: { releaseTypes: ['app'], environments: ['staging', 'production'] },
    executor: { kind: 'manual.checklist', config: { items: ['Done'] } }
})

const parsed = parseConfig({
    schemaVersion: 1,
    project: { name: 'Web', slug: 'web' },
    sources: [],
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production' }
    ],
    releaseTypes: [
        {
            id: 'app',
            name: 'App',
            version: { scheme: 'semver' },
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions: [action('deploy'), action('smoke'), { ...action('lint'), deploys: false }],
    rules: []
})
if (!parsed.config) throw new Error(JSON.stringify(parsed.issues))
const config: ProjectConfig = parsed.config

const release = { id: 'r1', revision: 2, releaseTypeId: 'app' }
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute))

let number = 0
/** A run that ended at minute `number`, unless it goes on. */
const run = (over: Partial<DeploymentRun> = {}): DeploymentRun => {
    number += 1
    const status = over.status ?? 'succeeded'

    return {
        releaseId: 'r1',
        environmentId: 'staging',
        actionId: 'deploy',
        releaseRevision: 2,
        number,
        status,
        finishedAt: status === 'running' || status === 'queued' ? null : at(number),
        ...over
    }
}

const staging = (...runs: DeploymentRun[]) => deploymentsOf(config, release, runs).staging
const nowhere = { status: null, runNumber: null, finishedAt: null }
const of = ({ status, number, finishedAt }: DeploymentRun) => ({ status, runNumber: number, finishedAt })

describe('deploymentsOf', () => {
    it('has every environment of the configuration, with nothing where no run counts', () => {
        expect(deploymentsOf(config, release, [])).toEqual({ staging: nowhere, production: nowhere })
        expect(succeededEnvironments(deploymentsOf(config, release, []))).toEqual([])
    })

    it('says what the last run there came to, in whatever order they are given', () => {
        const first = run({ status: 'failed' })
        const second = run()

        expect(staging(second, first)).toEqual(of(second))
        expect(staging(first, second)).toEqual(of(second))
        expect(succeededEnvironments(deploymentsOf(config, release, [second]))).toEqual(['staging'])
    })

    it('goes by when a run ended, not by its number', () => {
        const later = run({ status: 'failed', finishedAt: at(100) })
        const newer = run({ finishedAt: at(50) })

        expect(staging(later, newer)).toEqual(of(later))
    })

    it('takes a run that goes on as later than every ended one, with no end', () => {
        const going = run({ status: 'running' })
        const newer = run({ finishedAt: at(100) })

        expect(staging(going, newer)).toEqual({
            status: 'running',
            runNumber: going.number,
            finishedAt: null
        })
        const queued = run({ status: 'queued' })
        expect(staging(going, queued)?.runNumber).toBe(queued.number)
    })

    it('has nothing where an earlier build was last there, whatever this build did before', () => {
        const current = run()
        const earlier = run({ releaseRevision: 1 })

        expect(staging(current, earlier)).toEqual(nowhere)
        expect(staging(run({ releaseRevision: 1 }))).toEqual(nowhere)
        expect(staging(run({ releaseRevision: null }))).toEqual(nowhere)
        const again = run()
        expect(staging(current, earlier, again)).toEqual(of(again))
    })

    it('is not covered by the success of another action, and names the run that holds it', () => {
        const failed = run({ status: 'failed' })
        const smoke = run({ actionId: 'smoke' })

        expect(staging(failed, smoke)).toEqual(of(failed))

        const again = run()
        expect(staging(failed, smoke, again)).toEqual(of(again))
    })

    it('names the latest of the actions that did not succeed', () => {
        const deploy = run({ status: 'timed_out' })
        const smoke = run({ actionId: 'smoke', status: 'cancelled' })

        expect(staging(deploy, smoke, run({ actionId: 'other' }))).toEqual(of(smoke))
    })

    it('does not hold an action’s failure of an earlier build against this one', () => {
        const old = run({ status: 'failed', releaseRevision: 1 })
        const smoke = run({ actionId: 'smoke' })

        expect(staging(old, smoke)).toEqual(of(smoke))
    })

    it('judges an action no longer configured by what happened last alone', () => {
        const gone = run({ actionId: 'gone', status: 'failed' })

        expect(staging(gone)).toEqual(of(gone))
        const later = run()
        expect(staging(gone, later)).toEqual(of(later))
    })

    // Nothing could run it again there, so it must not hold the environment for good.
    it.each([
        ['that environment', { environments: ['production'] }],
        ['releases of this type', { releaseTypes: ['other'] }]
    ])('judges an action no longer offered for %s by what happened last alone', (_, change) => {
        const changed: ProjectConfig = {
            ...config,
            actions: config.actions.map((each) =>
                each.id === 'smoke' ? { ...each, availability: { ...each.availability, ...change } } : each
            )
        }
        const here = (...runs: DeploymentRun[]) => deploymentsOf(changed, release, runs).staging
        const smoke = run({ actionId: 'smoke', status: 'failed' })

        expect(here(smoke)).toEqual(of(smoke))
        const deploy = run()
        expect(here(smoke, deploy)).toEqual(of(deploy))
        // One that is still offered there does hold.
        const failed = run({ status: 'failed' })
        expect(here(failed, run({ actionId: 'smoke' }))).toEqual(of(failed))
    })

    // A removed `smoke` may have been one that only tests: its success must not open what waits for a deploy.
    it.each([
        ['smoke', 'deleted', []],
        ['smoke', 'renamed', ['smoke-test']],
        ['deploy', 'deleted', []],
        ['deploy', 'renamed', ['ship-it']]
    ])('takes nothing from a success of this build once %s is %s', (id, _, renamed) => {
        const old = config.actions.find((each) => each.id === id) as ProjectConfig['actions'][number]
        const changed: ProjectConfig = {
            ...config,
            actions: [
                ...config.actions.filter((each) => each !== old),
                ...renamed.map((to) => ({ ...old, id: to }))
            ]
        }
        const here = (...runs: DeploymentRun[]) => deploymentsOf(changed, release, runs).staging
        const gone = run({ actionId: id })

        expect(here(gone)).toEqual(nowhere)
        for (const to of renamed) {
            const again = run({ actionId: to })
            expect(here(gone, again)).toEqual(of(again))
        }
    })

    it('passes over a removed action’s success, whatever a configured action came to', () => {
        const failed = run({ status: 'failed' })
        expect(staging(failed, run({ actionId: 'gone' }))).toEqual(of(failed))

        const deployed = run()
        expect(staging(deployed, run({ actionId: 'gone' }))).toEqual(of(deployed))
    })

    it('still counts a removed action’s run that did not succeed, and one of an earlier build', () => {
        const deployed = run()
        const going = run({ actionId: 'gone', status: 'running' })
        expect(staging(deployed, going)?.status).toBe('running')

        const failed = run({ actionId: 'gone', status: 'failed' })
        expect(staging(deployed, failed)).toEqual(of(failed))

        expect(staging(deployed, run({ actionId: 'gone', releaseRevision: 1 }))).toEqual(nowhere)
    })

    it('passes over every run of an action that deploys nothing', () => {
        const lint = (over: Partial<DeploymentRun> = {}) => run({ actionId: 'lint', ...over })

        expect(staging(lint())).toEqual(nowhere)
        const deployed = run()
        expect(staging(deployed, lint({ status: 'failed' }))).toEqual(of(deployed))
        expect(staging(deployed, lint({ status: 'running' }))).toEqual(of(deployed))
        // Nor does it say that a later build was there.
        const old = run({ releaseRevision: 1 })
        expect(staging(old, lint())).toEqual(nowhere)
    })

    it('passes over other releases and environments the configuration has not', () => {
        const runs = [run({ releaseId: 'r2' }), run({ environmentId: 'gone' })]

        expect(deploymentsOf(config, release, runs)).toEqual({ staging: nowhere, production: nowhere })
    })
})

describe('readsDeployments', () => {
    const read = 'release.deployments.staging.status != "succeeded"'
    const plain = config.actions[0] as ProjectConfig['actions'][number]
    type Input = ProjectConfig['actions'][number]['inputs'][number]
    const withInput = (input: object) => ({ inputs: [{ visibleWhen: null, ...input } as Input] })
    const shown = (visibleWhen: string) => ({ availability: { ...plain.availability, visibleWhen } })
    const rule = (when: string) => [{ when } as ProjectConfig['rules'][number]]

    it.each<[string, Partial<typeof plain>, ProjectConfig['rules']]>([
        ['a rule names them', {}, rule(read)],
        ['a rule names where it has succeeded', {}, rule('"staging" in release.succeededEnvironments')],
        ['the action’s visibleWhen names them', shown(read), []],
        ['an input’s visibleWhen names them', withInput({ visibleWhen: read }), []],
        ['an input’s default names them', withInput({ default: { expr: read } }), []]
    ])('is true where %s', (_, change, rules) => {
        expect(readsDeployments({ ...config, rules }, { ...plain, ...change })).toBe(true)
    })

    it('is false where no condition of the run does', () => {
        const written = withInput({ default: 'release.deployments' })

        expect(readsDeployments({ ...config, rules: rule('release.tag == "v1"') }, plain)).toBe(false)
        expect(readsDeployments(config, { ...plain, ...written })).toBe(false)
    })
})
