// SPDX-License-Identifier: Apache-2.0
// GitHub connector (.plan/11).

import { type ConnectorManifest, SDK_VERSION } from '@grantgate/connector-sdk'

export const manifest: ConnectorManifest = {
    id: 'github',
    version: '0.0.0',
    displayName: 'GitHub',
    capabilities: ['scm', 'executor', 'inbound', 'release_source'],
    sdkVersion: SDK_VERSION
}
