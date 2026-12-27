// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { validateWorkflowDispatch } from './executor.ts'
import { WORKFLOW_DISPATCH_SETTINGS } from './settings.ts'

const config = { repo: 'acme/web', workflow: 'deploy.yml' }
const said = (includeGrantContext?: unknown) =>
    validateWorkflowDispatch({
        config: { ...config, ...(includeGrantContext !== undefined && { includeGrantContext }) },
        mappingKeys: [],
        resultMode: 'callback'
    })

describe('the declared settings of github.workflow_dispatch', () => {
    // The default has to be what leaving the setting out does: a form shows it as set.
    it('declare for includeGrantContext what leaving it out means', () => {
        const declared = WORKFLOW_DISPATCH_SETTINGS.find(({ key }) => key === 'includeGrantContext')?.default

        expect(declared).toBe(true)
        expect(said()).toEqual(said(declared))
        expect(said()).not.toEqual(said(!declared))
    })
})
