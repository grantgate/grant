// SPDX-License-Identifier: Apache-2.0
// Google Chat connector (.plan/11).

import { type ConnectorManifest, SDK_VERSION } from '@grantgate/connector-sdk'

export const manifest: ConnectorManifest = {
    id: 'google_chat',
    version: '0.0.0',
    displayName: 'Google Chat',
    capabilities: ['notifier', 'inbound'],
    sdkVersion: SDK_VERSION
}
