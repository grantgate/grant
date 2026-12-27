// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { starterDocument } from './draft-data.ts'
import { keyed } from './draft-document.ts'
import { browserCheck, issuesAt, itemStep, located } from './draft-issues.ts'

const starter = starterDocument(1, { slug: 'web', name: 'Web' })
const action = (id: string, environment = 'production') => ({
    id,
    label: id,
    availability: { releaseTypes: ['release'], environments: [environment] },
    executor: { kind: 'manual.checklist', config: { items: ['Tell the team'] } }
})
let count = 0
const document = keyed(
    { ...starter, actions: [action('publish'), action('ota', 'nowhere')] },
    () => `k${++count}`
) as { actions: unknown[] }
const errors = (of: unknown) => browserCheck(of).filter((issue) => issue.severity === 'error')

describe('issues of a draft', () => {
    it('finds in the browser what the model does not take, and what points nowhere', () => {
        expect(errors(starter)).toEqual([])
        expect(errors({ ...starter, environments: 'none' }).map((issue) => issue.path)).toContain(
            'environments'
        )
        expect(errors(document).map((issue) => issue.path)).toEqual([
            'actions[ota].availability.environments[0]'
        ])
    })

    it('matches an issue to its item, wherever it stands in the list', () => {
        const found = located(document, errors(document))
        const ota = itemStep(document, ['actions'], 'ota') as never
        const publish = itemStep(document, ['actions'], 'publish') as never

        expect(issuesAt(found, ['actions', ota])).toHaveLength(1)
        expect(found[0]?.at).toEqual(['actions', ota, 'availability', 'environments', '0'])
        expect(issuesAt(found, ['actions'])).toHaveLength(1)
        expect(issuesAt(found, ['actions', publish])).toEqual([])

        // The same list the other way around: the issue stays with its action.
        const turned = { ...document, actions: [...document.actions].reverse() }
        const again = located(turned, errors(turned))

        expect(issuesAt(again, ['actions', ota])).toHaveLength(1)
    })

    it('passes over an entry of a list that is no item', () => {
        const item = keyed({ actions: [{ id: 'a' }] }, () => 'k1') as { actions: unknown[] }

        expect(itemStep({ actions: [null, ...item.actions] }, ['actions'], 'a')).toEqual({ key: 'k1' })
    })
})
