// SPDX-License-Identifier: Apache-2.0
// The manual checklist connector (.plan/11 §19). The manifest comes first: it says what configuration may
// expect of `manual.checklist`. The module that runs a checklist (its dispatch, tick and finish) is not
// written yet, so the server does not offer this connector.

import { type ConnectorManifest, SDK_VERSION } from '@grantgate/connector-sdk'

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
