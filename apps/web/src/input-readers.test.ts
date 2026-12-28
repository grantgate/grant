// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { keyed } from './draft-document.ts'
import { readersOf } from './input-readers.ts'

type Item = Record<string, unknown>

let count = 0
const read = (action: Item, own?: boolean) => {
    const held = keyed(action, () => `k${++count}`) as { inputs: Item[] } & Item
    return readersOf(held.inputs[0] as Item, held, own)
}
const channel = { key: 'channel', label: 'Channel', type: 'text' }

describe('what reads an input', () => {
    it.each([
        '{{ inputs.channel }}',
        '{{ inputs . channel }}',
        'inputs["channel"] == "beta"',
        "has(inputs['channel'])"
    ])('is found where it is written as %s', (text) => {
        expect(read({ inputs: [channel], mapping: { to: text } })).toEqual([{ kind: 'mapping' }])
    })

    it.each(['{{ inputs.channels }}', 'myinputs.channel', 'inputs["channel_2"]', 'channel'])(
        'is not found in %s',
        (text) => {
            expect(read({ inputs: [channel], mapping: { to: text } })).toEqual([])
        }
    )

    it('is looked for wherever the action may read one, however deep', () => {
        const text = '{{ inputs.channel }}'
        const others = [
            { key: 'note', label: 'Note', default: { expr: 'inputs.channel' } },
            { key: 'why', visibleWhen: 'inputs.channel == "beta"' },
            { key: 'build', options: { remote: { url: 'x', dependsOn: ['channel'] } } }
        ]
        const action = {
            inputs: [channel, ...others],
            mapping: { body: [{ deep: text }] },
            executor: { config: { url: text } },
            result: { titles: { succeeded: text } }
        }

        expect(read(action)).toEqual([
            { kind: 'mapping' },
            { kind: 'executor' },
            { kind: 'result' },
            { kind: 'input', name: 'Note' },
            { kind: 'input', name: 'why' },
            { kind: 'input', name: 'build' }
        ])
    })

    it('is not found in what is only shown', () => {
        const text = 'Says {{ inputs.channel }}'
        const other = { key: 'note', label: text, help: text, default: text, section: text }

        expect(read({ inputs: [channel, other] })).toEqual([])
    })

    it('counts what the input reads of itself only when asked, as a rename asks and a removal not', () => {
        const self = {
            ...channel,
            visibleWhen: 'inputs.channel != ""',
            default: { expr: 'inputs.channel' },
            options: { remote: { url: '{{ inputs.channel }}' } }
        }

        expect(read({ inputs: [self] })).toEqual([])
        expect(read({ inputs: [self] }, true)).toEqual([
            { kind: 'own', field: 'askedOnlyWhen' },
            { kind: 'own', field: 'default' },
            { kind: 'own', field: 'options' }
        ])
    })

    it('leaves one of two with one key free, as the other stays for what reads it', () => {
        expect(read({ inputs: [channel, { ...channel }], mapping: { to: '{{ inputs.channel }}' } })).toEqual(
            []
        )
    })
})
