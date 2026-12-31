// SPDX-License-Identifier: Apache-2.0
// Publishing warns of a variable that is not there in a card, an issue link, and what an input starts with or
// loads its options from.

import { SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS, preparePublish } from './config-check.ts'

const context = { connections: new Map(), guardrails: DEFAULT_GUARDRAILS }

const documentWith = ({
    blocks = [{ type: 'text', text: 'Ready' }] as unknown[],
    urlTemplate = 'https://issues.acme.test/{{ issue.key }}',
    input = {} as object
} = {}) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } },
            enrich: { issues: { pattern: 'A-\\d+', urlTemplate } }
        }
    ],
    actions: [
        {
            id: 'deploy',
            label: 'Deploy',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            inputs: [{ key: 'note', label: 'Note', type: 'text', ...input }],
            executor: {
                kind: 'manual.checklist',
                config: { instructions: 'Do it', items: [{ id: 'one', text: 'One' }] }
            }
        }
    ],
    cards: [{ event: 'run.started', blocks }],
    variables: [{ key: 'STORE_URL', value: 'https://store.acme.test' }]
})

const warned = (document: unknown) => {
    const found = checkConfig(document, context).warnings.filter(({ code }) => code === 'CFG-718')
    // All of them are named, and told nothing their English does not say.
    expect(found.flatMap(untold)).toEqual([])

    return found
}

describe('a variable that is not there', () => {
    it('is warned of in a card, wherever it writes, and stops nothing', () => {
        const document = documentWith({
            blocks: [
                { type: 'header', title: '{{ project.vars.STORE_URl }}' },
                {
                    type: 'facts',
                    items: [{ label: 'Store', value: "{{ project.vars.GONE | default('x') }}" }]
                },
                {
                    type: 'collapsible',
                    title: 'More',
                    blocks: [{ type: 'text', text: '{{ project.vars.GONE }} {{ project.vars.GONE }}' }]
                },
                { type: 'links', items: [{ label: 'Open', url: '{{ project.vars.STORE_URL }}' }] }
            ]
        })
        const checked = checkConfig(document, context)

        expect(checked.errors).toEqual([])
        expect(
            preparePublish(document, undefined, { ...context, requireApprovalForProtectedScope: false }).ok
        ).toBe(true)
        expect(warned(document).map(({ path, message }) => [path, message])).toEqual([
            [
                'cards[run.started@*:*].blocks[0].title',
                'The project has no variable `STORE_URl`, so nothing is written there. Add it to `variables`, or correct the name. Did you mean `project.vars.STORE_URL`?'
            ],
            [
                'cards[run.started@*:*].blocks[1].items[0].value',
                'The project has no variable `GONE`, so only its `default` is ever written there. Add it to `variables`, or correct the name.'
            ],
            [
                'cards[run.started@*:*].blocks[2].blocks[0].text',
                'The project has no variable `GONE`, so nothing is written there. Add it to `variables`, or correct the name.'
            ]
        ])
    })

    it.each([
        ['the link of an issue', { urlTemplate: 'https://issues.acme.test/{{ project.vars.GONE }}' }],
        ['what an input starts with', { input: { default: { expr: 'project.vars.GONE' } } }],
        [
            'where the options of an input come from',
            {
                input: {
                    type: 'select',
                    options: {
                        remote: {
                            url: 'https://api.acme.test/{{ project.vars.GONE }}',
                            itemsPath: 'items',
                            valueField: 'id',
                            labelField: 'name'
                        }
                    }
                }
            }
        ]
    ])('is warned of in %s, with nothing said of what would show', (_, over) => {
        expect(warned(documentWith(over)).map(({ message, severity }) => [severity, message])).toEqual([
            ['warning', 'The project has no variable `GONE`. Add it to `variables`, or correct the name.']
        ])
    })

    it('says nothing of one that is there, or of the name written as text', () => {
        const document = documentWith({
            blocks: [{ type: 'text', text: 'project.vars.GONE is {{ project.vars.STORE_URL }}' }],
            urlTemplate: 'https://issues.acme.test/{{ project.vars.STORE_URL }}',
            input: { default: { expr: 'project.vars.STORE_URL + "project.vars.GONE"' } }
        })

        expect(warned(document)).toEqual([])
    })
})
