// SPDX-License-Identifier: Apache-2.0
// One place of a release's action panel (05 §6): its field and what stood there, this release's latest run
// there, and its buttons with what is to be known of each before it is pressed. It reads nothing and runs
// nothing: the panel does.

import type { RunStatus } from '@grantgate/config-model'
import {
    ApprovalsIcon,
    Button,
    Field,
    InfoIcon,
    LockIcon,
    Offer,
    PasskeyIcon,
    PlaceBox,
    type Reason,
    SnowflakeIcon,
    StarIcon,
    WarnIcon
} from '@grantgate/ui'
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import type { ActionOffer, ActionPlace, Blocked, ListedRun } from '../api.ts'
import { i18n } from '../i18n.ts'
import { RuleReason, Titled } from '../said.tsx'
import { StatusStamp } from '../status.tsx'
import { gateOf, otherBuild } from './release-shape.ts'
import { ageText, timeText } from './shown.ts'

export const isDanger = (offer: ActionOffer) => offer.dangerous || offer.style === 'danger'

/** From this many actions in one place, four are shown and the rest on demand. */
const MANY = 10
const SHOWN = 4

interface Pressing {
    place: ActionPlace
    /** Nothing can be pressed just now, whatever each action allows. */
    held: boolean
    /** The action to give the focus back to. */
    focus: string | null
    onFocused: () => void
    onPress: (offer: ActionOffer) => void
    /** Whether an earlier press of an action may have started a run that was not heard of. */
    unconfirmed?: (actionId: string) => boolean
}

export function Place({
    children,
    latest,
    build,
    now,
    waitsFor,
    here,
    layout,
    ...pressing
}: Pressing & {
    /** The form of a pressed action, in place of the buttons. */
    children?: ReactNode
    /** This release's newest run here: not known where undefined, none where null. */
    latest?: ListedRun | null
    /** The release's build: a run of another is said to be of it. */
    build?: number
    /** The page's clock. */
    now?: number
    /** A form is open out of sight in the place of this name, and nothing is pressed here until it closes. */
    waitsFor?: string
    /** What succeeded here last. */
    here?: ReactNode
    layout?: Pick<
        ComponentProps<typeof PlaceBox>,
        'row' | 'beside' | 'forked' | 'at' | 'hidden' | 'className'
    > & {
        /** In the first step of the line, which has no gate before it. */
        leading?: boolean
    }
}) {
    const { t } = useTranslation('operate')
    const { t: common } = useTranslation()
    const { environment, blocked } = pressing.place
    const { leading, ...box } = layout ?? {}
    // The upright line carries the gates of its places, so the one open beside it has none.
    const gate = box.beside || leading ? undefined : gateOf(pressing.place, t)
    const body = (
        <>
            {latest && <Latest run={latest} build={build} now={now} />}
            {latest === null && (
                <p className="place__state text-s text-ink-soft">{t('releases.notRunHere')}</p>
            )}
            {blocked && (
                <p className="text-s">
                    <Titled said={blocked} />
                </p>
            )}
            {children ?? (
                <>
                    {waitsFor !== undefined && (
                        <p className="text-s text-ink-soft">
                            {t('releases.closeFormToRun', { place: waitsFor })}
                        </p>
                    )}
                    {/* Kept, so that what was opened or searched for in it is there again. */}
                    <div hidden={waitsFor !== undefined}>
                        <Offers {...pressing} />
                    </div>
                </>
            )}
        </>
    )

    // No environment is no place: no field and no gate, and not on the line.
    if (!environment) {
        return (
            <section
                aria-label={t('releases.noEnvironment')}
                className="mt-4 space-y-4 border border-line-control p-4"
            >
                <h3 className="font-semibold">{t('releases.noEnvironment')}</h3>
                {here && <div>{here}</div>}
                {body}
            </section>
        )
    }

    return (
        <PlaceBox
            {...box}
            className={[box.className, children ? 'place--open' : ''].filter(Boolean).join(' ') || undefined}
            name={environment.name}
            color={environment.color}
            protected={environment.protected}
            words={{ protected: common('place.protected') }}
            shut={gateOf(pressing.place, t)?.state === 'frozen'}
            gate={gate}
            here={here}
        >
            {body}
        </PlaceBox>
    )
}

function Latest({ run, build, now }: { run: ListedRun; build?: number; now?: number }) {
    const past = build === undefined ? undefined : otherBuild(run, build)

    return (
        <p className="place__state">
            <StatusStamp run={run.status} />
            <span className="text-s text-ink-soft">
                <Trans
                    ns="operate"
                    i18nKey={past !== undefined ? 'releases.latestOtherBuild' : 'releases.latest'}
                    values={{
                        number: run.number,
                        action: <>{run.action.label}</>,
                        ...(past !== undefined && { build: past }),
                        age: <time dateTime={run.createdAt}>{ageText(run.createdAt, now)}</time>,
                        who: <>{run.requester.name ?? run.requester.id}</>
                    }}
                />
            </span>
        </p>
    )
}

