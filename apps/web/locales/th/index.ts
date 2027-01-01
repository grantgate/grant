// SPDX-License-Identifier: Apache-2.0
// The dashboard's Thai messages, loaded as their own chunk only once Thai is chosen.

import words from '@grantgate/words/th' with { type: 'json' }
import audit from './audit.json'
import build from './build.json'
import common from './common.json'
import errors from './errors.json'
import guide from './guide.json'
import operate from './operate.json'
import settings from './settings.json'

export default { common, operate, build, settings, errors, guide, audit, words }
