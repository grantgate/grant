// SPDX-License-Identifier: Apache-2.0
// The JSON Schema of the project configuration as a file of this site (03 §18). It is made when the site is
// built from what a server serves, so no copy of it is kept here, and it is named as its `$id` names it, with
// the schema's version.

import { PROJECT_CONFIG_SCHEMA_ID, projectConfigJsonSchemaText } from '@grantgate/config-model'
import type { APIRoute } from 'astro'

const name = new URL(PROJECT_CONFIG_SCHEMA_ID).pathname
    .split('/')
    .at(-1)
    ?.replace(/\.json$/, '')

export const getStaticPaths = () => [{ params: { name } }]

export const GET: APIRoute = () =>
    new Response(projectConfigJsonSchemaText(), { headers: { 'content-type': 'application/schema+json' } })
