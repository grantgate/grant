// SPDX-License-Identifier: Apache-2.0
// Confirming a run and sending it (05 §6, 08 §10.2): what is asked for, the inputs, a reason, the words to type,
// a passkey confirmation and what a refusal says. The chat link and the release page use it. The run starts
// through `POST /runs`, which decides; nothing is sent until the person presses.

import { RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import { Button, Note, WarnIcon } from '@grantgate/ui'
import type { Words as Said } from '@grantgate/words'
import { useMutation, useQuery } from '@tanstack/react-query'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    ApiError,
    api,
    apiFor,
    type LinkInput,
    pastClockSkew,
    type RuleSaid,
    type RunRequest
} from '../api.ts'
import { errorHint, errorHintLang, errorLang, errorWord } from '../error-text.ts'
import { useFocusBack } from '../focus-back.ts'
import { i18n } from '../i18n.ts'
import { IssueMessage, RuleReason } from '../said.tsx'
import { titleAndDetail } from '../server-words.ts'
import { runStatusWord, StatusStamp } from '../status.tsx'
import { ConfirmWithPasskey, ErrorNote, useShown } from '../ui.tsx'
import {
    blocking,
    type Filled,
    InputFields,
    type InputIssue,
    initialValues,
    inputValues,
    pointerOf,
    unreadable
} from './link-inputs.tsx'

/** What is to be run, as the page that asks has it. */
export interface Asking {
    /** What `POST /runs` is asked for, with what the form holds added. */
    request: Omit<RunRequest, 'reason' | 'inputs'>
    /** The Idempotency-Key of every try made from this form, so that they start one run. */
    key: string
    /** The `X-Grant-Confirm` of a press, until the server asks for something else; none is sent without. */
    confirm: string | undefined
    /** The words to type, and the warnings, where the page knows them before a press. */
    words?: Typed
    warnings?: RuleSaid[]
    /** A reason of at least 10 characters is wanted. */
    reasonRequired?: boolean
    /** The button does not look like the page's main one. */
    danger?: boolean
    /** A refusal the form has no words of its own for is shown with its title. */
    titled?: boolean
    /** The organization and the person the page shows. */
    organizationId: string
    /** The project, as the address of a run of it names it. */
    project: string
    viewerId: string
    viewerEmail: string
    fields: LinkInput[]
    /** The action's label, the release's tag and the environment's name, as a refusal names them. */
    label: string
    tag: string
    environment: string | undefined
}

/** What the server asks to have typed, and the header that says it was. */
interface Typed {
    expected: string
    headerValue: string
    warnings?: RuleSaid[]
}

/** The shortest reason `POST /runs` takes where one is required. */
const REASON_MIN = 10

/** Refusals about how things stood at the press: a later read of the action puts their advice out of date. */
const PASSING_STATE = [
    'run.lock_conflict',
    'run.rerun_not_allowed',
    'run.freeze_active',
    'run.stale_revision'
]

/**
 * Refusals by the rules and the action's condition. The server keeps what it judged of those a while, so a
 * read may still call the action open: their words stand until the page shows why it cannot be run.
 */
const KEPT_JUDGEMENT = ['run.rule_blocked', 'run.unavailable']

/** Whether a press may have started its run although nothing that came back says so. */
const unheard = (error: Error) =>
    !(error instanceof ApiError) ||
    ['run.write_unconfirmed', 'run.replay_unavailable', 'internal'].includes(error.code) ||
    // A proxy answered in the server's place.
    error.code.startsWith('http.5')

/**
 * What `POST /runs` answers only once it has looked for a run under the key and found none. `not_found` is
 * also said of a release before a run found under the key is answered with, but no run is of a release that
 * is not there. `validation.failed` is also said before the key is looked at, so it is not one of these.
 */
const NO_RUN_UNDER_THE_KEY = [
    'run.stale_revision',
    'run.invalid_config',
    'project.archived',
    'not_found',
    'run.not_in_run_list',
    'run.unavailable',
    'run.policy_unavailable',
    'run.rule_blocked',
    'run.freeze_active',
    'run.confirm_required',
    'auth.step_up_required',
    'auth.passkey_required',
    'auth.passkey_unavailable',
    'run.no_eligible_approver',
    'run.unusable_id',
    'run.lock_conflict',
    'run.rerun_not_allowed'
]

