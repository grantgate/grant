// SPDX-License-Identifier: Apache-2.0
// The manual checklist connector (.plan/11 §19): what configuration may expect of `manual.checklist`, and how
// a run reads its settings. It calls no provider and needs no connection, so the server offers none for it.

import { type ConnectorManifest, SDK_VERSION } from '@grantgate/connector-sdk'

export {
    type Checklist,
    type ChecklistItem,
    type ChecklistRead,
    MAX_CHECKLIST_ITEMS,
    MAX_INSTRUCTIONS_LENGTH,
    MAX_ITEM_ID_LENGTH,
    MAX_ITEM_TEXT_LENGTH,
    readChecklist
} from './checklist.ts'

export const manifest: ConnectorManifest = {
    id: 'manual',
    version: '0.0.0',
    displayName: 'Manual checklist',
    capabilities: ['executor'],
    sdkVersion: SDK_VERSION,
    executors: [
        {
            kind: 'manual.checklist',
            displayName: 'Manual checklist',
            description: 'Tracks a checklist completed in Grant without calling an external provider.',
            // Nothing is mapped or sent: the checklist lives in the run's executor state.
            mapping: { target: 'none', valueType: 'json', secretsAllowed: 'none' },
            resultModes: ['manual'],
            defaultResultMode: 'manual',
            // A checklist ends when a person marks it done or failed, or when the action's result timeout
            // passes (11 §19). There is nothing to stop at a provider, so it cannot be cancelled.
            supportsCancel: false,
            supportsStatus: false,
            correlation: 'none',
            snippet: false
        }
    ]
}
