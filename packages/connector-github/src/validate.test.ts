// SPDX-License-Identifier: Apache-2.0
import { untold } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { validateWorkflowDispatch } from './executor.ts'
import { github } from './index.ts'

const config = { repo: 'acme/app', workflow: 'deploy.yml', ref: 'main' }
const codes = (input: Parameters<typeof validateWorkflowDispatch>[0]) => {
    const issues = validateWorkflowDispatch(input)
    // Every issue is named, and told nothing its English does not say.
    expect(issues.flatMap(untold)).toEqual([])

    return issues.map((issue) => `${issue.severity}:${issue.code}`)
}

describe('validateWorkflowDispatch', () => {
    it('accepts a complete config', () => {
        expect(codes({ config, mappingKeys: ['release_tag'], resultMode: 'callback' })).toEqual([])
    })

    it('reports each problem with its executor.github code', () => {
        expect(
            codes({ config: { repo: 'acme', ref: '' }, mappingKeys: [], resultMode: 'provider_status' })
        ).toEqual([
            'error:executor.github.invalid_repo',
            'error:executor.github.workflow_required',
            'error:executor.github.ref_required'
        ])
        expect(
            codes({
                config,
                mappingKeys: ['release version', 'a:b', '9lives', 'ok_name-1'],
                resultMode: 'manual'
            })
        ).toEqual([
            'error:executor.github.invalid_input_name',
            'error:executor.github.invalid_input_name',
            'error:executor.github.invalid_input_name'
        ])
        expect(
            codes({
                config,
                mappingKeys: ['grant-context', 'GRANT_CONTEXT', 'a-b', 'a_b'],
                resultMode: 'callback'
            })
        ).toEqual([
            'error:executor.github.reserved_input',
            'error:executor.github.reserved_input',
            'error:executor.github.input_name_collision'
        ])
        expect(
            codes({
                config: { ...config, includeGrantContext: false },
                mappingKeys: [],
                resultMode: 'provider_status'
            })
        ).toEqual(['warning:executor.github.correlation_needs_context'])
        expect(
            codes({
                config: { ...config, includeGrantContext: false },
                mappingKeys: [],
                resultMode: 'fire_and_forget'
            })
        ).toEqual([])
        expect(codes({ config, mappingKeys: ['grant_context'], resultMode: 'provider_status' })).toEqual([
            'error:executor.github.reserved_input'
        ])
        expect(
            codes({
                config,
                mappingKeys: Array.from({ length: 25 }, (_, i) => `k${i}`),
                resultMode: 'manual'
            })
        ).toEqual(['error:executor.github.too_many_inputs'])
        expect(
            codes({
                config: { ...config, includeGrantContext: false },
                mappingKeys: Array.from({ length: 25 }, (_, i) => `k${i}`),
                resultMode: 'callback'
            })
        ).toEqual(['error:executor.github.callback_needs_context'])
        expect(
            codes({
                config,
                mappingKeys: ['notes'],
                sampleValues: { notes: 'x'.repeat(60 * 1024) },
                resultMode: 'manual'
            })
        ).toEqual(['error:executor.github.inputs_too_large'])
        expect(
            codes({ config: { ...config, ref: 'refs/tags/v1' }, mappingKeys: [], resultMode: 'manual' })
        ).toEqual(['warning:executor.github.ref_is_tag'])
    })
})

describe('what names the sentence of too many inputs', () => {
    const named = (includeGrantContext: boolean, keys: number) =>
        validateWorkflowDispatch({
            config: { ...config, includeGrantContext },
            mappingKeys: Array.from({ length: keys }, (_, i) => `k${i}`),
            resultMode: 'manual'
        }).find((issue) => issue.code === 'executor.github.too_many_inputs')

    it.each([
        ['counting grant_context', true, 25, 'yes'],
        ['without grant_context', false, 26, 'no']
    ])('says it is %s', (_name, includeGrantContext, keys, context) => {
        const issue = named(includeGrantContext, keys)

        expect(issue?.words).toEqual({
            id: 'executor.github.too_many_inputs',
            params: { max: 25, n: 26, context }
        })
        expect(untold(issue ?? {})).toEqual([])
    })
})

