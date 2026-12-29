// SPDX-License-Identifier: Apache-2.0
// Approvals and the passkey of an environment (12 §14). What a protected environment gets by itself, and what
// the organization requires at least, is said as such and never shown as chosen.

import { MAX_RUN_APPROVALS, PROJECT_ROLES, type ProjectRole, parseDuration } from '@grantgate/config-model'
import { ShieldIcon, WarnIcon } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { inBox } from '../action-sections.ts'
import { ROLES } from '../action-sentence.ts'
import { api, type Guardrails } from '../api.ts'
import { asWritten, type Item } from '../environment-facts.ts'
import { type Principals, principalsOf } from '../guard-facts.ts'
import { HelpButton } from '../help-button.tsx'
import { Named, readable, span } from './action-guards.tsx'
import { Choices } from './choices.tsx'
import type { Builder } from './configure.tsx'
import {
    policyAt,
    policyIssues,
    policyWriter,
    publishedEnvironment,
    readablePolicy,
    unset
} from './environment-policy.ts'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'

const ROLE_OPTIONS = PROJECT_ROLES.map((role) => ({ id: role, name: ROLES[role] }))
/** The roles of a project that approve at all (12 §12.3): a list of others alone adds nobody by them. */
const APPROVING: readonly string[] = ['approver', 'project_admin']
/** How long a request waits where nothing says, which publishing writes into every environment. */
const WAITS = '24h'
/** What a select shows for a value it does not offer. */
const WRITTEN = 'written'
const minuteMs = 60_000
const NOBODY: Principals = { roles: [], users: [], groups: [] }
const nobody = (list: Principals) => !list.roles.length && !list.users.length && !list.groups.length

export function EnvironmentApprovals({
    builder,
    environment,
    rails
}: {
    builder: Builder
    environment: Item
    rails: Guardrails | undefined
}) {
    const { t } = useTranslation('build')
    const approvals = policyAt(environment, 'approvals')
    if (!readablePolicy(approvals)) {
        return (
            <section className="stack" data-help="environment.policies.approvals">
                <div className="helphead">
                    <h3 className="h">{t('environments.approvals.title')}</h3>
                    <HelpButton
                        topic="environment.policies.approvals"
                        name={t('environments.approvals.title')}
                    />
                </div>
                <p className="soft">{t('environments.policies.unreadablePart')}</p>
                <Problems found={policyIssues(builder, environment, 'approvals')} />
            </section>
        )
    }

    return <Approvals builder={builder} environment={environment} rails={rails} />
}

