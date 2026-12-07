// SPDX-License-Identifier: Apache-2.0
import { golden } from './golden.ts'

export default {
    fetch: () => new Response(JSON.stringify(golden()), { headers: { 'content-type': 'application/json' } })
}