describe('the check the module offers without a connection (CFG-502)', () => {
    const validate = github.validators?.['github.workflow_dispatch']
    const odd = [
        undefined,
        null,
        0,
        -1,
        1.5,
        true,
        '',
        'x',
        '{{ run.version }}',
        '${REPO}',
        [],
        [1],
        {},
        { a: 1 }
    ]

    it('is the one the executor has', () => {
        expect(validate).toBe(validateWorkflowDispatch)
    })

    it('answers any settings an import or a person can write, without throwing', () => {
        const whole = [...odd, '/'.repeat(100_000), `${'a/'.repeat(50_000)}b`]
        const settings = [
            ...whole,
            ...['repo', 'workflow', 'ref', 'includeGrantContext', '__proto__', 'toString'].flatMap((key) =>
                whole.map((value) => ({ ...config, [key]: value }))
            )
        ]

        for (const value of settings) {
            expect(() =>
                validate?.({ config: value, mappingKeys: ['__proto__', 'constructor'] })
            ).not.toThrow()
            expect(Array.isArray(validate?.({ config: value, mappingKeys: [] }))).toBe(true)
        }
    })
})

// Settings are templates, rendered when a run is dispatched: only what a template cannot change is judged.
describe('GitHub settings with templates', () => {
    const settings = (more: object) =>
        codes({ config: { ...config, ...more }, mappingKeys: [], resultMode: 'manual' })

    it.each([
        ['repo', 'acme/{{ project.slug }}'],
        ['repo', '{{ project.vars.OWNER }}/app'],
        ['repo', '{{ project.vars.REPO }}'],
        ['repo', 'acme-{{ environment.id }}/{{ project.slug }}-api'],
        ['workflow', 'deploy-{{ environment.id }}.yml'],
        ['workflow', '{{ inputs.workflow }}'],
        ['workflow', '{{ inputs.file | default("ci/deploy.yml") }}'],
        ['ref', '{{ release.ref }}'],
        ['ref', 'release/{{ release.tag }}'],
        // The template before it may give the owner and the `/`.
        ['repo', '{{ project.slug }}_app'],
        ['repo', '{{ project.vars.OWNER }}-org/app'],
        ['repo', 'acme/.{{ project.slug }}'],
        // Of a templated repo only the characters and the number of `/` are judged: the run says the rest.
        ['repo', 'acme_inc/{{ project.slug }}']
    ])('takes %s: %j', (key, value) => {
        expect(settings({ [key]: value })).toEqual([])
    })

    it.each([
        ['repo', 'https://github.com/{{ project.slug }}', 'executor.github.invalid_repo'],
        ['repo', 'acme/group/{{ project.slug }}', 'executor.github.invalid_repo'],
        ['repo', 'acme group/{{ project.slug }}', 'executor.github.invalid_repo'],
        ['repo', 'acme/\\{{ project.slug }}', 'executor.github.invalid_repo'],
        ['workflow', '.github/workflows/{{ inputs.file }}', 'executor.github.workflow_required'],
        ['includeGrantContext', '{{ inputs.context }}', 'executor.github.invalid_include_grant_context']
    ])('refuses %s: %j, whatever its templates give', (key, value, code) => {
        expect(settings({ [key]: value })).toEqual([`error:${code}`])
    })

    // None of them may read one, and the fix is not to set a value that is already set.
    it.each([
        ['repo', '{{ secrets.REPO }}', 'executor.github.invalid_repo'],
        ['repo', 'acme/{{ secrets.NAME }}', 'executor.github.invalid_repo'],
        ['workflow', '{{ secrets.WORKFLOW }}', 'executor.github.workflow_required'],
        ['ref', 'release/{{ secrets.REF }}', 'executor.github.ref_required']
    ])('says a secret cannot be used in %s: %j', (key, value, code) => {
        const issues = validateWorkflowDispatch({ config: { ...config, [key]: value }, mappingKeys: [] })

        expect(issues.map((issue) => issue.code)).toEqual([code])
        expect(issues[0]?.message).toContain(`A secret cannot be used in ${key}.`)
    })

    it('asks for no ref when none is written: the run reads the repository’s default branch', () => {
        const without = { repo: 'acme/other', workflow: 'deploy.yml' }

        expect(codes({ config: without, mappingKeys: [] })).toEqual([])
        // Only the repository is what to put right: no branch is missing beside it.
        expect(codes({ config: { ...without, repo: 'acme/web/' }, mappingKeys: [] })).toEqual([
            'error:executor.github.invalid_repo'
        ])
        expect(codes({ config: { ...without, ref: null }, mappingKeys: [] })).toEqual([
            'error:executor.github.ref_required'
        ])
    })

    it('warns of a ref written as a tag, whatever follows', () => {
        expect(settings({ ref: 'refs/tags/{{ release.tag }}' })).toEqual([
            'warning:executor.github.ref_is_tag'
        ])
    })
})
