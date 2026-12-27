// SPDX-License-Identifier: Apache-2.0
// The settings of a `manual.checklist` action, declared for a form (.plan/11 §19). What a config must hold
// is for `validateChecklist` to say.

import type { ExecutorSetting } from '@grantgate/connector-sdk'
import { MAX_CHECKLIST_ITEMS, MAX_INSTRUCTIONS_LENGTH, MAX_ITEM_ID_LENGTH } from './checklist.ts'

export const CHECKLIST_SETTINGS: readonly ExecutorSetting[] = [
    {
        key: 'instructions',
        label: 'Instructions',
        help: `What to do, in Markdown: at most ${MAX_INSTRUCTIONS_LENGTH} characters.`,
        type: 'text',
        multiline: true,
        template: true,
        default: '',
        example: 'Check {{ release.tag }} before you mark it done.'
    },
    {
        key: 'items',
        label: 'Items',
        help: `The things to tick: at most ${MAX_CHECKLIST_ITEMS}.`,
        type: 'list',
        default: [],
        fields: [
            {
                key: 'id',
                label: 'Id',
                help: `A short name no other item has, at most ${MAX_ITEM_ID_LENGTH} characters: a run keeps its ticks by it.`,
                type: 'text',
                required: true,
                example: 'smoke'
            },
            {
                key: 'text',
                label: 'What to do',
                help: 'Shown beside the tick box.',
                type: 'text',
                multiline: true,
                required: true,
                template: true,
                example: 'Run the smoke test'
            },
            {
                key: 'required',
                label: 'Required',
                help: 'A required item has to be ticked before the run can succeed, unless that is turned off below.',
                type: 'boolean',
                default: true
            }
        ]
    },
    {
        key: 'completedBy',
        label: 'Who completes it',
        help: 'Who may tick and finish: who asked for the run, or anyone who may run the action. A list of roles is written as JSON.',
        type: 'choice',
        options: ['requester', 'runners'],
        default: 'runners'
    },
    {
        key: 'requireAllRequired',
        label: 'Require every required item',
        help: 'Whether the run can succeed only once every required item is ticked.',
        type: 'boolean',
        default: true
    }
]