function Offers({ place, held, focus, onFocused, onPress, unconfirmed }: Pressing) {
    const { t } = useTranslation('operate')
    const { actions } = place
    const many = actions.length >= MANY
    const list = useRef<HTMLUListElement>(null)
    // Opened by the focus that is owed to one of those folded away.
    const [all, setAll] = useState(
        () => many && focus !== null && !actions.slice(0, SHOWN).some((offer) => offer.id === focus)
    )
    const [query, setQuery] = useState('')
    // What takes the focus once the list has opened or closed, as the button pressed for it is gone then.
    const [owed, setOwed] = useState<'field' | 'opener'>()
    const field = useRef<HTMLInputElement>(null)
    const opener = useRef<HTMLButtonElement>(null)

    useEffect(() => {
        if (!owed) return
        if (owed === 'field') field.current?.focus()
        // A list that shrank has no button that opens it: its first action, then.
        else (opener.current ?? list.current?.querySelector<HTMLLIElement>('li[data-action]'))?.focus()
        setOwed(undefined)
    }, [owed])

    useEffect(() => {
        if (focus === null) return
        const item = [...(list.current?.querySelectorAll<HTMLLIElement>('li[data-action]') ?? [])].find(
            (each) => each.dataset.action === focus
        )
        // One that is folded away or left out by what was searched for is shown first.
        if (!item && ((many && !all) || query) && actions.some((offer) => offer.id === focus)) {
            setAll((was) => was || many)
            setQuery('')
            return
        }
        const button = item?.querySelector('button')
        // A button that can no longer be pressed cannot hold the focus: its action does.
        ;(button?.disabled ? item : button)?.focus()
        onFocused()
    }, [focus, onFocused, actions, many, all, query])

    // One button of an environment looks like the main one, and a dangerous one never does.
    const main = actions.find(
        (offer) => !offer.blocked && !isDanger(offer) && (offer.recommended || offer.style === 'primary')
    )
    const folded = many && !all
    const wanted = query.trim().toLocaleLowerCase()
    // Never reordered by state; one that may have a run is never folded away.
    const shown = actions.filter((offer, at) =>
        folded
            ? at < SHOWN || unconfirmed?.(offer.id)
            : !wanted || offer.label.toLocaleLowerCase().includes(wanted)
    )
    const rest = actions.filter((offer) => !shown.includes(offer))
    const waiting = rest.filter((offer) => offer.blocked).length

    return (
        <div className="place__offers">
            {/* It stays for as long as it was opened, whatever the list has come to since: what was searched
                for is never out of sight while it hides something. */}
            {all && (
                <div className="flex items-end gap-2">
                    <div className="flex-1">
                        <Field
                            ref={field}
                            type="search"
                            label={t('releases.findActions', { count: actions.length })}
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                        />
                    </div>
                    <Button
                        variant="quiet"
                        onClick={() => {
                            setAll(false)
                            setQuery('')
                            setOwed('opener')
                        }}
                    >
                        {t('releases.close')}
                    </Button>
                </div>
            )}
            {actions.length === 0 && !place.blocked && (
                <p className="text-s text-ink-soft">{t('releases.nothingToPress')}</p>
            )}
            <ul ref={list} className={place.environment ? 'offers' : 'offers offers--cols'}>
                {shown.map((offer) => {
                    const why = `why-${place.environment?.id ?? ''}-${offer.id}`
                    const own = offer.blocked && offer.blocked.code !== 'auth.forbidden'
                    const reasons: Reason[] = [
                        ...noteLines(offer),
                        ...offer.warnings.map((warning) => ({
                            key: warning.ruleId,
                            icon: <WarnIcon />,
                            tone: 'care' as const,
                            content: (
                                <Trans
                                    ns="operate"
                                    i18nKey="releases.warning"
                                    values={{ reason: <RuleReason key="reason" rule={warning} /> }}
                                />
                            )
                        }))
                    ]
                    if (own) {
                        const blocked = offer.blocked as Blocked
                        reasons.push({
                            key: 'why',
                            id: why,
                            icon: <BlockedIcon blocked={blocked} />,
                            content: <Why blocked={blocked} />
                        })
                    }
                    if (unconfirmed?.(offer.id)) {
                        reasons.push({
                            key: 'unconfirmed',
                            icon: <WarnIcon />,
                            tone: 'care',
                            content: t('releases.earlierPress')
                        })
                    }

                    return (
                        <Offer key={offer.id} data-action={offer.id} tabIndex={-1} reasons={reasons}>
                            <Button
                                variant={offer === main ? 'main' : isDanger(offer) ? 'danger' : 'default'}
                                wide
                                disabled={offer.blocked !== null || held}
                                onClick={() => onPress(offer)}
                                aria-describedby={own ? why : offer.blocked ? 'actions-forbidden' : undefined}
                            >
                                {offer.label}
                                {offer.recommended && <StarIcon />}
                            </Button>
                        </Offer>
                    )
                })}
            </ul>
            {folded && rest.length > 0 && (
                <Button
                    ref={opener}
                    variant="quiet"
                    wide
                    onClick={() => {
                        setAll(true)
                        setOwed('field')
                    }}
                >
                    {waiting > 0
                        ? t('releases.moreCountWaiting', { count: rest.length, waiting })
                        : t('releases.moreCount', { count: rest.length })}
                </Button>
            )}
            {all && shown.length === 0 && (
                <p role="status" className="text-s">
                    {t('releases.noActionNamed')}
                </p>
            )}
        </div>
    )
}

