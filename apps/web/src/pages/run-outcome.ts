// SPDX-License-Identifier: Apache-2.0
// Whether a run stands at its end.

import { TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import type { RunRow } from '../api.ts'

export const isOver = (status: RunRow['status']) =>
    (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)
