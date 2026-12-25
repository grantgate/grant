// SPDX-License-Identifier: Apache-2.0

import { anyObject, ifMatch, paging, type RouteDoc } from './api-docs.ts'

export const published: RouteDoc = {
    id: 'getPublishedConfig',
    summary: 'The published configuration.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const revisions: RouteDoc = {
    id: 'listConfigRevisions',
    summary: 'The published and superseded revisions, newest first.',
    caller: 'member',
    answers: { 200: anyObject },
    query: paging
}

export const revision: RouteDoc = {
    id: 'getConfigRevision',
    summary: 'One published or superseded revision.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const restoreDraft: RouteDoc = {
    id: 'restoreConfigRevision',
    summary: 'Take a published or superseded revision back as the draft.',
    caller: 'member',
    answers: { 200: anyObject, 201: anyObject },
    answerHeaders: ['ETag']
}

export const draft: RouteDoc = {
    id: 'getConfigDraft',
    summary: 'The open draft.',
    caller: 'member',
    answers: { 200: anyObject },
    answerHeaders: ['ETag']
}

export const saveDraft: RouteDoc = {
    id: 'saveConfigDraft',
    summary: 'Open a draft, or save over the open one.',
    caller: 'member',
    answers: { 200: anyObject, 201: anyObject },
    headers: [{ ...ifMatch, description: `${ifMatch.description} Required to save over an open draft.` }],
    answerHeaders: ['ETag']
}

export const discardDraft: RouteDoc = {
    id: 'discardConfigDraft',
    summary: 'Discard the open draft.',
    caller: 'member',
    answers: { 204: null },
    headers: [{ ...ifMatch, required: true }]
}

export const validate: RouteDoc = {
    id: 'validateConfig',
    summary: 'Check the open draft, or a document sent with the request.',
    caller: 'member',
    answers: { 200: anyObject },
    headers: [{ ...ifMatch, description: `${ifMatch.description} Only without a body.` }],
    bodyOptional: true
}

export const publish: RouteDoc = {
    id: 'publishConfig',
    summary: 'Publish the draft, or ask for approval of it.',
    caller: 'member',
    answers: { 200: anyObject, 202: anyObject },
    headers: [{ ...ifMatch, required: true }],
    bodyOptional: true
}

export const approve: RouteDoc = {
    id: 'approveConfigRevision',
    summary: 'Approve a revision that awaits approval, which publishes it.',
    caller: 'member',
    answers: { 200: anyObject },
    headers: [{ ...ifMatch, required: true }],
    bodyOptional: true
}

export const reject: RouteDoc = {
    id: 'rejectConfigRevision',
    summary: 'Reject a revision that awaits approval.',
    caller: 'member',
    answers: { 200: anyObject },
    headers: [{ ...ifMatch, required: true }],
    bodyOptional: true
}