/** What is to be known of an action before it is pressed, one line each. */
function noteLines(offer: ActionOffer): Reason[] {
    const t = i18n.getFixedT(null, 'operate')
    const lines: Reason[] = []
    const say = (key: string, icon: ReactNode, content: string, tone?: Reason['tone']) =>
        lines.push({ key, icon, content, tone })

    if (offer.hidden) {
        say('hidden', <InfoIcon />, t('releases.hidden'))
    }
    if (offer.recommended) {
        say(
            'recommended',
            <StarIcon />,
            offer.recommendReason
                ? t('releases.recommendedWhy', { reason: offer.recommendReason })
                : t('releases.recommended'),
            'ink'
        )
    }
    if (offer.approvalsRequired > 0) {
        say('approvals', <ApprovalsIcon />, t('releases.approvals', { count: offer.approvalsRequired }))
    }
    if (offer.stepUp) {
        say('stepUp', <PasskeyIcon />, t('releases.stepUp'))
    }

    return lines
}

/** Of the same, what is not told by the steps beside a form that is open. */
export function Notes({ offer }: { offer: ActionOffer }) {
    const lines = noteLines(offer).filter(({ key }) => key === 'hidden' || key === 'recommended')

    return (
        <>
            {lines.map(({ key, content }) => (
                <p key={key} className="text-sm">
                    {content}
                </p>
            ))}
        </>
    )
}

function BlockedIcon({ blocked }: { blocked: Blocked }) {
    if (blocked.code === 'run.lock_conflict') return <LockIcon />
    if (blocked.code === 'run.freeze_active') return <SnowflakeIcon />

    return <InfoIcon />
}

/** What is said of the run that stands in the way. */
const HOLDER = {
    created: 'releases.holderCreated',
    awaiting_approval: 'releases.holderAwaiting',
    blocked: 'releases.holderBlocked',
    rejected: 'releases.holderRejected',
    expired: 'releases.holderExpired',
    queued: 'releases.holderQueued',
    cancelled: 'releases.holderCancelled',
    dispatch_failed: 'releases.holderDispatchFailed',
    running: 'releases.holderRunning',
    succeeded: 'releases.holderSucceeded',
    failed: 'releases.holderFailed',
    timed_out: 'releases.holderTimedOut'
} as const satisfies Record<RunStatus, string>

/** Why a button cannot be pressed, in words. */
export function Why({ id, blocked }: { id?: string; blocked: Blocked }) {
    const { t } = useTranslation('operate')
    const holder =
        blocked.code === 'run.lock_conflict'
            ? blocked.holder
            : blocked.code === 'run.rerun_not_allowed'
              ? blocked.blockedBy
              : null

    return (
        <div id={id} className="text-sm">
            <p>
                <Titled said={blocked} />
            </p>
            {holder && (
                <p>{t('releases.runHolder', { number: holder.number, word: t(HOLDER[holder.status]) })}</p>
            )}
            {blocked.code === 'run.rule_blocked' && (
                <ul className="list-disc pl-5">
                    {blocked.reasons.map((rule) => (
                        <li key={rule.ruleId}>
                            <RuleReason rule={rule} />
                        </li>
                    ))}
                </ul>
            )}
            {blocked.code === 'run.freeze_active' && (
                <p>
                    {blocked.freezeReason}
                    {blocked.freezeReason && blocked.freezeEndsAt && ' · '}
                    {blocked.freezeEndsAt &&
                        t('releases.frozenUntil', { time: timeText(blocked.freezeEndsAt) })}
                </p>
            )}
        </div>
    )
}
