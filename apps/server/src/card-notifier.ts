// SPDX-License-Identifier: Apache-2.0
// The notifier a card is sent with, for one job only: its connection's secrets and SafeFetch (11 §5). One
// name is read otherwise: the address of the webhook channel being sent to is the project's own where it keeps
// one. Every other name is the connection's. What is said of a send is looked through for what was read.

import type { ConnectorModule } from '@grantgate/connector-sdk'
import type { CardDeliveryOptions } from './card-delivery.ts'
import { projectKeepsAddress } from './connection-form.ts'
import { type ConnectorRuntimeOptions, connectorContext } from './connector-runtime.ts'
import { cardFailure, watch, watched } from './run-dispatch-withholding.ts'

export const cardNotifiers =
    (
        runtime: ConnectorRuntimeOptions,
        modules: ReadonlyMap<string, ConnectorModule>
    ): CardDeliveryOptions['notifierFor'] =>
    (connection, signal, webhook) => {
        const module = modules.get(connection.kind)
        const manifest = module?.manifest.notifier
        if (!module || !manifest) return undefined

        const own =
            webhook && projectKeepsAddress(module.manifest, webhook.name)
                ? { projectId: webhook.projectId, only: webhook.name }
                : undefined
        const seen = watch()
        const ctx = connectorContext(runtime, connection, signal, own)
        const notifier = module.create(watched(ctx, seen, {})).notifier

        return notifier && { notifier, manifest, withheld: (error) => cardFailure(error, seen) }
    }