/** Whether an answer tells what became of a press: no run under its key, or one for another request. */
const tells = (error: Error) =>
    error instanceof ApiError &&
    (NO_RUN_UNDER_THE_KEY.includes(error.code) || error.code === 'idempotency.mismatch')

const asksForWords = (error: ApiError) =>
    error.code === 'run.confirm_required' && typeof error.body.expected === 'string'

/** A run as a refusal names it: the one that holds a lock, or that bars another run. */
interface Holder {
    id: string
    number: number
    status: string
}

/** Another run has the lock: which, where the API says, and what to do about it. */
function lockHeld(holder: Holder | undefined, label: string) {
    const t = i18n.getFixedT(null, 'operate')

    if (!holder) return t('press.lockHeld', { label })

    const known = (RUN_STATUSES as readonly string[]).includes(holder.status)
    const status = known
        ? runStatusWord(holder.status as RunStatus).toLowerCase()
        : holder.status.replaceAll('_', ' ')
    const said = t('press.lockHeldRun', { number: holder.number, status, label })

    // A run that has started cannot be cancelled here or anywhere in Grant.
    return holder.status === 'running' ? said : said + t('press.lockHeldHint')
}

/** What was asked for, as the page shows it. */
interface Asked {
    label: string
    tag: string
    environment: string | undefined
}

/** The run for which the action allows no other of this build, and what that leaves to do. */
function noRerun({ number, status }: Holder, { label, tag, environment }: Asked) {
    const t = i18n.getFixedT(null, 'operate')
    const build = environment ? t('press.buildOn', { tag, place: environment }) : t('press.build', { tag })

    if (status === 'succeeded') {
        return t('press.noRerunSucceeded', { number, action: label, build, tag })
    }

    return t(status === 'awaiting_approval' ? 'press.noRerunWaiting' : 'press.noRerunUnderway', {
        number,
        action: label,
        build
    })
}

/** What the refused press sent, and the words the field asks for now. */
interface Words {
    header: string | undefined
    typed: string | undefined
    shown: string | undefined
}

/** A refusal in the page's own words, and whether it already says that nothing was run. */
interface Worded {
    message: string
    code?: string
    hint?: string | undefined
    hintLang?: 'en' | undefined
    nothingRan?: boolean
    /** Said before the message, which may be in another language than the page's. */
    lead?: string
    lang?: 'en' | undefined
}

/** What is said of a refusal: in the page's own words where the API's are written for a program. */
function told(error: Error | null, words: Words, { label, tag, environment }: Asked) {
    const t = i18n.getFixedT(null, 'operate')
    if (!(error instanceof ApiError)) return error

    if (error.code === 'run.lock_conflict') {
        return { message: lockHeld(error.body.holder as Holder | undefined, label), nothingRan: true }
    }

    // The API says what to ask for, and not that this is why nothing happened.
    if (error.code === 'run.not_in_run_list') {
        return {
            message:
                error.body.teamsOnly === true
                    ? t('press.notInRunListTeams', { action: label })
                    : t('press.notInRunListRole', { action: label }),
            nothingRan: true
        }
    }

    const blocker = error.body.blockedBy as Holder | undefined

    if (error.code === 'run.rerun_not_allowed' && blocker) {
        return { message: noRerun(blocker, { label, tag, environment }), nothingRan: true }
    }

    // The button under the note confirms in place.
    if (error.code === 'auth.step_up_required') {
        return { message: t('press.stepUp'), nothingRan: true }
    }

    if (error.code === 'auth.passkey_required') {
        return {
            // With the code, the note links to where one is added.
            code: error.code,
            message: t('press.passkeyRequired', { label }),
            nothingRan: true
        }
    }

    if (error.code === 'auth.passkey_unavailable') {
        return { message: t('press.passkeyUnavailable'), nothingRan: true }
    }

    if (error.code !== 'run.confirm_required') return error

    const changed = t('press.confirmChanged', { label })
    const lost = t('press.confirmLost', { label })

    if (!asksForWords(error)) return { message: words.header === 'yes' ? lost : changed }

    const wanted = error.body.expected

    if (words.typed === wanted) return { message: lost }
    if (words.shown !== wanted) return { message: changed }
    // The field above names the words, and none had been typed: there is nothing more to say.
    if (words.typed === undefined) return null

    return {
        message: t('press.confirmWordsChanged', { label })
    }
}

