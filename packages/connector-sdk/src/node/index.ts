// SPDX-License-Identifier: Apache-2.0
// Node-only parts of the connector SDK. The composition root of the Node edition imports this; connectors
// never do, so they keep running on Workers.

export { createNodeTransport, type NodeTransportOptions } from './transport.ts'
