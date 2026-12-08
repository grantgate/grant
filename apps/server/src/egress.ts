// SPDX-License-Identifier: Apache-2.0
// The Node edition's SafeFetch (.plan/13 §7): every connector request leaves through this, pinned to the
// address it checked. The composition root builds one and hands it to each ConnectorContext.

import { createSafeFetch, type Logger, type PrivateAllowlist, type SafeFetch } from '@grantgate/connector-sdk'
import { createNodeTransport, type NodeTransportOptions } from '@grantgate/connector-sdk/node'

export interface EgressOptions {
    privateAccess: PrivateAllowlist
    version: string
    log?: Logger
    /** A connection's own host allowlist (globs). */
    hostAllowlist?: readonly string[]
    transport?: NodeTransportOptions
}

export function createEgress(options: EgressOptions): SafeFetch {
    return createSafeFetch({
        transport: createNodeTransport(options.transport),
        policy: {
            privateAccess: options.privateAccess,
            ...(options.hostAllowlist && { hostAllowlist: options.hostAllowlist })
        },
        version: options.version,
        ...(options.log && { log: options.log })
    })
}
