// SPDX-License-Identifier: Apache-2.0
// HTTP request connector (.plan/11 §18).

import { type ConnectorManifest, SDK_VERSION } from '@grantgate/connector-sdk'

export { validateHttpRequest } from './config.ts'
export { httpExecutor } from './executor.ts'

export const manifest: ConnectorManifest = {
    id: 'http',
    version: '0.0.0',
    displayName: 'HTTP request',
    capabilities: ['executor'],
    sdkVersion: SDK_VERSION
}
