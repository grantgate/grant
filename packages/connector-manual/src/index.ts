// SPDX-License-Identifier: Apache-2.0
// Manual checklist connector (.plan/11).

import { type ConnectorManifest, SDK_VERSION } from '@grantgate/connector-sdk'

export const manifest: ConnectorManifest = {
    id: 'manual',
    version: '0.0.0',
    displayName: 'Manual checklist',
    capabilities: ['executor'],
    sdkVersion: SDK_VERSION
}
