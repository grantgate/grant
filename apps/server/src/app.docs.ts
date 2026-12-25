// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const meta: RouteDoc = {
    id: 'getMeta',
    summary: 'What the dashboard needs before anyone signs in.',
    caller: 'anyone',
    answers: { 200: anyObject }
}

export const configSchema: RouteDoc = {
    id: 'getProjectConfigSchema',
    summary: 'The JSON Schema of the project configuration document.',
    caller: 'anyone',
    answers: { 200: anyObject },
    contentType: 'application/schema+json'
}

export const openapi: RouteDoc = {
    id: 'getOpenApiDocument',
    summary: 'This document.',
    caller: 'anyone',
    answers: { 200: anyObject }
}
