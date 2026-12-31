// SPDX-License-Identifier: Apache-2.0
// Importing an export or a template as a new project (04 §17.2, 03 §21.3, 09 D-09.28): paste or open the
// file, check it, name the project, give its placeholders values, read what it would run, then create it
// with the file as its draft. Nothing is published: the draft goes through review and publish (04 D-04.8).

import { TEMPLATE_ID } from '@grantgate/config-model'
import { Button, Field } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import type { TOptions } from 'i18next'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    ApiError,
    apiFor,
    type ConfigIssue,
    type ConnectionView,
    type ImportCheck,
    type ImportPlaceholder
} from '../api.ts'
import { requireFiniteConfigNumbers } from '../config-json.ts'
import type { SettingsErrorWord } from '../error-words.ts'
import { HelpButton } from '../help-button.tsx'
import { Markdown } from '../markdown.tsx'
import { said } from '../notice.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError, useAskAgainWhenRefused } from '../org-gate.tsx'
import { ErrorNote, Issues } from '../ui.tsx'

export interface ImportSearch {
    template?: string
    /** A template id the export schema does not allow, kept to say why it was not opened. */
    templateInvalid?: string
}

/** `?template=` opens the import page with that built-in template's envelope loaded. */
export function readImportSearch(search: Record<string, unknown>): ImportSearch {
    if (typeof search.template !== 'string' || search.template === '') return {}

    return TEMPLATE_ID.test(search.template)
        ? { template: search.template }
        : { templateInvalid: search.template }
}

export function ImportProject() {
    const { t } = useTranslation('settings')
    const search = useSearch({ strict: false }) as ImportSearch
    const templateId = search.template
    const invalid = search.templateInvalid

    return (
        <OrgGate
            title={t('import.title')}
            help="project.import"
            permission="project.create"
            wide
            ownHeading={templateId !== undefined}
        >
            {(me, organization) => (
                <>
                    {invalid !== undefined && (
                        <p role="alert" className="fault">
                            <Trans
                                i18nKey="import.invalidId"
                                ns="settings"
                                values={{
                                    id: <code>{invalid}</code>,
                                    tail: me.permissions.includes('project.configure')
                                        ? t('import.orFile')
                                        : t('import.period'),
                                    link: (
                                        <Link to="/projects" className="underline">
                                            {t('import.projectsLink')}
                                        </Link>
                                    )
                                }}
                            />
                        </p>
                    )}
                    {me.permissions.includes('project.configure') ? (
                        <Importer key={templateId ?? 'plain'} organization={organization} />
                    ) : (
                        <>
                            {templateId !== undefined && <Heading words={t('import.title')} />}
                            <p>{t('import.plainRole')}</p>
                        </>
                    )}
                </>
            )}
        </OrgGate>
    )
}

/** The heading of a page opened on a template, which writes its own: with the page's `?`, as the gate's has. */
function Heading({ words }: { words: string }) {
    return (
        <div className="helphead">
            <h1 className="title">{words}</h1>
            <HelpButton topic="project.import" name={words} />
        </div>
    )
}

type ValuePlaceholder = Extract<ImportPlaceholder, { type: 'value' }>
type ConnectionPlaceholder = Extract<ImportPlaceholder, { type: 'connection' }>

/** What the person typed for a placeholder, as the import sends it: several emails one per line. */
function bindingOf(placeholder: ValuePlaceholder, typed: string | undefined): string | string[] | null {
    if (placeholder.multiple) {
        const emails = (typed ?? '')
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')

        return emails.length > 0 ? emails : null
    }

    // Spaces around a pasted value are not part of it.
    const value = (typed ?? '').trim()

    return value === '' ? null : value
}

/** A page-written problem, kept as a key and its values so a language switch still follows. */
interface SaidProblem {
    saidKey: SettingsErrorWord
    saidValues?: Record<string, unknown>
    hintKey?: SettingsErrorWord
    code: string
    status: number
    body: Record<string, unknown>
}

const saidProblem = (
    code: string,
    saidKey: SettingsErrorWord,
    saidValues?: Record<string, unknown>,
    hintKey?: SettingsErrorWord
): SaidProblem => ({ code, status: 0, body: {}, saidKey, saidValues, hintKey })

