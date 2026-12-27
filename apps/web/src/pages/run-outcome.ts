// SPDX-License-Identifier: Apache-2.0
// How a run stands at its end, and why something of it may not be known.

import { TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import type { RunRow } from '../api.ts'

export const isOver = (status: RunRow['status']) =>
    (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)

export const whyNotKnown = ({ dispatchUncertain }: Pick<RunRow, 'dispatchUncertain'>) =>
    dispatchUncertain ? 'It was sent and no answer came back' : 'The provider may have run it'
