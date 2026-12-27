// SPDX-License-Identifier: Apache-2.0
// Holds each described shape to the type of the view that makes the answer: a field added, dropped or
// retyped on either side fails typecheck.

import type { FieldValue, ImportRisks } from '@grantgate/core'
import { describe, expectTypeOf, it } from 'vitest'
import type { z } from 'zod'
import type * as connections from './connections.docs.ts'
import type { connectionView, kindView } from './connections.ts'
import type * as access from './project-access.docs.ts'
import type { byUser } from './project-access.ts'
import type * as configs from './project-config.docs.ts'
import type { draftView } from './project-config.ts'
import type * as imports from './project-import.docs.ts'
import type { summary } from './project-import.ts'
import type * as releaseReads from './release-reads.docs.ts'
import type { eventView, listedView as listedReleaseView, readView } from './release-reads.ts'
import type * as releases from './releases.docs.ts'
import type { releaseView } from './releases.ts'
import type * as runReads from './run-read-routes.docs.ts'
import type * as runs from './run-shared.docs.ts'
import type { runView } from './run-shared.ts'
import type {
    approvalView,
    approversView,
    checklistView,
    runView as listedView,
    runDetail,
    runEventView
} from './run-view.ts'
import type { progressOf } from './run-work.ts'
import type * as runWork from './run-work-routes.docs.ts'
import type * as tokens from './tokens.docs.ts'
import type { tokenView } from './tokens.ts'

/** A view's type as JSON carries it: what is read-only here is just a list or an object there. */
type Sent<T> = T extends readonly (infer Item)[]
    ? Sent<Item>[]
    : T extends object
      ? { -readonly [Key in keyof T]: Sent<T[Key]> }
      : T

describe('answer shapes', () => {
    it('are the types of the views', () => {
        expectTypeOf<ReturnType<typeof runView>>().toEqualTypeOf<z.infer<typeof runs.run>>()
        expectTypeOf<ReturnType<typeof listedView>>().toEqualTypeOf<z.infer<typeof runReads.listedRun>>()
        expectTypeOf<ReturnType<typeof runDetail>>().toEqualTypeOf<z.infer<typeof runReads.shownRun>>()
        expectTypeOf<ReturnType<typeof runEventView>>().toEqualTypeOf<z.infer<typeof runReads.runEvent>>()
        expectTypeOf<Sent<NonNullable<ReturnType<typeof approversView>>>>().toEqualTypeOf<
            z.infer<typeof runReads.approvers>
        >()
        // `mine` is judged elsewhere and typed as any object here: the route tests hold it to its shape.
        expectTypeOf<Sent<Omit<ReturnType<typeof checklistView>, 'mine'>>>().toEqualTypeOf<
            Omit<z.infer<typeof runReads.checklist>, 'mine'>
        >()
        expectTypeOf<Omit<ReturnType<typeof approvalView>, 'approvers' | 'mine'>>().toEqualTypeOf<
            Omit<z.infer<typeof runReads.approval>, 'approvers' | 'mine'>
        >()
        expectTypeOf<ReturnType<typeof progressOf>>().toEqualTypeOf<z.infer<typeof runWork.progress>>()
        expectTypeOf<FieldValue>().toEqualTypeOf<releases.Field>()
        expectTypeOf<ReturnType<typeof releaseView>>().toEqualTypeOf<z.infer<typeof releases.release>>()
        expectTypeOf<ReturnType<typeof readView>>().toEqualTypeOf<z.infer<typeof releaseReads.shown>>()
        expectTypeOf<ReturnType<typeof listedReleaseView>>().toEqualTypeOf<
            z.infer<typeof releaseReads.listedRelease>
        >()
        expectTypeOf<ReturnType<typeof eventView>>().toEqualTypeOf<z.infer<typeof releaseReads.event>>()
        expectTypeOf<ReturnType<typeof tokenView>>().toEqualTypeOf<z.infer<typeof tokens.token>>()
        expectTypeOf<ReturnType<typeof connectionView>>().toEqualTypeOf<
            z.infer<typeof connections.connection>
        >()
        expectTypeOf<Sent<ReturnType<typeof kindView>>>().toEqualTypeOf<z.infer<typeof connections.kind>>()
        expectTypeOf<ReturnType<typeof byUser>>().toEqualTypeOf<z.infer<typeof access.holder>[]>()
        expectTypeOf<ReturnType<typeof draftView>>().toEqualTypeOf<z.infer<typeof configs.draftState>>()
        expectTypeOf<ImportRisks>().toEqualTypeOf<z.infer<typeof imports.risks>>()
        expectTypeOf<Sent<ReturnType<typeof summary>>>().toEqualTypeOf<
            z.infer<typeof imports.importSummary>
        >()
    })
})