function ImportErrorNote({ error }: { error: unknown }) {
    const { t } = useTranslation('settings')

    if (error !== null && typeof error === 'object' && 'saidKey' in error) {
        const said = error as SaidProblem

        return (
            <ErrorNote
                error={{
                    code: said.code,
                    status: said.status,
                    body: said.body,
                    message: t(said.saidKey, said.saidValues as TOptions),
                    hint: said.hintKey ? t(said.hintKey) : undefined
                }}
            />
        )
    }

    return <ErrorNote error={error} />
}

function Importer({ organization }: { organization: PinnedOrganization }) {
    const { t } = useTranslation('settings')
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const search = useSearch({ strict: false }) as ImportSearch
    const templateId = search.template
    const { id: org, client, stopped } = organization
    const [text, setText] = useState('')
    // A check belongs to the text it was made for: edited since, it says nothing about it.
    const [checked, setChecked] = useState<{ text: string; envelope: unknown; result: ImportCheck } | null>(
        null
    )
    const [slug, setSlug] = useState('')
    const [name, setName] = useState('')
    const [values, setValues] = useState<Record<string, string>>({})
    /** The connection chosen for each connection placeholder, by id; none chosen leaves it to bind later. */
    const [chosen, setChosen] = useState<Record<string, string>>({})
    const orgConnections = useQuery({
        queryKey: ['connections', org],
        queryFn: () => client.connections(),
        enabled: !stopped
    })
    const connectorKinds = useQuery({
        queryKey: ['connector-kinds', org],
        queryFn: () => client.connectorKinds(),
        enabled: !stopped
    })
    const connectorName = (kind: string | undefined) =>
        kind === undefined ? '' : (connectorKinds.data?.find((each) => each.kind === kind)?.name ?? kind)
    const template = useQuery({
        queryKey: ['template', org, templateId, organization.viewer],
        queryFn: () => apiFor(org, organization.viewer).template(templateId as string),
        enabled: templateId !== undefined && !stopped
    })
    useAskAgainOnError(template.error)
    const askAgain = useAskAgainWhenRefused()
    const loadedTemplate = useRef<string | null>(null)
    const autoChecked = useRef<string | null>(null)
    const checkSeq = useRef(0)

    useEffect(() => {
        if (!templateId || template.data === undefined || loadedTemplate.current === templateId) return
        loadedTemplate.current = templateId
        setText(JSON.stringify(template.data, null, 2))
    }, [templateId, template.data])
    // The review is of what the values typed make it: changing one, it is read again.
    const [reviewedFor, setReviewedFor] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [checkFailed, setCheckFailed] = useState(false)
    const shown = checked?.text === text ? checked : null
    const reviewKey = JSON.stringify({ values, chosen })
    const reviewed = reviewedFor === reviewKey
    const refused =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as ConfigIssue[])
            : []
    // What is wrong with the slug or name is said at its field, not as the server's pattern in the list.
    const badSlug = refused.some((issue) => issue.path === 'project.slug')
    const badName = refused.some((issue) => issue.path === 'project.name')
    const listed = refused.filter((issue) => issue.path !== 'project.slug' && issue.path !== 'project.name')

    const check = async () => {
        const seq = ++checkSeq.current
        setBusy(true)
        setError(null)

        try {
            let envelope: unknown

            try {
                envelope = JSON.parse(text)
            } catch (caught) {
                throw saidProblem(
                    'json',
                    'import.notJson',
                    { detail: (caught as Error).message },
                    'import.notJsonHint'
                )
            }

            requireFiniteConfigNumbers(envelope)
            const result = await client.checkImport(envelope)
            const defaults: Record<string, string> = {}

            for (const placeholder of result.placeholders) {
                if (placeholder.type === 'value' && placeholder.default !== undefined) {
                    defaults[placeholder.name] = placeholder.default
                }
            }

            // An earlier check that lands now belongs to text the page has moved on from.
            if (seq !== checkSeq.current) return
            setChecked({ text, envelope, result })
            setCheckFailed(false)
            setSlug(result.project?.slug ?? '')
            setName(result.project?.name ?? '')
            setValues(defaults)
            setReviewedFor(null)
        } catch (caught) {
            askAgain(caught)
            if (seq !== checkSeq.current) return
            setCheckFailed(true)
            setError(caught)
        } finally {
            if (seq === checkSeq.current) setBusy(false)
        }
    }

    // A template is checked once after it is loaded; the ref stops a second run when its text changes.
    // biome-ignore lint/correctness/useExhaustiveDependencies: `check` changes with every render, and is run once
    useEffect(() => {
        if (!templateId || loadedTemplate.current !== templateId || autoChecked.current === templateId) return
        if (text.trim() === '') return
        autoChecked.current = templateId
        void check()
    }, [templateId, text])

    const create = async (event: FormEvent) => {
        event.preventDefault()

        if (!shown) {
            return
        }

        setBusy(true)
        setError(null)

        try {
            const bindings: Record<string, string | string[] | null> = {}

            for (const placeholder of shown.result.placeholders) {
                if (
                    placeholder.type === 'connection' &&
                    placeholder.uses.length > 0 &&
                    chosen[placeholder.name]
                ) {
                    bindings[placeholder.name] = chosen[placeholder.name] as string
                }

                if (placeholder.type === 'value' && placeholder.uses.length > 0) {
                    // Left at its default, a value is not sent, so the server fills the default itself.
                    if (
                        placeholder.default === undefined ||
                        values[placeholder.name] !== placeholder.default
                    ) {
                        bindings[placeholder.name] = bindingOf(placeholder, values[placeholder.name])
                    }
                }
            }

            const imported = await client.importProject({
                envelope: shown.envelope,
                project: { slug, name },
                bindings,
                reviewedRisks: true
            })

            await queryClient.invalidateQueries({ queryKey: ['projects'] })
            await navigate({
                to: '/projects/$project',
                params: { project: imported.project.slug },
                state: {
                    notice: {
                        parts: [
                            said('settings:import.importedNotice', {
                                project: imported.project.name
                            }),
                            ...(imported.unboundConnections.length > 0
                                ? [said('settings:import.publishingUnbound')]
                                : []),
                            ...(imported.secrets.length > 0 ? [said('settings:import.noSecrets')] : []),
                            said(
                                imported.errors.length > 0
                                    ? 'settings:import.fixFindings'
                                    : 'settings:import.reviewPublish'
                            )
                        ]
                    },
                    ...(imported.errors.length + imported.warnings.length > 0 && {
                        findings: {
                            draftId: imported.draft.id,
                            draftVersion: imported.draft.draftVersion,
                            errors: imported.errors,
                            warnings: imported.warnings
                        }
                    })
                }
            })
        } catch (caught) {
            askAgain(caught)
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    const readFile = async (file: File | undefined) => {
        if (!file) {
            return
        }

        try {
            setText(await file.text())
        } catch (caught) {
            setError(
                saidProblem(
                    'file',
                    'import.fileUnread',
                    { name: file.name, detail: (caught as Error).message },
                    'import.fileUnreadHint'
                )
            )
        }
    }

    const result = shown?.result
    // Only what the document uses: a placeholder it never uses needs nothing.
    const used = result?.placeholders.filter((each) => each.uses.length > 0) ?? []
    const valuesNeeded = used.filter((each): each is ValuePlaceholder => each.type === 'value')
    const connections = used.filter((each): each is ConnectionPlaceholder => each.type === 'connection')
    /** A `${NAME}` among a button's users, as the values typed so far make it. */
    const resolve = (user: string): string[] => {
        const name = /^\s*\$\{([A-Z][A-Z0-9_]*)\}\s*$/.exec(user)?.[1]
        const placeholder = valuesNeeded.find((each) => each.name === name)

        if (!placeholder) {
            return [user]
        }

        const bound = bindingOf(placeholder, values[placeholder.name])

        return bound === null ? [] : Array.isArray(bound) ? bound : [bound]
    }

    /**
     * A value as importing will bind it: a whole `${NAME}` becomes the value typed so far, or else the
     * file's default. Anything else, a `${NAME}` inside other text included, stays as it is: import binds
     * only whole placeholders, so that is what the button will use.
     */
    const fill = (text: string) => {
        const name = /^\s*\$\{([A-Z][A-Z0-9_]*)\}\s*$/.exec(text)?.[1]
        const placeholder = valuesNeeded.find((each) => each.name === name)

        if (!placeholder) {
            return text
        }

        const bound = bindingOf(placeholder, values[placeholder.name])

        return Array.isArray(bound) ? bound.join(', ') : (bound ?? placeholder.default ?? text)
    }

    if (templateId !== undefined && template.isError && template.data === undefined) {
        return (
            <>
                <Heading words={t('import.title')} />
                <section className="sections" aria-label={t('import.template')}>
                    <ImportErrorNote error={template.error} />
                    <button type="button" className="underline" onClick={() => void template.refetch()}>
                        {t('import.tryAgain')}
                    </button>
                    <p>
                        {t('import.cannotReadTemplate')}{' '}
                        <Link to="/projects" className="underline">
                            {t('import.projectsLink')}
                        </Link>
                        {t('import.orPlainForm')}{' '}
                        <Link to="/import" className="underline">
                            {t('import.plainForm')}
                        </Link>
                        {t('import.period')}
                    </p>
                </section>
            </>
        )
    }

    const templateReadme = template.data?.docs?.readme
    const notes = result?.docs?.readme ?? templateReadme

    return (
        <>
            {templateId && (
                <Heading
                    words={t('import.newFrom', {
                        template: template.data?.metadata?.name ?? t('import.aTemplate')
                    })}
                />
            )}
            <div className="sections">
                {templateId && (
                    <section className="sections" aria-label={t('import.template')}>
                        {template.isPending && <p>{t('import.loadingTemplate')}</p>}
                        <ErrorNote error={template.error}>
                            <button
                                type="button"
                                className="underline"
                                onClick={() => void template.refetch()}
                            >
                                {t('import.tryAgain')}
                            </button>
                        </ErrorNote>
                        {orgConnections.isError && (
                            <p className="help">{t('import.connectionsUnreadTemplate')}</p>
                        )}
                        <details className="sections">
                            <summary>{t('import.templateJson')}</summary>
                            <textarea
                                aria-label={t('import.export')}
                                className="input input--code h-64"
                                value={text}
                                onChange={(event) => setText(event.target.value)}
                            />
                        </details>
                    </section>
                )}
                {!templateId && (
                    <>
                        <label className="control">
                            <span className="label">{t('import.exportLabel')}</span>
                            <textarea
                                aria-label={t('import.export')}
                                className="input input--code h-64"
                                value={text}
                                onChange={(event) => setText(event.target.value)}
                            />
                        </label>
                        <label className="max-w-full">
                            {t('import.orFilePick')}{' '}
                            {/* A browser draws it wider than a phone of 320 px (WCAG 1.4.10). */}
                            <input
                                className="max-w-full"
                                type="file"
                                accept=".json,application/json"
                                onChange={(event) => {
                                    const chosen = event.target.files?.[0]
                                    // So that the same file, mended on disk, is a change when it is chosen again.
                                    event.target.value = ''
                                    void readFile(chosen)
                                }}
                            />
                        </label>
                    </>
                )}
                {/* A template just checked as loaded needs no Check until it is edited or the check failed. */}
                {(templateId === undefined ||
                    checkFailed ||
                    (result !== undefined && result.errors.length > 0) ||
                    (checked !== null && checked.text !== text)) && (
                    // One button in ink: checking, until there is something checked to create.
                    <Button
                        variant={result?.errors.length === 0 && result.risks ? 'default' : 'main'}
                        onClick={check}
                        disabled={busy || stopped || text.trim() === ''}
                    >
                        {t('import.check')}
                    </Button>
                )}

                {result && result.errors.length > 0 && (
                    <section className="sections">
                        <p>{t('import.cannotImport')}</p>
                        <Issues
                            title={t('import.errors')}
                            issues={result.errors}
                            whole={t('import.exportWhole')}
                        />
                        <Issues
                            title={t('import.warnings')}
                            tone="care"
                            issues={result.warnings}
                            whole={t('import.exportWhole')}
                        />
                    </section>
                )}

                {result && result.errors.length === 0 && result.risks && (
                    <form onSubmit={create} className="sections draft">
                        {result.metadata && (
                            <p>
                                <Trans
                                    i18nKey="import.templateLine"
                                    ns="settings"
                                    values={{
                                        name: <strong>{result.metadata.name}</strong>,
                                        version: <>{result.metadata.version}</>,
                                        description: <>{result.metadata.description}</>
                                    }}
                                />
                            </p>
                        )}
                        {result.docs?.summary && <p className="help">{result.docs.summary}</p>}
                        <Issues
                            title={t('import.warnings')}
                            tone="care"
                            issues={result.warnings}
                            whole={t('import.exportWhole')}
                        />

                        <section className="sections narrow">
                            <h2 className="h">{t('import.project')}</h2>
                            <Field
                                label={t('import.name')}
                                value={name}
                                onChange={(event) => setName(event.target.value)}
                                error={badName ? t('import.nameRefused') : undefined}
                            />
                            <Field
                                label={t('import.slug')}
                                value={slug}
                                onChange={(event) => setSlug(event.target.value)}
                                error={badSlug ? t('import.slugRefused') : undefined}
                            />
                        </section>

                        {valuesNeeded.length > 0 && (
                            <section className="sections narrow">
                                <h2 className="h">{t('import.values')}</h2>
                                {valuesNeeded.map((placeholder) => (
                                    <PlaceholderField
                                        key={placeholder.name}
                                        placeholder={placeholder}
                                        value={values[placeholder.name] ?? ''}
                                        onValue={(value) =>
                                            setValues((all) => ({ ...all, [placeholder.name]: value }))
                                        }
                                    />
                                ))}
                            </section>
                        )}

                        {connections.length > 0 && (
                            <section className="sections narrow">
                                <h2 className="h">{t('import.connections')}</h2>
                                <p className="help">{t('import.connectionsHelp')}</p>
                                {orgConnections.isError && (
                                    <>
                                        <p>
                                            {templateId
                                                ? t('import.connectionsUnreadTemplate')
                                                : t('import.connectionsUnreadPlain')}
                                        </p>
                                        <ErrorNote error={orgConnections.error} />
                                    </>
                                )}
                                {connections.map((placeholder) => (
                                    <ConnectionField
                                        key={placeholder.name}
                                        placeholder={placeholder}
                                        kindName={connectorName(placeholder.connectorKind)}
                                        connections={orgConnections.data ?? []}
                                        readFailed={orgConnections.isError}
                                        value={chosen[placeholder.name] ?? ''}
                                        onValue={(value) =>
                                            setChosen((all) => ({ ...all, [placeholder.name]: value }))
                                        }
                                    />
                                ))}
                            </section>
                        )}

                        {result.secrets.length > 0 && (
                            <section className="sections">
                                <h2 className="h">{t('import.setLater')}</h2>
                                <p>{t('import.secretsHelp')}</p>
                                <ul className="list-disc pl-6">
                                    {result.secrets.map((secret) => (
                                        <li key={secret.name}>
                                            <Trans
                                                i18nKey="import.secret"
                                                ns="settings"
                                                values={{
                                                    name: <code>{secret.name}</code>,
                                                    description: (
                                                        <>
                                                            {secret.description &&
                                                                t('import.description', {
                                                                    description: secret.description
                                                                })}
                                                        </>
                                                    )
                                                }}
                                            />
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        )}

                        <Risks risks={result.risks} resolve={resolve} fill={fill} />
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={reviewed}
                                onChange={(event) => setReviewedFor(event.target.checked ? reviewKey : null)}
                            />
                            {t('import.readRisks')}
                        </label>
                        <Button type="submit" variant="main" disabled={busy || stopped || !reviewed}>
                            {t('import.createDraft')}
                        </Button>
                    </form>
                )}

                <ImportErrorNote error={error} />
                {listed.length > 0 && (
                    <Issues title={t('import.whatToFix')} issues={listed} whole={t('import.exportWhole')} />
                )}
                {notes && (
                    <section
                        className="sections"
                        aria-label={templateId ? t('import.templateNotes') : t('import.notes')}
                    >
                        <h2 className="h">{templateId ? t('import.templateNotes') : t('import.notes')}</h2>
                        <Markdown text={notes} />
                    </section>
                )}
            </div>
        </>
    )
}

function PlaceholderField({
    placeholder,
    value,
    onValue
}: {
    placeholder: ValuePlaceholder
    value: string
    onValue: (value: string) => void
}) {
    const { t } = useTranslation('settings')
    const hint = [
        placeholder.description,
        placeholder.optional ? t('import.optional') : '',
        placeholder.multiple && !placeholder.options
            ? t('import.oneEmail')
            : placeholder.format === 'email' && !placeholder.multiple
              ? t('import.email')
              : '',
        placeholder.pattern ? t('import.expectedToMatch', { pattern: placeholder.pattern }) : ''
    ]
        .filter((part) => part !== '')
        .join(' ')

    const id = useId()

    // Several of a list: one box each; what is ticked is kept one per line, as typed lists are.
    if (placeholder.options && placeholder.multiple) {
        const chosen = value.split('\n').filter((line) => line !== '')
        const toggle = (option: string, on: boolean) =>
            onValue(
                (on ? [...chosen, option] : chosen.filter((each) => each !== option))
                    .filter((each, at, all) => all.indexOf(each) === at)
                    .join('\n')
            )

        return (
            <fieldset className="space-y-1">
                <legend className="label">
                    <code>{placeholder.name}</code>
                </legend>
                {placeholder.options.map((option) => (
                    <label key={option} className="check">
                        <input
                            type="checkbox"
                            checked={chosen.includes(option)}
                            onChange={(event) => toggle(option, event.target.checked)}
                        />
                        {option}
                    </label>
                ))}
                {hint && <p className="help">{hint}</p>}
            </fieldset>
        )
    }

    return (
        <div className="control">
            <label htmlFor={id} className="label">
                <code>{placeholder.name}</code>
            </label>
            {placeholder.options ? (
                <select
                    id={id}
                    className="input"
                    value={value}
                    onChange={(event) => onValue(event.target.value)}
                >
                    <option value="">{t('import.choose')}</option>
                    {placeholder.options.map((option) => (
                        <option key={option} value={option}>
                            {option}
                        </option>
                    ))}
                </select>
            ) : placeholder.multiple ? (
                <textarea
                    id={id}
                    className="input"
                    value={value}
                    placeholder={placeholder.example}
                    onChange={(event) => onValue(event.target.value)}
                />
            ) : (
                <input
                    id={id}
                    className="input"
                    value={value}
                    placeholder={placeholder.example}
                    onChange={(event) => onValue(event.target.value)}
                />
            )}
            {hint && <p className="help">{hint}</p>}
        </div>
    )
}

/** What the configuration would do, for the person to read before creating it (13 §5.5). */
function Risks({
    risks,
    resolve,
    fill
}: {
    risks: NonNullable<ImportCheck['risks']>
    /** The people a `${NAME}` stands for, with the values typed so far. */
    resolve: (user: string) => string[]
    /** A value as importing will bind it: a whole `${NAME}` filled in, anything else as it is. */
    fill: (text: string) => string
}) {
    const { t } = useTranslation('settings')
    /**
     * What a button reaches, its repository as import will bind it: only the trailing ` in <repo>` a
     * workflow target ends with is filled, never text the workflow's own name happens to hold.
     */
    const targetOf = (executor: NonNullable<ImportCheck['risks']>['executors'][number]) => {
        const target = executor.target ?? ''
        const tail = executor.repo ? ` in ${executor.repo}` : null

        return tail && target.endsWith(tail)
            ? `${target.slice(0, -tail.length)}${t('import.inRepo', { repo: fill(executor.repo as string) })}`
            : target
    }

    const runnersOf = (action: string) => {
        const runners = risks.runners.find((each) => each.action === action)

        return runners
            ? [
                  ...runners.roles.map((role) => t('import.role', { role })),
                  ...runners.users.flatMap(resolve),
                  ...runners.groups.map((group) => t('import.group', { group }))
              ]
            : []
    }

    return (
        <section className="sections">
            <h2 className="h">{t('import.whatWouldRun')}</h2>
            {risks.executors.length === 0 ? (
                <p>{t('import.noButton')}</p>
            ) : (
                <ul className="list-disc pl-6">
                    {risks.executors.map((executor) => (
                        <li key={executor.action}>
                            <Trans
                                i18nKey="import.executor"
                                ns="settings"
                                values={{
                                    label: <strong>{executor.label}</strong>,
                                    dangerous: executor.danger ? t('import.dangerous') : '',
                                    kind: <>{executor.kind}</>,
                                    target: (
                                        <>
                                            {executor.target &&
                                                `${t('import.listJoin')}${targetOf(executor)}`}
                                        </>
                                    ),
                                    environments: (
                                        <>
                                            {executor.environments.length > 0 &&
                                                t('import.inEnvironments', {
                                                    environments: executor.environments.join(
                                                        t('import.listJoin')
                                                    )
                                                })}
                                        </>
                                    )
                                }}
                            />{' '}
                            {t('import.whoMayPress', {
                                runners:
                                    runnersOf(executor.action).join(t('import.listJoin')) ||
                                    t('import.nobody')
                            })}
                        </li>
                    ))}
                </ul>
            )}
            {risks.hosts.length > 0 && (
                <p>{t('import.hosts', { hosts: risks.hosts.join(t('import.listJoin')) })}</p>
            )}
            {risks.unconfirmed.map(({ action, environment }) => (
                <p key={`${action}@${environment}`}>
                    <Trans
                        i18nKey="import.unconfirmed"
                        ns="settings"
                        values={{ action: <strong>{action}</strong>, environment: <>{environment}</> }}
                    />
                </p>
            ))}
            {risks.approvers.map(({ scope, id, ...principals }) => (
                <p key={`${scope}:${id}`}>
                    <Trans
                        i18nKey="import.whoMayApprove"
                        ns="settings"
                        values={{
                            scope: scope === 'action' ? t('import.button') : t('import.environment'),
                            id: <strong>{id}</strong>,
                            principals: (
                                <>
                                    {[
                                        ...principals.roles.map((role) => t('import.role', { role })),
                                        ...principals.users.flatMap(resolve),
                                        ...principals.groups.map((group) => t('import.group', { group }))
                                    ].join(t('import.listJoin')) || t('import.nobody')}
                                </>
                            )
                        }}
                    />
                </p>
            ))}
            {risks.remoteOptions.map(({ action, input, connection, path }) => (
                <p key={`${action}:${input}`}>
                    <Trans
                        i18nKey={
                            connection ? 'import.remoteOptionsOnConnection' : 'import.remoteOptionsAsWritten'
                        }
                        ns="settings"
                        values={{
                            input: <strong>{input}</strong>,
                            action: <strong>{action}</strong>,
                            path: <code>{path}</code>,
                            connection: <code>{connection}</code>
                        }}
                    />
                </p>
            ))}
            {risks.webhooks.map(({ channel, secret }) => (
                <p key={channel}>
                    <Trans
                        i18nKey="import.webhook"
                        ns="settings"
                        values={{ channel: <strong>{channel}</strong>, secret: <code>{fill(secret)}</code> }}
                    />
                </p>
            ))}
            {risks.hidingRules.map(({ rule, hides }) => (
                <p key={rule}>
                    <Trans
                        i18nKey="import.hidingRule"
                        ns="settings"
                        values={{
                            rule: <strong>{rule}</strong>,
                            hides: <>{hides.join(t('import.listJoin'))}</>
                        }}
                    />
                </p>
            ))}
        </section>
    )
}

/** A connection placeholder: one of the organization's connections of the kind it asks for, or later. */
function ConnectionField({
    placeholder,
    kindName,
    connections,
    readFailed,
    value,
    onValue
}: {
    placeholder: ConnectionPlaceholder
    /** The connector's own name when this server knows it. */
    kindName: string
    connections: ConnectionView[]
    /** The organization's connections could not be read, so none is not the same as none exists. */
    readFailed: boolean
    value: string
    onValue: (value: string) => void
}) {
    const { t } = useTranslation('settings')
    const id = useId()
    const fitting = connections.filter(
        (each) => placeholder.connectorKind === undefined || each.kind === placeholder.connectorKind
    )

    return (
        <div className="control">
            <label htmlFor={id} className="label">
                {placeholder.name}
            </label>
            {placeholder.description && <p className="help">{placeholder.description}</p>}
            <select id={id} className="input" value={value} onChange={(event) => onValue(event.target.value)}>
                <option value="">{t('import.leaveForLater')}</option>
                {fitting.map((each) => (
                    // A project being created is in no connection's list, so it could not use a limited one.
                    <option key={each.id} value={each.id} disabled={!each.everyProject}>
                        {each.everyProject
                            ? `${each.name} (${each.kindName})`
                            : t('import.someProjectsOnly', { name: each.name, kind: each.kindName })}
                    </option>
                ))}
            </select>
            {fitting.some((each) => !each.everyProject) && (
                <p className="help">{t('import.someProjectsOnlyHelp')}</p>
            )}
            {fitting.length === 0 && !readFailed && (
                <p className="help">
                    <Trans
                        i18nKey={kindName ? 'import.noConnectionYet' : 'import.noConnectionYetNoKind'}
                        ns="settings"
                        values={{
                            kind: <>{kindName}</>,
                            link: (
                                <a
                                    href="/connections"
                                    target="_blank"
                                    rel="noopener"
                                    className="underline whitespace-nowrap"
                                >
                                    {t('import.connections')}
                                </a>
                            )
                        }}
                    />
                </p>
            )}
        </div>
    )
}