/** What is said of a refusal, after its title where the page asks for that. */
function shownError(error: Error | null, words: Words, asked: Asked, titled: boolean | undefined) {
    const said = told(error, words, asked)

    if (!titled || said !== error || !(error instanceof ApiError) || typeof error.body.title !== 'string') {
        return said
    }

    const { text, lang } = titleAndDetail({
        title: error.body.title,
        detail: error.terms ? (errorWord(error) ?? error.message) : error.message,
        words: error.body.words as Said | undefined
    })

    return { code: error.code, hint: errorHint(error), hintLang: errorHintLang(error), message: text, lang }
}

/** What is said of the refusal of a check: first that nothing was run, where its own words do not say so. */
function nothingRun(said: Error | Worded | null): Worded {
    const t = i18n.getFixedT(null, 'operate')
    const worded = said && !(said instanceof Error) ? said : null
    if (worded?.nothingRan) return worded

    const message = said instanceof Error ? (errorWord(said) ?? said.message) : said?.message

    return {
        code: worded?.code ?? (said instanceof ApiError ? said.code : undefined),
        hint: worded?.hint,
        hintLang: worded?.hintLang,
        nothingRan: true,
        ...(message
            ? { lead: t('press.nothingRun'), message, lang: errorLang(said) }
            : { message: t('press.nothingRun') })
    }
}

/**
 * What is said of a check that could not tell what became of a press, in the page's words: the server's are for
 * a program, or would take the person from the one page that can check. Null where the server's will do.
 */
function notTold(error: Error | null, account: string) {
    const t = i18n.getFixedT(null, 'operate')
    if (!error) return null
    if (!(error instanceof ApiError)) return { message: t('press.notToldUnreachable') }
    if (error.status >= 500) return { message: t('press.notToldServer') }
    if (error.status === 429) {
        return { message: t('press.notToldRate', { seconds: error.retryAfter ?? 60 }) }
    }
    // Signing in again would start a session in no organization.
    if (error.code === 'auth.organization_changed') {
        return { message: t('press.notToldOrganization') }
    }
    // Someone else is signed in, or this person's session is another than before.
    if (error.code === 'auth.session_changed') {
        return { message: t('press.notToldSession', { account }) }
    }

    return error.status === 401 ? { message: t('press.notToldSignIn') } : null
}

/** A press as it was sent: sent again, it is this and not what the form holds by then. */
interface Press {
    request: RunRequest
    key: string
    organizationId: string
    viewerId: string
    viewerEmail: string
    confirm: string | undefined
    /** The words that were typed for it. */
    typed: string | undefined
    /** What the page passed for the confirmation when it was pressed. */
    passes: string
    /** What the page showed when it was pressed. */
    holds: string
    /** Sent after a confirmation. */
    confirmed?: boolean
    /** Sent again to find out what became of it. */
    check?: true
}

