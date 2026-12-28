// SPDX-License-Identifier: Apache-2.0
// The project templates Grant ships with, each an export envelope as its file holds it. Data only: a new
// template is its file and a line here.

import containerWebApp from './container-web-app.json' with { type: 'json' }
import manualChecklist from './manual-checklist.json' with { type: 'json' }
import mobileExpo from './mobile-expo.json' with { type: 'json' }
import staticSite from './static-site.json' with { type: 'json' }

/** In the order a list shows them. */
export const templates = [containerWebApp, staticSite, mobileExpo, manualChecklist]
