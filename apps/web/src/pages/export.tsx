// SPDX-License-Identifier: Apache-2.0
// Exporting a project (04 §17.1, 14 §2.4): its published configuration as a file another Grant, or this
// one, imports. Connections always become placeholders; the person chooses which other values to leave out,
// and a template leaves out every channel target and email. Secrets go by name only.

import { valuePlaceholderProblem } from '@grantgate/config-model'
import { Button, WarnIcon } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { ApiError, type ConfigIssue, type ExportRequest } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { useProjectPermissions } from '../project-access.ts'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote, Issues } from '../ui.tsx'
import { ProjectNotes } from './releases.tsx'

export function ExportProject() {
    const { project } = useParams({ from: '/projects/$project/export' })

    return (
        <OrgGate title={`Export ${project}`} wide>
            {(_me, organization) => (
                <ForConfigurers key={project} project={project} organization={organization} />
            )}
        </OrgGate>
    )
}

/**
 * The exporter, for who may configure the project, by their roles in the organization and in it: what it
 * gives is the configuration.
 */
function ForConfigurers({ project, organization }: { project: string; organization: PinnedOrganization }) {
    const access = useProjectPermissions(project, organization)
    const may = access.permissions?.includes('project.configure')
    // Once shown it stays, with what was chosen in it: the server refuses who no longer may.
    const [shown, setShown] = useState(false)

    if (may && !shown) setShown(true)

    return (
        <>
            {/* In one place whatever follows, so that the focus on it stays. */}
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            <AccessNote access={access} unknown="So this page cannot say whether you may export it." />
            {may === false &&
                (shown ? (
                    <p role="alert">Your roles no longer allow exporting this project.</p>
                ) : (
                    <p>
                        Your roles in this organization and in this project cannot see its configuration, so
                        they cannot export it. A project admin, or an owner or admin of the organization, can
                        give you the builder role.
                    </p>
                ))}
            {!shown && access.state === 'loading' && <p>Loading…</p>}
            {shown && <Exporter project={project} organization={organization} />}
        </>
    )
}

/** The variable keys and source ids a published document has, read loosely: only to offer them. */
function choicesOf(document: Record<string, unknown> | undefined) {
    const list = (value: unknown) =>
        Array.isArray(value)
            ? value.filter(
                  (item): item is Record<string, unknown> => item !== null && typeof item === 'object'
              )
            : []
    const strings = (items: Record<string, unknown>[], key: string) =>
        items.flatMap((item) => (typeof item[key] === 'string' ? [item[key] as string] : []))

    return {
        // With why a value could not be left out: whoever imports could not give it back as it was.
        variables: list(document?.variables).flatMap((item) =>
            typeof item.key === 'string'
                ? [
                      {
                          key: item.key,
                          problem: typeof item.value === 'string' ? valuePlaceholderProblem(item.value) : null
                      }
                  ]
                : []
        ),
        repos: strings(list(document?.sources), 'id')
    }
}