export function RunForm({
    asking,
    unavailable,
    unavailableLang,
    mismatch,
    blockedWhy,
    blockedCode,
    readAt,
    statusOf,
    onPress,
    onUnsure,
    onRefused,
    onStarted,
    onBusy,
    onClose,
    lead,
    next,
    note
}: {
    asking: Asking
    /** Why nothing can be run any more, shown in place of the form. */
    unavailable: string | undefined
    /** The language of `unavailable`, where it is not the page's. */
    unavailableLang?: 'en' | undefined
    /** What is said when the key was used for another request before. */
    mismatch: string
    /** Why it cannot be pressed just now: said above the button, which waits. What was typed stays. */
    blockedWhy?: ReactNode
    /** Why the action itself cannot be run, by its code: of `blockedWhy`'s reason, or that it is gone. */
    blockedCode?: string | undefined
    /** When the page last read how the action stands. After a later read a refusal about that is not said. */
    readAt?: number
    /**
     * The state of a run as the page has it now, where the page goes on reading it. Without this no state of
     * the run is said: what the press was answered grows old.
     */
    statusOf?: (runId: string) => RunStatus | undefined
    /** Called as a press is sent anew, not as a lost one is checked. */
    onPress?: () => void
    /** Told true where a press's answer is lost, and false once an answer says what became of a press. */
    onUnsure?: (unsure: boolean) => void
    /** Called with every refusal, so that the page can read again what it shows. */
    onRefused?: (error: Error) => void
    onStarted?: () => void
    /** Whether a press is on its way or a passkey is being asked for: the form must stay on the page. */
    onBusy?: (busy: boolean) => void
    /** Where the form can be put away: not while a press is on its way. */
    onClose?: () => void
    /** Said above the fields, in the column of the form. */
    lead?: ReactNode
    /** What happens after the press: beside the form, until a run is made. */
    next?: ReactNode
    /** Said by the button. */
    note?: ReactNode
}) {
    const { t } = useTranslation('operate')
    // What the server asked for in answer to a press: words to type, or a plain yes. It stands while the page
    // passes the same confirmation as at that press: what the page reads later is newer than the answer.
    const passes = JSON.stringify([asking.confirm, asking.words, asking.warnings, asking.reasonRequired])
    const [answered, setAnswered] = useState<{ passes: string; asked: Typed | 'yes' } | null>(null)
    if (answered && answered.passes !== passes) setAnswered(null)
    const asked = answered?.passes === passes ? answered.asked : null
    const typed = asked === null ? (asking.words ?? null) : asked === 'yes' ? null : asked
    const confirmHeader = typed?.headerValue ?? (asked === 'yes' ? 'yes' : asking.confirm)
    // The page's warnings and the refusal's, each once.
    const warnings = [
        ...new Map(
            [...(asking.warnings ?? []), ...(typed?.warnings ?? [])].map((warning) => [
                `${warning.ruleId} ${warning.reason}`,
                warning
            ])
        )
    ]
    const [words, setWords] = useState('')
    const [reason, setReason] = useState('')
    // Only what was touched is kept: fields of a configuration published since still start at their defaults.
    const [touched, setTouched] = useState<Filled>({})
    const { fields, label, tag, environment } = asking
    const filled = { ...initialValues(fields), ...touched }
    const blocked = blocking(fields)
    const unread = unreadable(fields, filled)

    const shown = useShown()
    const formId = useId()
    const [confirming, setConfirming] = useState(false)
    const { organizationId, viewerId, viewerEmail } = asking
    const holds = JSON.stringify([
        asking.request,
        organizationId,
        viewerId,
        passes,
        unavailable,
        reason,
        touched
    ])
    /** `readAt` as it was when the last refusal came. */
    const [refusedAt, setRefusedAt] = useState<number>()
    // Since that refusal, a read has shown in its place why it cannot be run.
    const [replaced, setReplaced] = useState(false)
    // The press whose answer was lost: until it is known what became of it, only it can be sent again.
    const [lost, setLost] = useState<Press | null>(null)
    const run = useMutation({
        // Pinned to the organization and the person who pressed: a switch in another tab refuses the request.
        mutationFn: ({ request, key, organizationId, viewerId, confirm, confirmed }: Press) => {
            const client = apiFor(organizationId, viewerId)
            const send = () => client.startRun(request, key, confirm)

            return confirmed ? pastClockSkew(send, () => shown.current) : send()
        },
        onError: (error, press) => {
            setRefusedAt(readAt)
            setReplaced(false)
            if (tells(error)) {
                setLost(null)
                onUnsure?.(false)
            } else if (unheard(error)) {
                setLost(press)
                onUnsure?.(true)
            }

            if (error instanceof ApiError && error.code === 'run.confirm_required') {
                // Without words to type, a plain confirm is what is asked for now.
                const asked = asksForWords(error) ? (error.body as unknown as Typed) : 'yes'
                setAnswered({ passes: press.passes, asked })
                if (asked === 'yes') setWords('')
            }

            onRefused?.(error)
        },
        onSuccess: () => {
            setLost(null)
            onUnsure?.(false)
            onStarted?.()
        }
    })
    const busy = confirming || run.isPending
    const say = useRef(onBusy)
    say.current = onBusy
    useEffect(() => {
        say.current?.(busy)

        return () => say.current?.(false)
    }, [busy])
    // Held still while a passkey is asked for, and until what it confirmed has been answered.
    const held = confirming || (run.isPending && run.variables.confirmed === true)
    const form = useFocusBack(held || lost !== null)
    const refused = run.error instanceof ApiError ? run.error : null
    const shows = Boolean(unavailable || blockedWhy)
    const readSince = refused !== null && readAt !== refusedAt
    const byRules = refused !== null && KEPT_JUDGEMENT.includes(refused.code)
    // Only a reason of the refusal's own kind says what the refusal said: not a lock, or a wait for a read.
    const inPlace = byRules && blockedCode === refused.code
    if (inPlace && readSince && !replaced) setReplaced(true)
    const outdated = readSince && (PASSING_STATE.includes(refused.code) || (byRules && (inPlace || replaced)))
    // The person still has to know that nothing is on its way. Why it is not is left to the page, where the
    // page says that.
    const notRun = shows ? t('press.nothingRun') : t('press.nothingRunPassed', { label })
    const worded = outdated
        ? { message: notRun, nothingRan: true }
        : shownError(
              run.error,
              { header: run.variables?.confirm, typed: run.variables?.typed, shown: typed?.expected },
              { label, tag, environment },
              asking.titled
          )
    // Of a lost press only what a check was answered with is said, beside the note that it may have started.
    const checked = run.variables?.check === true
    const said = lost
        ? checked && (notTold(run.error, lost.viewerEmail) ?? worded)
        : checked && run.error && !outdated
          ? nothingRun(worded)
          : worded
    const holder = refused?.code === 'run.lock_conflict' ? (refused.body.holder as Holder) : undefined
    const issues = refused?.code === 'validation.failed' ? ((refused.body.errors ?? []) as InputIssue[]) : []
    // What no field shows is listed with the refusal.
    const elsewhere = issues.filter((issue) => !fields.some((field) => pointerOf(field) === issue.pointer))
    // Counted as the server counts it: by character, not by UTF-16 unit.
    const reasonShort = asking.reasonRequired === true && [...reason.trim()].length < REASON_MIN
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (lost || blocked.length > 0 || unread.length > 0 || reasonShort || blockedWhy) return

        const inputs = inputValues(fields, touched)

        onPress?.()
        run.mutate({
            key: asking.key,
            organizationId,
            viewerId,
            viewerEmail,
            holds,
            passes,
            typed: typed?.expected,
            confirm: confirmHeader,
            request: {
                ...asking.request,
                ...(reason.trim() && { reason: reason.trim() }),
                ...(inputs && { inputs })
            }
        })
    }

    // While a confirmation is under way it stays, to send what was confirmed.
    const stepUp =
        refused?.code === 'auth.step_up_required' &&
        run.variables?.holds === holds &&
        (confirming || !blockedWhy)
    // Where no passkey can be asked for there is no button to confirm with, and Run stays the one to press.
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, enabled: stepUp })
    const confirmable = stepUp && Boolean(meta.data?.auth?.passkey)
    const gone = Boolean(unavailable) && !lost
    const made = run.data?.run
    // The form and the button that was pressed are gone: the keyboard goes to what came of it (WCAG 2.4.3).
    const outcome = useRef<HTMLParagraphElement>(null)
    const started = made !== undefined
    useEffect(() => {
        if (started && document.activeElement === document.body)
            outcome.current?.focus({ preventScroll: true })
    }, [started])
    const listed = made && statusOf?.(made.id)
    // Kept should the run drop out of what the page lists: the answer is older than that.
    const [lastListed, setLastListed] = useState<RunStatus>()
    if (listed && listed !== lastListed) setLastListed(listed)
    const status = statusOf && (listed ?? lastListed ?? made?.status)
    // What comes next is said until a run is made, or nothing can be.
    const coming = !run.data && !gone && next

    return (
        <div className={coming ? 'press press--beside' : 'press'}>
            <div className="press__form">
                {lead}
                {run.data ? (
                    <>
                        {(RUN_STATUSES as readonly string[]).includes(status ?? '') && (
                            <StatusStamp run={status as RunStatus} />
                        )}
                        <p ref={outcome} tabIndex={-1} role="status">
                            {run.variables.check
                                ? t('press.pressStarted', { number: run.data.run.number })
                                : t('press.runCreated', { number: run.data.run.number })}
                            {status
                                ? t('press.status', {
                                      status: runStatusWord(status as RunStatus).toLowerCase()
                                  })
                                : // Of how it was made, which stays so, not of how it stands.
                                  run.data.run.status === 'awaiting_approval' && t('press.neededApproval')}
                        </p>
                    </>
                ) : gone ? (
                    <p role="alert" className="note note--care">
                        <WarnIcon />
                        <span lang={unavailableLang}>{unavailable}</span>
                    </p>
                ) : (
                    <form ref={form} id={formId} onSubmit={submit}>
                        <fieldset disabled={held || lost !== null} className="space-y-4">
                            {warnings.map(([key, warning]) => (
                                <p key={key} className="note note--care">
                                    <WarnIcon />
                                    <span>
                                        <Trans
                                            ns="operate"
                                            i18nKey="press.warning"
                                            values={{ reason: <RuleReason key="reason" rule={warning} /> }}
                                        />
                                    </span>
                                </p>
                            ))}
                            <InputFields
                                fields={fields}
                                filled={filled}
                                issues={[...issues, ...unread]}
                                onFill={(key, value) => setTouched((now) => ({ ...now, [key]: value }))}
                            />
                            {typed && (
                                <label className="control">
                                    <span className="label">
                                        <Trans
                                            ns="operate"
                                            i18nKey="press.typeToConfirm"
                                            values={{
                                                words: (
                                                    <strong className="whitespace-pre-wrap">
                                                        {typed.expected}
                                                    </strong>
                                                )
                                            }}
                                        />
                                    </span>
                                    <input
                                        name="confirm"
                                        value={words}
                                        onChange={(event) => setWords(event.target.value)}
                                        autoComplete="off"
                                        className="input"
                                    />
                                </label>
                            )}
                            <label className="control">
                                <span className="label">
                                    {asking.reasonRequired
                                        ? t('press.reasonRequired', { count: REASON_MIN })
                                        : t('press.reasonOptional')}
                                </span>
                                <textarea
                                    name="reason"
                                    value={reason}
                                    maxLength={1000}
                                    onChange={(event) => setReason(event.target.value)}
                                    className="input"
                                />
                            </label>
                            {blocked.length > 0 && (
                                <p role="alert" className="note note--care">
                                    <WarnIcon />
                                    <span>
                                        {t('press.cannotTake', {
                                            fields: blocked.map((field) => `“${field.label}”`).join(', ')
                                        })}
                                    </span>
                                </p>
                            )}
                            {blockedWhy}
                            {lost && unavailable && (
                                <p role="alert" lang={unavailableLang}>
                                    {unavailable}
                                </p>
                            )}
                        </fieldset>
                    </form>
                )}
            </div>
            {coming && <div className="press__next">{next}</div>}

            <div className="press__foot">
                {lost && !run.data && (
                    <div className="space-y-2">
                        <ErrorNote
                            error={{
                                message: t('press.mayHaveStarted')
                            }}
                        />
                        <p className="text-sm">{t('press.ifNotArrived')}</p>
                    </div>
                )}

                {refused?.code === 'idempotency.mismatch' ? (
                    <p role="alert" className="note note--care">
                        <WarnIcon />
                        <span>{mismatch}</span>
                    </p>
                ) : (
                    <ErrorNote error={said}>
                        {holder && holder.status !== 'running' && (
                            // A new tab, so that what the form holds stays.
                            <p>
                                <a
                                    href={`/projects/${asking.project}/runs/${holder.number}`}
                                    target="_blank"
                                    rel="noopener"
                                    className="underline"
                                >
                                    {t('press.openRun', { number: holder.number })}
                                </a>
                            </p>
                        )}
                    </ErrorNote>
                )}
                {elsewhere.map((issue) => (
                    <p key={issue.pointer + issue.message} className="text-sm">
                        <code>{issue.pointer}</code> <IssueMessage issue={issue} />
                    </p>
                ))}
                {confirming && <Note title={t('press.confirmYou')}>{t('press.deviceAsking')}</Note>}
                {/* Sent as refused, under the form's own idempotency key, so it cannot run twice. Not
                    offered, nor sent, once the page shows something else. */}
                {confirmable && (
                    <div className="press__buttons">
                        <ConfirmWithPasskey
                            userId={viewerId}
                            begin={() => {
                                const sent = run.variables as Press
                                setConfirming(true)

                                return (confirmed) => {
                                    setConfirming(false)
                                    if (!confirmed) return
                                    onPress?.()
                                    run.mutate({ ...sent, confirmed: true })
                                }
                            }}
                        />
                    </div>
                )}
                <div className="press__buttons">
                    {lost && !run.data && (
                        // What was pressed, whatever the form and the page show by now.
                        <PressButton
                            danger={asking.danger}
                            disabled={run.isPending}
                            onClick={() => run.mutate({ ...lost, check: true })}
                        >
                            {t('press.checkWhat')}
                        </PressButton>
                    )}
                    {!run.data && !gone && !lost && (
                        <PressButton
                            danger={asking.danger}
                            quiet={confirmable}
                            form={formId}
                            disabled={
                                held ||
                                run.isPending ||
                                Boolean(blockedWhy) ||
                                blocked.length > 0 ||
                                unread.length > 0 ||
                                reasonShort ||
                                (typed !== null && words.trim() !== typed.expected)
                            }
                        >
                            {t('press.runAction', { label })}
                        </PressButton>
                    )}
                    {onClose && (
                        <Button variant="quiet" disabled={run.isPending || confirming} onClick={onClose}>
                            {t('press.close')}
                        </Button>
                    )}
                    {!run.data && !gone && !lost && note && <p className="text-s text-ink-soft">{note}</p>}
                </div>
            </div>
        </div>
    )
}