function Approvals({
    builder,
    environment,
    rails
}: {
    builder: Builder
    environment: Item
    rails: Guardrails | undefined
}) {
    const { t } = useTranslation('build')
    const id = useId()
    const [picking, setPicking] = useState(false)
    const write = policyWriter(builder, environment)
    const published = publishedEnvironment(builder, environment)
    const guarded = environment.protected === true
    // What is there while nothing is written: publishing writes it into every environment.
    const own = guarded ? 1 : 0
    // A protected environment asks one approval by itself; the organization may ask for more.
    const least = guarded ? Math.max(1, rails?.minApprovalsOnProtected ?? 1) : 0
    const required = policyAt(environment, 'approvals', 'required')
    const self = policyAt(environment, 'approvals', 'preventSelfApproval')
    const expiresAfter = policyAt(environment, 'approvals', 'expiresAfter')
    const approvers = policyAt(environment, 'approvals', 'approvers')
    const list = principalsOf(approvers) ?? NOBODY
    const these = picking || !nobody(list)
    const choose = (next: Principals) => {
        setPicking(true)
        write(['approvals', 'approvers'], nobody(next) ? undefined : next)
    }
    // The list left for "anyone" while this sheet is open, to come back as it was.
    const left = useRef<unknown>(undefined)
    const anyone = () => {
        setPicking(false)
        if (!nobody(list)) left.current = approvers
        write(['approvals', 'approvers'], undefined)
    }
    const only = () => {
        setPicking(true)
        const back = left.current ?? (published && policyAt(published, 'approvals', 'approvers'))
        const had = principalsOf(back)
        if (had && !nobody(had)) write(['approvals', 'approvers'], back)
    }
    const noneByRole =
        list.roles.length > 0 && !list.users.length && !list.roles.some((role) => APPROVING.includes(role))
    // Typed here, the box keeps what was typed; else what says the wait by itself is not shown as written.
    const [typed, setTyped] = useState<string>()
    const counts = typeof expiresAfter === 'string' ? expiresAfter : WAITS
    const lasts =
        expiresAfter === undefined || typeof expiresAfter === 'string' ? parseDuration(counts) : undefined
    const offered = Array.from({ length: MAX_RUN_APPROVALS + 1 }, (_, count) => count).filter(
        (count) => count !== own && (count >= least || count === required)
    )
    const counted =
        required === undefined || required === own
            ? ''
            : offered.includes(required as number)
              ? String(required)
              : WRITTEN
    const asked = self === undefined || self === true ? '' : self === false ? 'false' : WRITTEN
    const writtenOption = (value: unknown) => (
        <option value={WRITTEN}>{t('environments.approvals.written', { value: asWritten(value) })}</option>
    )

    return (
        <section className="stack" data-help="environment.policies.approvals">
            <div className="helphead">
                <h3 className="h">{t('environments.approvals.title')}</h3>
                <HelpButton topic="environment.policies.approvals" name={t('environments.approvals.title')} />
            </div>
            <Labelled
                label={t('environments.approvals.required')}
                help={t('environments.approvals.more')}
                found={policyIssues(builder, environment, 'approvals', 'required')}
            >
                {(tied) => (
                    <select
                        {...tied}
                        className="input"
                        value={counted}
                        onChange={(event) =>
                            write(
                                ['approvals', 'required'],
                                event.target.value === ''
                                    ? unset(published, ['approvals', 'required'], own)
                                    : Number(event.target.value)
                            )
                        }
                    >
                        <option value="">
                            {guarded
                                ? t('environments.approvals.unsetProtected', { count: least })
                                : t('environments.approvals.unset')}
                        </option>
                        {offered.map((count) => (
                            <option key={count} value={String(count)}>
                                {count}
                            </option>
                        ))}
                        {counted === WRITTEN && writtenOption(required)}
                    </select>
                )}
            </Labelled>
            {guarded && rails && rails.minApprovalsOnProtected > 0 && (
                <p className="held">
                    <ShieldIcon />
                    <span>{t('environments.rails.approvals', { count: rails.minApprovalsOnProtected })}</span>
                </p>
            )}
            {readable(approvers) ? (
                <fieldset className="control">
                    <legend className="label">{t('environments.approvals.who')}</legend>
                    <div className="choices">
                        <label className="check">
                            <input type="radio" name={id} checked={!these} onChange={anyone} />
                            {t('environments.approvals.anyone')}
                        </label>
                        <label className="check">
                            <input type="radio" name={id} checked={these} onChange={only} />
                            {t('environments.approvals.these')}
                        </label>
                    </div>
                    <p className="help">{t('guards.approve.help')}</p>
                    <p className="help">{t('environments.approvals.ownList')}</p>
                    {these && (
                        <Choices
                            legend={t('environments.approvals.roles')}
                            options={ROLE_OPTIONS}
                            chosen={list.roles}
                            onChoose={(roles) => choose({ ...list, roles: roles as ProjectRole[] })}
                        >
                            <Named list={list} onChange={choose} what="approve" />
                            {nobody(list) && (
                                <p className="help" role="status">
                                    {t('environments.approvals.tick')}
                                </p>
                            )}
                            {!nobody(list) && !list.roles.length && !list.users.length && (
                                <p className="fault fault--care" role="status">
                                    <WarnIcon />
                                    <span>{t('environments.approvals.groupsOnly')}</span>
                                </p>
                            )}
                            {noneByRole && (
                                <p className="fault fault--care" role="status">
                                    <WarnIcon />
                                    <span>{t('environments.approvals.noneByRole')}</span>
                                </p>
                            )}
                            {list.groups.length > 0 && <p className="help">{t('guards.run.groups')}</p>}
                        </Choices>
                    )}
                    <Problems found={policyIssues(builder, environment, 'approvals', 'approvers')} />
                </fieldset>
            ) : (
                <p className="soft">{t('environments.policies.unreadablePart')}</p>
            )}
            {guarded && self !== false ? (
                <p className="held">
                    <ShieldIcon />
                    <span>{t('environments.approvals.selfProtected')}</span>
                </p>
            ) : (
                <Labelled
                    label={t('environments.approvals.self')}
                    help={guarded ? t('environments.approvals.selfProtected') : undefined}
                    found={policyIssues(builder, environment, 'approvals', 'preventSelfApproval')}
                >
                    {(tied) => (
                        <select
                            {...tied}
                            className="input"
                            value={asked}
                            onChange={(event) =>
                                write(
                                    ['approvals', 'preventSelfApproval'],
                                    event.target.value === ''
                                        ? unset(published, ['approvals', 'preventSelfApproval'], true)
                                        : false
                                )
                            }
                        >
                            <option value="">{t('environments.approvals.selfNo')}</option>
                            <option value="false">{t('environments.approvals.selfYes')}</option>
                            {asked === WRITTEN && writtenOption(self)}
                        </select>
                    )}
                </Labelled>
            )}
            <Labelled
                label={t('environments.approvals.stands')}
                help={t('environments.approvals.standsHelp')}
                found={policyIssues(builder, environment, 'approvals', 'expiresAfter')}
            >
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        spellCheck={false}
                        placeholder={WAITS}
                        // What is no text is shown as it is written; typing over it writes a text.
                        value={typed ?? (expiresAfter === WAITS ? '' : inBox(expiresAfter))}
                        onChange={(event) => {
                            setTyped(event.target.value)
                            write(
                                ['approvals', 'expiresAfter'],
                                event.target.value || unset(published, ['approvals', 'expiresAfter'], WAITS),
                                'typing'
                            )
                        }}
                        onBlur={() => setTyped(undefined)}
                    />
                )}
            </Labelled>
            {/* Said only of what publishing takes: from a minute to 30 days. */}
            {lasts !== undefined && lasts >= minuteMs && lasts <= 30 * 24 * 60 * minuteMs && (
                <p className="help">{t('environments.approvals.standsFor', { span: span(lasts, t) })}</p>
            )}
        </section>
    )
}

