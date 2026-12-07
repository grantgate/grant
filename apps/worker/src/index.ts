// SPDX-License-Identifier: Apache-2.0
// Workers composition root. The edition is built in Phase 6; this keeps its entry type-checked
// from day one so core stays runtime-agnostic (09 §5).

import { Hono } from 'hono'

const app = new Hono()

app.get('/healthz', (c) => c.json({ ok: true, edition: 'workers' }))

export default app satisfies ExportedHandler