/** A button that runs: without a click of its own it sends the form. */
function PressButton({
    danger,
    quiet,
    disabled,
    form,
    onClick,
    children
}: {
    danger: boolean | undefined
    /** Another button is the one to press now. */
    quiet?: boolean
    disabled: boolean
    /** The form it sends, where it has no click of its own. */
    form?: string
    onClick?: () => void
    children: ReactNode
}) {
    return (
        <Button
            variant={danger ? 'danger' : quiet ? 'default' : 'main'}
            type={onClick ? 'button' : 'submit'}
            form={onClick ? undefined : form}
            disabled={disabled}
            onClick={onClick}
        >
            {children}
        </Button>
    )
}

/** What a run is asked for, above the form. Under a head that says the rest, only who asks. */
export function AskedFor({
    headed,
    action,
    environment,
    release,
    project,
    requester
}: {
    headed?: boolean
    action: string | undefined
    environment: { name: string; protected: boolean } | null
    release: { tag: string; version: string }
    project: { name: string }
    requester: { name: string; email: string }
}) {
    const { t } = useTranslation('operate')
    const facts = !headed && (
        <>
            <Fact label={t('press.action')}>{action ?? t('press.notAvailable')}</Fact>
            {environment && (
                <Fact label={t('press.environment')}>
                    {environment.name}
                    {environment.protected && t('press.protected')}
                </Fact>
            )}
            <Fact label={t('press.release')}>
                {t('press.releaseVersion', { tag: release.tag, version: release.version })}
            </Fact>
            <Fact label={t('press.project')}>{project.name}</Fact>
        </>
    )

    return (
        <dl className="space-y-1 text-sm">
            {facts}
            <Fact label={t('press.requestedBy')}>
                {requester.name
                    ? t('press.requester', { name: requester.name, email: requester.email })
                    : requester.email}
            </Fact>
        </dl>
    )
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="flex gap-2">
            <dt className="w-28 shrink-0 font-medium">{label}</dt>
            <dd>{children}</dd>
        </div>
    )
}