function Exporter({ project, organization }: { project: string; organization: PinnedOrganization }) {
    const { id: org, client, stopped } = organization
    const askAgainWhenRefused = useAskAgainWhenRefused()
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    const [template, setTemplate] = useState(false)
    const [channelTargets, setChannelTargets] = useState(false)
    const [users, setUsers] = useState(false)
    const [variables, setVariables] = useState<string[]>([])
    const [repos, setRepos] = useState<string[]>([])
    const [metadata, setMetadata] = useState({ id: project, name: '', version: '1.0.0', description: '' })
    const [summary, setSummary] = useState('')
    const [readme, setReadme] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [file, setFile] = useState<{ text: string; name: string; revision: number | null } | null>(null)
    // The file as a Blob: a `data:` URL of a large export passes what browsers take (about 2 MB in Chromium)
    // and the download fails without a word. Its URL is let go once the file changes or the page closes.
    const [download, setDownload] = useState<string | null>(null)

    useEffect(() => {
        if (!file) {
            setDownload(null)
            return
        }

        const url = URL.createObjectURL(new Blob([file.text], { type: 'application/json' }))

        setDownload(url)
        return () => URL.revokeObjectURL(url)
    }, [file])
    const queryClient = useQueryClient()
    // Goes up with every change and every export: an answer to an earlier one is not shown.
    const asked = useRef(0)
    const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
    const offered = choicesOf(config.data?.document)
    // The revision the choices are made from. The configuration is read again in the background (on focus,
    // say): a newer revision may add values never offered to leave out, or lose ones ticked, so it is said,
    // and chosen again from, rather than exported as if the choices were made for it.
    const [basis, setBasis] = useState<number | null>(null)
    const current = config.data?.number ?? null

    // From what this page read, not a copy another page left in the cache, which may be older already.
    if (basis === null && current !== null && config.isFetchedAfterMount && !config.isFetching) {
        setBasis(current)
    }

    const moved = basis !== null && current !== null && current !== basis
    const usable = (key: string) =>
        offered.variables.some((variable) => variable.key === key && variable.problem === null)
    // Ticked, and no longer there; or there still, with a value no placeholder could take back now.
    const gone = moved
        ? [
              ...variables
                  .filter((key) => !offered.variables.some((variable) => variable.key === key))
                  .map((key) => `variable ${key}`),
              ...repos.filter((id) => !offered.repos.includes(id)).map((id) => `source ${id}`)
          ]
        : []
    const unfit = moved
        ? offered.variables.flatMap(({ key, problem }) =>
              problem !== null && variables.includes(key) ? [`variable ${key} (its value ${problem})`] : []
          )
        : []
    const chooseAgain = () => {
        changing(setVariables)(variables.filter(usable))
        setRepos(repos.filter((id) => offered.repos.includes(id)))
        setBasis(current)
    }

    /** Any change makes the file shown no longer the one asked for. */
    const changing =
        <T,>(set: (value: T) => void) =>
        (value: T) => {
            set(value)
            asked.current += 1
            setError(null)
            setFile(null)
            setCopied(null)
        }
    const toggle = (list: string[], item: string, on: boolean) =>
        on ? [...list, item] : list.filter((each) => each !== item)

    const run = async (event: FormEvent) => {
        event.preventDefault()
        asked.current += 1
        const ask = asked.current
        setBusy(true)
        setError(null)
        setFile(null)
        setCopied(null)

        const request: ExportRequest = template
            ? {
                  kind: 'grant.template',
                  choices: { variables, repos },
                  metadata: {
                      id: metadata.id.trim(),
                      name: metadata.name.trim(),
                      version: metadata.version.trim(),
                      description: metadata.description.trim()
                  },
                  ...((summary.trim() || readme.trim()) && {
                      docs: {
                          ...(summary.trim() && { summary: summary.trim() }),
                          ...(readme.trim() && { readme })
                      }
                  })
              }
            : {
                  kind: 'grant.project',
                  choices: { channelTargets, users, variables, repos }
              }

        // Exported only from the revision the choices were made from: the server refuses another.
        if (basis !== null) {
            request.revision = basis
        }

        try {
            const { envelope, revision } = await client.exportProject(project, request)

            // The choices changed while it was made: this file is not the one they now ask for.
            if (ask === asked.current) {
                setFile({
                    text: `${JSON.stringify(envelope, null, 4)}\n`,
                    name: `${template ? metadata.id.trim() : project}.grant.json`,
                    revision
                })
            }
        } catch (caught) {
            // The role may be what changed, which the page then says.
            askAgainWhenRefused(caught)

            if (ask === asked.current) {
                setError(caught)

                // Published since, or what to leave out named what is no longer published: offer what is.
                if (
                    caught instanceof ApiError &&
                    (caught.code === 'validation.failed' || caught.code === 'export.revision_changed')
                ) {
                    void queryClient.invalidateQueries({ queryKey: ['config', org, project] })
                }
            }
        } finally {
            setBusy(false)
        }
    }

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(file?.text ?? '')
            setCopied('yes')
        } catch {
            setCopied('failed')
        }
    }

    const refused =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as ConfigIssue[])
            : []

    return (
        <>
            {config.isPending && <p>Loading the configuration…</p>}
            <ErrorNote error={config.error} />
            {config.data === null && (
                <p>
                    This project has no published configuration yet. Publish it, then export what is
                    published.
                </p>
            )}
            <div className="split split--half">
                {config.data && (
                    <form onSubmit={run} className="sections">
                        <p className="help">
                            Exports revision {basis ?? config.data.number} as published. Every connection
                            becomes a placeholder to choose when importing; secrets go by name only, never
                            their values.
                        </p>
                        {moved && (
                            <div role="alert" className="caution">
                                <p>
                                    <WarnIcon />
                                    Revision {current} was published since you chose from revision {basis}: it
                                    may hold values you were not offered to leave out
                                    {gone.length > 0 &&
                                        `, and no longer has the ${gone.join(', ')} you ticked`}
                                    {unfit.length > 0 && `; you can no longer leave out ${unfit.join(', ')}`}.
                                    Look at the choices again before exporting.
                                </p>
                                <Button onClick={chooseAgain}>Choose from revision {current}</Button>
                            </div>
                        )}
                        <fieldset className="space-y-1">
                            <legend className="label">Export as</legend>
                            <label className="check">
                                <input
                                    type="radio"
                                    name="kind"
                                    checked={!template}
                                    onChange={() => changing(setTemplate)(false)}
                                />
                                A project, to import into this or another Grant
                            </label>
                            <label className="check">
                                <input
                                    type="radio"
                                    name="kind"
                                    checked={template}
                                    onChange={() => changing(setTemplate)(true)}
                                />
                                <span>
                                    A template, for other teams to start from: no channel or email of yours
                                    stays in it
                                </span>
                            </label>
                        </fieldset>
                        <fieldset className="space-y-1">
                            <legend className="label">Leave out, to be filled in when importing</legend>
                            <label className="check">
                                <input
                                    type="checkbox"
                                    checked={template || channelTargets}
                                    disabled={template}
                                    onChange={(event) => changing(setChannelTargets)(event.target.checked)}
                                />
                                <span>Where each channel posts (a webhook’s names a secret and stays)</span>
                            </label>
                            <label className="check">
                                <input
                                    type="checkbox"
                                    checked={template || users}
                                    disabled={template}
                                    onChange={(event) => changing(setUsers)(event.target.checked)}
                                />
                                <span>
                                    The emails of people who may run or approve a button, or approve runs in
                                    an environment
                                </span>
                            </label>
                            {offered.variables.map(({ key, problem }) => (
                                <label key={`variable-${key}`} className="check">
                                    <input
                                        type="checkbox"
                                        checked={!problem && variables.includes(key)}
                                        disabled={problem !== null}
                                        onChange={(event) =>
                                            changing(setVariables)(
                                                toggle(variables, key, event.target.checked)
                                            )
                                        }
                                    />
                                    <span>
                                        The value of variable <code>{key}</code>
                                        {problem && (
                                            <span className="help">
                                                {' '}
                                                (stays: it {problem}, and a placeholder takes one line of 1 to
                                                1000 characters)
                                            </span>
                                        )}
                                    </span>
                                </label>
                            ))}
                            {offered.repos.map((id) => (
                                <label key={`repo-${id}`} className="check">
                                    <input
                                        type="checkbox"
                                        checked={repos.includes(id)}
                                        onChange={(event) =>
                                            changing(setRepos)(toggle(repos, id, event.target.checked))
                                        }
                                    />
                                    <span>
                                        The repository of source <code>{id}</code>
                                    </span>
                                </label>
                            ))}
                        </fieldset>
                        {template && (
                            <fieldset className="space-y-3 self-stretch">
                                <legend className="label">About the template</legend>
                                {(
                                    [
                                        [
                                            'id',
                                            'Id',
                                            'Lowercase letters, digits and dashes, such as web-app.'
                                        ],
                                        ['name', 'Name', ''],
                                        ['version', 'Version', 'Such as 1.0.0.'],
                                        ['description', 'Description', 'One or two sentences.']
                                    ] as const
                                ).map(([key, title, hint]) => (
                                    <label key={key} className="control">
                                        <span className="label">{title}</span>
                                        <input
                                            className="input"
                                            value={metadata[key]}
                                            onChange={(event) =>
                                                changing(setMetadata)({
                                                    ...metadata,
                                                    [key]: event.target.value
                                                })
                                            }
                                        />
                                        {hint && <span className="help">{hint}</span>}
                                    </label>
                                ))}
                                <label className="control">
                                    <span className="label">Summary (optional)</span>
                                    <input
                                        className="input"
                                        value={summary}
                                        onChange={(event) => changing(setSummary)(event.target.value)}
                                    />
                                </label>
                                <label className="control">
                                    <span className="label">Readme (optional, Markdown)</span>
                                    <textarea
                                        className="input"
                                        rows={6}
                                        value={readme}
                                        onChange={(event) => changing(setReadme)(event.target.value)}
                                    />
                                </label>
                            </fieldset>
                        )}
                        {/* One button in ink: once there is a file, taking it is what is next. */}
                        <Button
                            type="submit"
                            variant={file ? 'default' : 'main'}
                            disabled={busy || stopped || moved}
                        >
                            {busy ? 'Exporting…' : 'Export'}
                        </Button>
                        {refused.length > 0 ? (
                            <>
                                <ErrorNote error={error} />
                                <Issues title="What to fix" issues={refused} whole="(the export)" />
                            </>
                        ) : (
                            <ErrorNote error={error} />
                        )}
                    </form>
                )}
                {file && (
                    <section className="sections" aria-label="The export">
                        <h2 className="h">{file.name}</h2>
                        {file.revision !== null && (
                            <p className="help">Made from revision {file.revision} of the configuration.</p>
                        )}
                        <textarea
                            className="input input--code"
                            rows={16}
                            readOnly
                            value={file.text}
                            aria-label="Exported file"
                        />
                        <div className="actions">
                            <a className="btn btn--main" href={download ?? undefined} download={file.name}>
                                Download
                            </a>
                            <Button onClick={() => void copy()}>Copy</Button>
                        </div>
                        {copied === 'yes' && <p role="status">Copied.</p>}
                        {copied === 'failed' && (
                            <p role="alert">
                                The browser did not let the page copy: select the text above and copy it.
                            </p>
                        )}
                    </section>
                )}
            </div>
        </>
    )
}
