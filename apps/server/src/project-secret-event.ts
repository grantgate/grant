// SPDX-License-Identifier: Apache-2.0
// What is told of a change to a project's secret, for the audit log. Never the value.

import type { Caller } from './client-ip.ts'

export type ProjectSecretEvent = {
    type: 'secret.deleted'
    orgId: string
    projectId: string
    secretId: string
    connectionId: string
    name: string
    /** The version removed. */
    version: number
    fingerprint: string
    actor: string
} & Caller
