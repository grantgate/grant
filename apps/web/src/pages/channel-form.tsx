// SPDX-License-Identifier: Apache-2.0
// A channel being added or changed (04 §13.1): its name, the connection it posts through, where it posts and
// how its cards are written. The draft gets it on Save.

import { postsToWebhook, VAR_NAME } from '@grantgate/config-model'
import { Button, ErrorIcon, Field } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type FormEvent, type MouseEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ConnectionView } from '../api.ts'
import { type Held, heldOf, type Mode, mendWord, targetProblem, unshownTarget } from '../channel-edits.ts'
import { connectionOf, KEY_SECRET } from '../channel-facts.ts'
import { choiceHelp, choiceName, shut } from '../connection-choice.ts'
import { Dialog } from '../dialog.tsx'
import type { Located } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { asWritten, type Item, textOf } from '../environment-facts.ts'
import { HelpBox } from '../help-button.tsx'
import { useBuilder } from './configure.tsx'
import { Labelled } from './labelled.tsx'
import { Problems } from './problems.tsx'
import { secretsKey } from './secret-values.tsx'
import { TimeZone } from './time-zone.tsx'
import { Ways } from './ways.tsx'

export function ChannelForm({
    channel,
    others,
    connections,
    published,
    senders,
    zone,
    found = [],
    onSave,
    onClose
}: {
    /** The one being changed; none while one is added. */
    channel?: Item
    /** The names taken by the others. */
    others: readonly string[]
    connections: readonly ConnectionView[]
    /** The connection the published channel posts through, where there is one. */
    published?: string | undefined
    senders: ReadonlySet<string>
    /** The project's time zone, which holds where the channel names none. */
    zone: string
    found?: readonly Located[]
    /** Why the draft did not take it, if it did not. */
    onSave: (held: Held, opened: Held) => DraftWord | undefined
    onClose: () => void
}) {
    const { t } = useTranslation('build')
    const form = useId()
    const secrets = useId()
    // As it was when opened: someone else's change since then is not written back over.
    const [opened] = useState(() => heldOf(channel))
    const [held, setHeld] = useState(opened)
    // A space and a secret's name are not the same thing: each way keeps what was typed for it.
    const [other, setOther] = useState('')
    const [tried, setTried] = useState(false)
    const [refused, setRefused] = useState<DraftWord>()
    const set = (next: Partial<Held>) => setHeld((now) => ({ ...now, ...next }))

    const offered = connections.filter((each) => senders.has(each.kind))
    const row = connectionOf({ connection: held.connection }, connections)
    const listed = offered.some((each) => each.id === row?.id)
    // The one written stays in the list though nothing can be posted with it, or it is not there.
    const wrote = connectionOf({ connection: opened.connection }, connections)
    const live = connectionOf({ connection: published }, connections)
    const kept = opened.connection !== '' && !offered.some((each) => each.id === wrote?.id)
    const choose = (id: string) => {
        // What was written comes back with its kind, which only a connection of another kind changes.
        if (id.toLowerCase() === opened.connection.toLowerCase()) {
            return set({ connection: opened.connection, kind: opened.kind })
        }
        const next = offered.find((each) => each.id === id)
        if (next) set({ connection: id, kind: next.kind })
    }
    // A written target that may be a credential is never put in the box.
    const secret = unshownTarget(opened)
    // A box emptied of what was typed over it is one never touched.
    const write = (target: string) =>
        set({ target: !target && secret && held.mode === opened.mode ? opened.target : target })
    const turn = (mode: Mode) => {
        if (mode === held.mode) return
        set({ mode, target: other })
        setOther(held.target)
    }

    const named = held.name.trim()
    const nameProblem = !named
        ? t('channels.form.giveName')
        : others.some((each) => each.trim().toLowerCase() === named.toLowerCase()) &&
            named !== opened.name.trim()
          ? t('channels.form.nameTaken')
          : undefined
    // What was written already is said by the draft check, and holds nothing else up.
    const moved = !channel || held.target !== opened.target || held.mode !== opened.mode
    const wrong = moved || held.kind !== opened.kind ? targetProblem(held) : undefined
    const targetError =
        wrong && (wrong === 'url' ? t(mendWord(wrong, held)) : t(`channels.form.target.${wrong}`))
    // Only said to be there, with what puts it right.
    const hidden = held.target === opened.target ? secret : undefined
    const hiddenError = hidden && `${t(mendWord(hidden, opened))} ${t('channels.target.replace')}`
    const connectionError = !channel && !held.connection ? t('channels.form.giveConnection') : undefined
    const at = (field: string) => found.filter((issue) => issue.at[2] === field)
    const fields = ['name', 'connection', 'mode', 'target', 'locale', 'timezone']
    const rest = found.filter((issue) => !fields.includes(String(issue.at[2])))
    const webhook = postsToWebhook(held)
    const { project, organization, client, stopped } = useBuilder()
    // Never a value: which names this project keeps a webhook URL under.
    const values = useQuery({
        queryKey: secretsKey(organization, project),
        queryFn: () => client.projectSecrets(project),
        enabled: webhook && !stopped
    })
    // Nothing is said of a connection the list does not tell to keep addresses of projects.
    const keeper = values.data?.connections.find((each) => each.id === row?.id && each.keeps === 'address')
    const ours =
        values.data?.items.flatMap((each) => (each.connectionId === keeper?.id ? [each.name] : [])) ?? []
    const suggested = [...new Set([...(row?.secrets.map((each) => each.name) ?? []), ...ours])].filter(
        (name) => name !== KEY_SECRET
    )
    // What is said of a name is said once it is finished, not of each letter on the way to it.
    const [finished, setFinished] = useState(opened.target)
    const under = held.target.trim()
    const keptAt =
        !webhook ||
        held.target !== finished ||
        !keeper?.allowed ||
        !VAR_NAME.test(under) ||
        under === KEY_SECRET
            ? undefined
            : ours.includes(under)
              ? 'keptHere'
              : keeper.secrets.includes(under)
                ? 'keptThere'
                : 'keptNowhere'

    // Pressing these leaves the focus where it is: what is said on leaving the name would otherwise move
    // them from under the pointer before the press is done.
    const stay = (event: MouseEvent) => event.preventDefault()

    const save = (event: FormEvent) => {
        event.preventDefault()
        setTried(true)
        if (nameProblem || targetError || connectionError) return

        const why = onSave(held, opened)
        setRefused(why)
        if (why === undefined) onClose()
    }

    return (
        <Dialog
            title={
                channel
                    ? t('channels.form.titleChange', { name: opened.name || textOf(channel.id) })
                    : t('channels.form.titleAdd')
            }
            onClose={onClose}
            actions={
                <>
                    <Button onClick={onClose} onMouseDown={stay}>
                        {t('channels.form.cancel')}
                    </Button>
                    <Button type="submit" form={form} variant="main" onMouseDown={stay}>
                        {channel ? t('channels.form.save') : t('channels.form.add')}
                    </Button>
                </>
            }
        >
            <form id={form} className="envname" onSubmit={save} noValidate>
                <Field
                    label={t('channels.form.name')}
                    value={held.name}
                    maxLength={60}
                    autoFocus
                    onChange={(event) => set({ name: event.target.value })}
                    error={tried ? nameProblem : undefined}
                />
                <Problems found={at('name')} />
                <Labelled
                    label={t('channels.form.connection')}
                    help={choiceHelp(offered, row, t)}
                    error={tried ? connectionError : undefined}
                    found={at('connection')}
                >
                    {(tied) => (
                        <select
                            {...tied}
                            className="input"
                            value={listed ? (row as ConnectionView).id : held.connection}
                            onChange={(event) => choose(event.target.value)}
                        >
                            {/* None can be gone back to where the channel was written with none. */}
                            {(channel ? !opened.connection : !held.connection) && (
                                <option value="" disabled={!channel}>
                                    {t(channel ? 'channels.noConnection' : 'channels.form.chooseConnection')}
                                </option>
                            )}
                            {offered.map((each) => (
                                <option
                                    key={each.id}
                                    value={each.id}
                                    // The one it was written with can be gone back to.
                                    disabled={shut(each) && ![row?.id, wrote?.id, live?.id].includes(each.id)}
                                >
                                    {choiceName(each.name, each, t)}
                                </option>
                            ))}
                            {kept && (
                                <option value={opened.connection}>{wrote?.name ?? t('channels.gone')}</option>
                            )}
                        </select>
                    )}
                </Labelled>
                <p className="help">
                    {offered.length === 0 && `${t('channels.form.noSender')} `}
                    <Link to="/connections/new" target="_blank" rel="noopener" className="underline">
                        {t('channels.form.addConnection')}
                    </Link>{' '}
                    {t('channels.form.opensTab')}
                </p>
                {/* An address of email is posted to in one way only (03 §10.1). */}
                {held.kind !== 'email' && held.kind !== 'webhook' && (
                    <HelpBox topic="channel.mode" name={t('channels.form.mode')}>
                        <Ways
                            legend={t('channels.form.mode')}
                            name="mode"
                            options={[
                                ['app', t('channels.form.app'), t('channels.form.appWhat')],
                                ['webhook', t('channels.form.webhook'), t('channels.form.webhookWhat')]
                            ]}
                            chosen={held.mode}
                            onChoose={(mode) => turn(mode as Mode)}
                            found={at('mode')}
                        />
                    </HelpBox>
                )}
                <HelpBox
                    topic="channel.target"
                    name={t(
                        webhook
                            ? 'channels.form.secret'
                            : held.kind === 'google_chat'
                              ? 'channels.form.space'
                              : 'channels.form.address'
                    )}
                >
                    <Labelled
                        label={t(
                            webhook
                                ? 'channels.form.secret'
                                : held.kind === 'google_chat'
                                  ? 'channels.form.space'
                                  : 'channels.form.address'
                        )}
                        help={
                            webhook
                                ? t('channels.form.secretHelp')
                                : held.kind === 'google_chat'
                                  ? t('channels.form.spaceHelp')
                                  : undefined
                        }
                        error={hiddenError ?? (tried ? targetError : undefined)}
                        found={at('target')}
                    >
                        {(tied) => (
                            <input
                                {...tied}
                                className="input input--code"
                                spellCheck={false}
                                list={webhook ? secrets : undefined}
                                placeholder={
                                    hidden
                                        ? t(
                                              hidden === 'url'
                                                  ? 'channels.target.aUrl'
                                                  : 'channels.target.unshown'
                                          )
                                        : undefined
                                }
                                value={hidden ? '' : held.target}
                                onChange={(event) => write(event.target.value)}
                                onBlur={() => setFinished(held.target)}
                            />
                        )}
                    </Labelled>
                </HelpBox>
                {webhook && (
                    <datalist id={secrets}>
                        {suggested.map((name) => (
                            <option key={name} value={name} />
                        ))}
                    </datalist>
                )}
                {webhook && (
                    // Always there, so that a screen reader is told what appears in it.
                    <p className={keptAt ? 'help' : 'sr-only'} role="status">
                        {keptAt && t(`channels.form.${keptAt}`, { connection: keeper?.name })}
                        {keptAt && row?.status === 'disabled' && (
                            <> {t('channels.form.off', { connection: row.name })}</>
                        )}
                        {keptAt === 'keptNowhere' && (
                            <>
                                {' '}
                                <Link
                                    to="/projects/$project/configure/variables"
                                    params={{ project }}
                                    search={{ secret: under, connection: keeper?.id as string }}
                                    target="_blank"
                                    rel="noopener"
                                    className="underline"
                                >
                                    {t('channels.form.openSecret', { name: under })}
                                </Link>{' '}
                                {t('channels.form.opensTab')}
                            </>
                        )}
                    </p>
                )}
                <Labelled label={t('channels.form.language')} found={at('locale')}>
                    {(tied) => (
                        <select
                            {...tied}
                            className="input"
                            value={held.locale}
                            onChange={(event) => set({ locale: event.target.value })}
                        >
                            {(['en', 'th'] as const).map((each) => (
                                <option key={each} value={each}>
                                    {t(`channels.language.${each}`)}
                                </option>
                            ))}
                            {opened.locale !== 'en' && opened.locale !== 'th' && (
                                <option value={opened.locale}>{asWritten(opened.locale)}</option>
                            )}
                        </select>
                    )}
                </Labelled>
                <TimeZone
                    label={t('channels.form.zone')}
                    help={t('channels.form.zoneHelp', { zone })}
                    value={held.timezone || undefined}
                    found={at('timezone')}
                    onChange={(value) => set({ timezone: value ?? '' })}
                />
                {rest.length > 0 && <Problems found={rest} />}
                {refused && (
                    <p role="alert" className="fault">
                        <ErrorIcon />
                        <span>{t(refused)}</span>
                    </p>
                )}
            </form>
        </Dialog>
    )
}