export function EnvironmentPasskey({ builder, environment }: { builder: Builder; environment: Item }) {
    const { t } = useTranslation('build')
    const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta })
    const write = policyWriter(builder, environment)
    const guarded = environment.protected === true
    const stepUp = policyAt(environment, 'stepUp')
    const published = publishedEnvironment(builder, environment)
    const asked = guarded || stepUp === true
    const found = policyIssues(builder, environment, 'stepUp')

    return (
        <section className="stack" data-help="environment.policies.stepUp">
            <div className="helphead">
                <h3 className="h">{t('environments.passkey.title')}</h3>
                <HelpButton topic="environment.policies.stepUp" name={t('environments.passkey.title')} />
            </div>
            {guarded ? (
                <p className="held">
                    <ShieldIcon />
                    <span>{t('environments.passkey.protected')}</span>
                </p>
            ) : (
                <label className="check">
                    <input
                        type="checkbox"
                        checked={stepUp === true}
                        onChange={(event) =>
                            write(['stepUp'], event.target.checked || unset(published, ['stepUp'], false))
                        }
                    />
                    {t('environments.passkey.ask')}
                </label>
            )}
            {asked && meta.data && !meta.data.auth?.passkey && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>{t('environments.passkey.off')}</span>
                </p>
            )}
            {found.length > 0 && <Problems found={found} />}
        </section>
    )
}
