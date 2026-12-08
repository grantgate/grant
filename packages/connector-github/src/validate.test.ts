// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { validateWorkflowDispatch } from './executor.ts'

const config = { repo: 'acme/app', workflow: 'deploy.yml', ref: 'main' }
const codes = (input: Parameters<typeof validateWorkflowDispatch>[0]) =>
    validateWorkflowDispatch(input).map((issue) => `${issue.severity}:${issue.code}`)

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
