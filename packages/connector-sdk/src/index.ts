// SPDX-License-Identifier: Apache-2.0
// Contract between Grant and its connectors (.plan/11).

export type Capability = 'scm' | 'executor' | 'notifier' | 'inbound' | 'release_source'

/** Bumped on breaking changes; the loader refuses connectors built for another version (D-11.2). */
export const SDK_VERSION = 1

export interface ConnectorManifest {
    id: string
    version: string
    displayName: string
    capabilities: readonly Capability[]
    sdkVersion: typeof SDK_VERSION
}
