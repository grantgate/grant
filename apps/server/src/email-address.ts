// SPDX-License-Identifier: Apache-2.0
// The email addresses Grant takes in a request, the same wherever one is asked for.

import { z } from 'zod'

export const MAX_EMAIL = 320

export const emailAddress = z.email().max(MAX_EMAIL)
