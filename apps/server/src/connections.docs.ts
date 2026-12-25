// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const kinds: RouteDoc = {
    id: 'listConnectionKinds',
    summary: 'The kinds of connection this server has.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const list: RouteDoc = {
    id: 'listConnections',
    summary: "The organization's connections.",
    caller: 'member',
    answers: { 200: anyObject }
}

export const one: RouteDoc = {
    id: 'getConnection',
    summary: 'One connection.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const create: RouteDoc = {
    id: 'createConnection',
    summary: 'Create a connection.',
    caller: 'member',
    answers: { 201: anyObject }
}

export const update: RouteDoc = {
    id: 'updateConnection',
    summary: 'Change a connection.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const test: RouteDoc = {
    id: 'testConnection',
    summary: 'Test a connection against its provider.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const remove: RouteDoc = {
    id: 'deleteConnection',
    summary: 'Delete a connection that nothing uses.',
    caller: 'member',
    answers: { 204: null }
}
