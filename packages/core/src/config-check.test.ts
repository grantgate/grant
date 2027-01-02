// SPDX-License-Identifier: Apache-2.0
import {
    type ConfigIssue,
    jsonByteLength,
    LIMITS,
    parseConfig,
    SCHEMA_VERSION
} from '@grantgate/config-model'
import { said } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, checkRules, DEFAULT_GUARDRAILS, preparePublish } from './config-check.ts'

const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
const context = {
    connections: new Map([
        [
            GITHUB,
            { kind: 'github', capabilities: ['scm', 'executor'], executorKinds: ['github.workflow_dispatch'] }
        ]
    ]),
    guardrails: DEFAULT_GUARDRAILS
}

/** Releases come from CI, and a GitHub workflow ships them. */
function documentOf(change: (document: Record<string, any>) => void = () => {}) {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [
            { id: 'staging', name: 'Staging' },
            {
                id: 'production',
                name: 'Production',
                protected: true,
                policies: { approvals: { required: 1 } }
            }
        ],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                fields: [{ key: 'image', label: 'Image', type: 'text', default: '{{ release.tag }}' }]
            }
        ],
        actions: [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                executor: {
                    connection: GITHUB,
                    kind: 'github.workflow_dispatch',
                    config: { workflow: 'deploy.yml' }
                },
                mapping: { tag: '{{ release.tag }}', nested: { env: ['{{ environment.id }}'] } }
            }
        ],
        rules: [
            {
                id: 'hotfix',
                name: 'Hotfix',
                when: "release.tag.startsWith('v')",
                // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
                then: { warn: ['deploy'] },
                reason: 'Check {{ release.tag }} first'
            }
        ]
    }

    change(document)
    return document
}

const codes = (issues: Array<{ code: string; path: string }>) =>
    issues.map((issue) => `${issue.code} ${issue.path}`)

describe('checkConfig', () => {
    it('leaves placeholders to be bound when asked to, as checking an export does', () => {
        const document = documentOf((document) => {
            document.variables = [{ key: 'REGION', value: '${REGION}' }]
        })
        const codes = (check: { errors: { code: string }[] }) => check.errors.map((issue) => issue.code)

        expect(codes(checkConfig(document, context))).toContain('CFG-604')
        expect(codes(checkConfig(document, { ...context, requireBound: false }))).not.toContain('CFG-604')
    })

    it('reads a placeholder with spaces around it as one, as importing an export does', () => {
        // A field that trims would bind it: publishing it as text would make an export import refuses.
        const document = documentOf((document) => {
            document.variables = [{ key: 'REGION', value: ' ${REGION} ' }]
        })

        expect(checkConfig(document, context).errors).toMatchObject([
            { code: 'CFG-604', path: 'variables[REGION].value' }
        ])
    })

    it('warns during transfer but blocks publishing an unevaluable legacy freeze', () => {
        const document = documentOf((doc) => {
            doc.environments[0].policies = {
                freeze: [{ id: 'legacy', cron: '1-2-3 * * * *', duration: '1h', reason: 'Maintenance' }]
            }
        })
        const issue = { code: 'CFG-109', path: 'environments[staging].policies.freeze[legacy].cron' }
        const transfer = checkConfig(document, { ...context, transfer: true })
        expect(transfer.errors).toEqual([])
        expect(transfer.warnings).toContainEqual(expect.objectContaining(issue))
        expect(
            preparePublish(document, document, {
                ...context,
                requireApprovalForProtectedScope: true,
                transfer: true
            })
        ).toMatchObject({ ok: false, errors: [issue] })
    })

    it('warns during transfer of a condition that no longer compiles, and blocks publishing it', () => {
        // Accepted while expressions were written out again without their parentheses.
        const document = documentOf((doc) => {
            doc.rules[0].when = '1 == (1 == true)'
        })
        const issue = { code: 'EXP-121', path: 'rules[hotfix].when' }
        const transfer = checkConfig(document, { ...context, transfer: true })

        expect(transfer.errors).toEqual([])
        expect(transfer.warnings).toContainEqual(expect.objectContaining(issue))
        expect(checkConfig(document, context).errors).toMatchObject([issue])

        // One that does not parse is refused in a transfer too.
        const broken = documentOf((doc) => {
            doc.rules[0].when = 'release.('
        })

        expect(checkConfig(broken, { ...context, transfer: true }).errors).toMatchObject([
            { code: 'EXP-101', path: 'rules[hotfix].when' }
        ])

        // So is what was never taken for publishing.
        const never = documentOf((doc) => {
            doc.rules[0].when = 'type(release) == null'
        })

        expect(checkConfig(never, { ...context, transfer: true }).errors).toMatchObject([
            { code: 'EXP-130', path: 'rules[hotfix].when' }
        ])
    })

    it('warns during transfer of a call that could be published once, and blocks publishing it', () => {
        const document = documentOf((doc) => {
            doc.rules[0].when = 'environment.protected.orValue(true)'
        })
        const issue = { code: 'EXP-130', path: 'rules[hotfix].when' }
        const transfer = checkConfig(document, { ...context, transfer: true })

        expect(transfer.errors).toEqual([])
        expect(transfer.warnings).toContainEqual(expect.objectContaining(issue))
        expect(checkConfig(document, context).errors).toMatchObject([issue])
    })

    it('only warns of a condition that is read otherwise than in CEL', () => {
        const checked = checkConfig(
            documentOf((doc) => {
                doc.rules[0].when = 'environment.protected == release.tag < "v2"'
            }),
            context
        )

        expect(checked.errors).toEqual([])
        expect(checked.warnings).toContainEqual(
            expect.objectContaining({ code: 'EXP-124', path: 'rules[hotfix].when' })
        )
    })

    it('warns during transfer only of the literals that are newly checked', () => {
        const transfer = (when: string) =>
            checkConfig(
                documentOf((doc) => {
                    doc.rules[0].when = when
                }),
                { ...context, transfer: true }
            )

        // A zone of getHours() was read only when the condition ran; one of timeOfDay() was always checked.
        expect(transfer('now.getHours("Mars/Olympus") > 8').errors).toEqual([])
        expect(transfer('timeOfDay(now, "Mars/Olympus") == "x"').errors).toMatchObject([{ code: 'EXP-404' }])
    })

    it('passes a document every check accepts, normalized', () => {
        const checked = checkConfig(documentOf(), context)

        expect(checked.errors).toEqual([])
        expect(checked.config?.releaseTypes[0]?.lifecycle).toEqual({
            supersede: true,
            readyOn: 'announce',
            reannounce: 'update'
        })
    })

    it('only warns of release settings that nothing acts on, so that a stored document still publishes', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.sources = [{ id: 'app', connection: GITHUB, kind: 'github', repo: 'acme/web' }]
                document.releaseTypes[0].detection.sources.push({ kind: 'scm_tag', source: 'app' })
                document.releaseTypes[0].matching.paths = ['apps/web/**']
            }),
            context
        )

        expect(checked.errors).toEqual([])
        expect(codes(checked.warnings.filter((issue) => /^CFG-71[45]$/.test(issue.code)))).toEqual([
            'CFG-714 releaseTypes[web].detection.sources[1].kind',
            'CFG-715 releaseTypes[web].matching.paths'
        ])
    })

    it('warns at a result title or note that reads a name the card does not hold, and not an error', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.actions[0].result = {
                    titles: { succeeded: 'Shipped {{ release.tga }}' },
                    note: 'Uses {{ inputs.ticket }}'
                }
            }),
            context
        )

        expect(checked.errors).toEqual([])
        const warnings = checked.warnings.filter(({ code }) => code === 'CFG-717')
        expect(codes(warnings)).toEqual([
            'CFG-717 actions[deploy].result.titles.succeeded',
            'CFG-717 actions[deploy].result.note'
        ])
        expect(warnings.map(({ severity, pointer }) => [severity, pointer])).toEqual([
            ['warning', ['actions', 0, 'result', 'titles', 'succeeded']],
            ['warning', ['actions', 0, 'result', 'note']]
        ])
    })

    it('takes result texts that read what the card of an ended run holds', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.actions[0].result = {
                    titles: { succeeded: '{{ release.tag }} landed in {{ environment.name }}' },
                    note: '{{ run.externalUrl | default("none") }}'
                }
            }),
            context
        )

        expect(checked.errors).toEqual([])
        expect(checked.warnings.filter(({ code }) => code === 'CFG-717')).toEqual([])
    })

    it('stops at the shape when the document cannot be read', () => {
        const checked = checkConfig({ schemaVersion: SCHEMA_VERSION, project: { slug: 'web' } }, context)

        expect(checked.config).toBeUndefined()
        expect(checked.errors.length).toBeGreaterThan(0)
    })

    it('reports each CEL condition and template at its path, in the context it runs in', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.rules[0].when = 'release.tag ==='
                // Rules never see who is looking (07 D-07.3).
                document.rules[0].reason = 'Ask {{ actor.email }}'
                document.actions[0].mapping.nested.env = ['{{ secrets.TOKEN }}']
                document.actions[0].availability.visibleWhen = 'inputs.x == 1'
                document.releaseTypes[0].fields[0].default = '{{ environment.id }}'
            }),
            context
        )

        expect(codes(checked.errors)).toEqual(
            expect.arrayContaining([
                expect.stringMatching(/^EXP-\d+ rules\[hotfix\]\.when$/),
                'TPL-110 rules[hotfix].reason',
                'TPL-120 actions[deploy].mapping.nested.env[0]',
                expect.stringMatching(/^EXP-\d+ actions\[deploy\]\.availability\.visibleWhen$/),
                'TPL-110 releaseTypes[web].fields[image].default'
            ])
        )
        expect(checked.errors).toHaveLength(5)
    })

    it('parses executor config templates, and lets only an HTTP request read secrets', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.actions[0].executor.config = {
                    workflow: 'deploy.yml',
                    ref: '{{ release.tag ',
                    token: '{{ secrets.TOKEN }}'
                }
            }),
            context
        )

        expect(codes(checked.errors)).toEqual([
            expect.stringMatching(/^TPL-\d+ actions\[deploy\]\.executor\.config\.ref$/),
            'TPL-120 actions[deploy].executor.config.token'
        ])

        const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
        const http = checkConfig(
            documentOf((document) => {
                document.actions[0].executor = {
                    connection: HTTP,
                    kind: 'http.request',
                    config: { headers: { authorization: 'Bearer {{ secrets.TOKEN }}' } }
                }
                document.secrets = [{ name: 'TOKEN' }]
            }),
            {
                ...context,
                connections: new Map([
                    [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
                ])
            }
        )
        expect(http.errors.filter((issue) => issue.code.startsWith('TPL'))).toEqual([])
    })

    it('warns of a secret kept nowhere for the action’s connection, where a project is in question', () => {
        const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
        const document = documentOf((document) => {
            const authorization = 'Bearer {{ secrets.TOKEN }}'
            document.actions[0].executor = {
                connection: HTTP,
                kind: 'http.request',
                config: { headers: { authorization, 'x-key': `{{ secrets.KEPT }} ${authorization}` } }
            }
        })
        const connections = new Map([
            [HTTP, { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }]
        ])
        const warned = (keptSecrets?: ReadonlyMap<string, ReadonlySet<string>>) => {
            const checked = checkConfig(document, { ...context, connections, keptSecrets })
            expect(checked.errors.filter((issue) => issue.code === 'CFG-208')).toEqual([])
            return checked.warnings.filter((issue) => issue.code === 'CFG-208')
        }

        // Once for each setting that reads it, and never of the name that is kept.
        expect(warned(new Map([[HTTP, new Set(['KEPT'])]]))[0]?.words).toEqual({
            message: [
                { id: 'config.header_at', params: { at: 1, length: 13 } },
                { id: 'CFG-208', params: { name: 'TOKEN' } }
            ]
        })
        expect(warned(new Map([[HTTP, new Set(['KEPT'])]]))).toMatchObject([
            { severity: 'warning', message: expect.stringContaining('`TOKEN`') },
            { severity: 'warning', message: expect.stringContaining('`TOKEN`') }
        ])
        expect(warned(new Map([[HTTP, new Set(['KEPT', 'TOKEN'])]]))).toEqual([])
        // A connection that is not told of is not judged, nor is anything without a project.
        expect(warned(new Map())).toEqual([])
        expect(warned()).toEqual([])
    })

    it('warns of a webhook channel whose address is kept nowhere for its connection', () => {
        const CHAT = '0193f2c4-0000-7000-8000-0000000000cc'
        const posting = { kind: 'google_chat', mode: 'webhook', connection: CHAT }
        const document = documentOf((document) => {
            document.channels = [
                { id: 'releases', ...posting, target: 'ROOM_HOOK' },
                { id: 'alerts', ...posting, target: 'KEPT_HOOK' },
                // Neither is a name: a space of the app, and a placeholder an import is yet to fill in.
                { id: 'app', kind: 'google_chat', connection: CHAT, target: 'ROOM_HOOK' },
                { id: 'unfilled', ...posting, target: '${HOOK}' }
            ]
        })
        const connections = new Map([
            [CHAT, { kind: 'google_chat', capabilities: ['notifier'], executorKinds: [] }]
        ])
        const checkedWith = (keptSecrets?: ReadonlyMap<string, ReadonlySet<string>>) =>
            checkConfig(document, { ...context, connections, keptSecrets, requireBound: false })
        const warned = (keptSecrets?: ReadonlyMap<string, ReadonlySet<string>>) =>
            checkedWith(keptSecrets).warnings.filter((issue) => issue.code === 'CFG-720')

        const kept = new Map([[CHAT, new Set(['KEPT_HOOK'])]])

        expect(warned(kept)).toMatchObject([
            {
                severity: 'warning',
                path: 'channels[releases].target',
                message: expect.stringContaining('has a secret `ROOM_HOOK`'),
                words: { id: 'CFG-720', params: { name: 'ROOM_HOOK' } }
            }
        ])
        expect(checkedWith(kept).errors.filter((issue) => issue.code === 'CFG-720')).toEqual([])
        expect(warned(new Map([[CHAT, new Set(['KEPT_HOOK', 'ROOM_HOOK'])]]))).toEqual([])
        // A connection that is not told of is not judged, nor is anything without a project.
        expect(warned(new Map())).toEqual([])
        expect(warned()).toEqual([])
    })

    it('checks card templates against the actions and environments of the document', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.cards = [{ event: 'release.ready', blocks: [] }]
            }),
            context
        )

        expect(codes(checked.errors)).toEqual(['CARD-101 cards[release.ready@*:*].blocks'])
        // As the card check names it, so that a page can say it.
        expect(checked.errors[0]?.words).toEqual({ id: 'CARD-101.empty' })
    })

    it('warns, and does not refuse, a card button that names none of its action’s environments', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.actions[0].availability.environments = ['staging', 'production']
                document.cards = [
                    {
                        event: 'release.ready',
                        blocks: [{ type: 'actions', items: [{ op: 'run', actionId: 'deploy' }] }]
                    }
                ]
            }),
            context
        )

        expect(checked.errors).toEqual([])
        expect(checked.warnings).toContainEqual(
            expect.objectContaining({
                code: 'CARD-110',
                severity: 'warning',
                path: 'cards[release.ready@*:*].blocks[0].items[0]',
                message: expect.stringContaining('one of `staging`, `production`')
            })
        )
    })

    it('refuses connections the organization does not have, and placeholders left unbound', () => {
        const checked = checkConfig(
            documentOf((document) => {
                document.sources = [
                    {
                        id: 'repo',
                        connection: '0193f2c4-0000-7000-8000-0000000000ff',
                        kind: 'github',
                        repo: 'acme/web'
                    }
                ]
                document.channels = [{ id: 'releases', kind: 'webhook', target: '${RELEASES_URL}' }]
            }),
            context
        )

        expect(codes(checked.errors)).toEqual(
            expect.arrayContaining(['CFG-200 sources[repo].connection', 'CFG-604 channels[releases].target'])
        )
    })
})

describe('preparePublish', () => {
    const approval = { ...context, requireApprovalForProtectedScope: true }

    it('refuses a document that only exceeds the byte limit after defaults are added', () => {
        const document = documentOf((doc) => {
            doc.variables = Array.from({ length: 64 }, (_, index) => ({
                key: `VAR_${index}`,
                value: 'é'.repeat(2048)
            }))
        })
        const bytes = jsonByteLength
        const excess = bytes(document) - (LIMITS.documentBytes - 16)
        document.variables[0].value = 'é'.repeat(2048 - Math.ceil(excess / 2))
        expect(bytes(document)).toBeLessThanOrEqual(LIMITS.documentBytes)
        const normalized = parseConfig(document).config
        expect(normalized).toBeDefined()
        expect(bytes(normalized)).toBeGreaterThan(LIMITS.documentBytes)
        expect(preparePublish(document, undefined, approval)).toMatchObject({
            ok: false,
            errors: [{ code: 'CFG-407', message: expect.stringContaining('with defaults') }]
        })
        expect(checkConfig(document, context).errors).toContainEqual(
            expect.objectContaining({
                code: 'CFG-407',
                words: { id: 'CFG-407.normalized', params: { kb: LIMITS.documentBytes / 1024 } }
            })
        )
        document.variables.pop()
        expect(preparePublish(document, undefined, approval)).toMatchObject({ ok: true })
    })

    it('publishes a change outside protected environments without approval', () => {
        const relabeled = documentOf((document) => {
            document.actions[0].label = 'Deploy to staging'
        })

        expect(preparePublish(relabeled, documentOf(), approval)).toMatchObject({
            ok: true,
            requiresApproval: false,
            summary: { changed: 1, touchesProtected: false }
        })
    })

    it('counts a first publish that brings in a protected environment as touching it (12 §17.1)', () => {
        expect(preparePublish(documentOf(), undefined, approval)).toMatchObject({
            ok: true,
            requiresApproval: true,
            summary: { touchesProtected: true }
        })

        const unprotected = documentOf((document) => {
            document.environments[1] = { id: 'production', name: 'Production' }
        })
        expect(preparePublish(unprotected, undefined, approval)).toMatchObject({
            ok: true,
            requiresApproval: false
        })
    })

    it('asks for approval when the change reaches a protected environment, if the organization wants that', () => {
        const toProduction = documentOf((document) => {
            document.actions[0].availability.environments = ['staging', 'production']
        })

        expect(preparePublish(toProduction, documentOf(), approval)).toMatchObject({
            ok: true,
            requiresApproval: true,
            summary: { touchesProtected: true }
        })
        expect(
            preparePublish(toProduction, documentOf(), {
                ...approval,
                requireApprovalForProtectedScope: false
            })
        ).toMatchObject({ ok: true, requiresApproval: false })
        // Nothing changed: nothing to approve, even with production in it.
        expect(preparePublish(toProduction, toProduction, approval)).toMatchObject({
            ok: true,
            requiresApproval: false,
            summary: { added: 0, removed: 0, changed: 0 }
        })
    })

    it('asks for approval when the published document cannot be read to see what the change removes', () => {
        const unprotected = documentOf((document) => {
            document.environments = [{ id: 'staging', name: 'Staging' }]
        })

        expect(preparePublish(unprotected, documentOf(), approval)).toMatchObject({ requiresApproval: true })
        expect(preparePublish(unprotected, { schemaVersion: 99 }, approval)).toMatchObject({
            ok: true,
            requiresApproval: true,
            summary: { touchesProtected: true }
        })
    })

    it('stops on errors and says which', () => {
        const prepared = preparePublish(
            documentOf((document) => {
                document.rules[0].when = 'release.tag ==='
            }),
            undefined,
            approval
        )

        expect(prepared).toMatchObject({
            ok: false,
            errors: [expect.objectContaining({ path: 'rules[hotfix].when' })]
        })
    })
})

describe('checkRules', () => {
    const rules = (...list: { id: string; when: string; reason?: string }[]) =>
        documentOf((document) => {
            document.rules = list.map(({ reason = 'Because', ...rule }) => ({
                ...rule,
                name: rule.id,
                // biome-ignore lint/suspicious/noThenProperty: a rule's outcome is named `then` (03 §9)
                then: { warn: ['deploy'] },
                reason
            }))
        })
    const checked = (document: unknown) => {
        const { config } = parseConfig(document)
        if (!config) throw new Error('the test document does not parse')
        return checkRules(config)
    }

    it('says of each condition and reason what publishing would say, and where in the text', () => {
        const document = rules(
            { id: 'fine', when: "release.tag.startsWith('v')" },
            { id: 'broken', when: 'release.tag ==' },
            { id: 'unknown', when: 'release.nothing == 1', reason: '{{ nothing.here }}' },
            // biome-ignore lint/suspicious/noTemplateCurlyInString: placeholders still to be bound
            { id: 'unbound', when: '${CONDITION}', reason: '${REASON}' }
        )

        const found = checked(document)
        const published = checkConfig(document, context)
        const said = ({ code, pointer, message, severity }: (typeof found)[number]) =>
            [severity, code, pointer.join('.'), message].join(' ')

        expect(found.map(said).sort()).toEqual(
            [...published.errors, ...published.warnings]
                .filter(({ pointer }) => pointer[0] === 'rules')
                .map(said)
                .sort()
        )
        expect(new Set(found.map(({ pointer }) => pointer.join('.')))).toEqual(
            new Set(['rules.1.when', 'rules.2.when', 'rules.2.reason', 'rules.3.when', 'rules.3.reason'])
        )
        expect(found.filter(({ code }) => code === 'CFG-604').map(({ path }) => path)).toEqual([
            'rules[unbound].when',
            'rules[unbound].reason'
        ])
        expect(found.find(({ pointer }) => pointer[1] === 1)).toMatchObject({
            path: 'rules[broken].when',
            range: { start: expect.any(Number), end: expect.any(Number) }
        })
    })

    it('warns about a name in a reason that nothing has, says which was probably meant and where', () => {
        const reason =
            "{{ release.tagg }} {{ release.fields.imag }} {{ project.vars.region }} {{ release.nope | default('x') }} {{ release.tagg }}"
        const document = rules({ id: 'typo', when: 'true', reason })

        const found = checked(document)
        const published = checkConfig(document, context)

        expect(found.map(({ severity, code, path }) => `${severity} ${code} ${path}`)).toEqual([
            'warning TPL-110 rules[typo].reason',
            'warning CFG-210 rules[typo].reason',
            'warning TPL-110 rules[typo].reason',
            'warning TPL-110 rules[typo].reason',
            'warning TPL-110 rules[typo].reason'
        ])
        expect(found[0]?.message).toBe(
            'There is no `release.tagg`, so nothing is written there. Correct the name. Did you mean `release.tag`?'
        )
        expect(found[1]?.message).toContain('Did you mean `release.fields.image`?')
        expect(found[3]?.message).toContain('`release.nope`, so only its `default` is ever written there.')
        // Each where it is written, a name written twice at both.
        expect(found.map(({ range }) => range && reason.slice(range.start, range.end))).toEqual([
            '{{ release.tagg }}',
            '{{ release.fields.imag }}',
            '{{ project.vars.region }}',
            "{{ release.nope | default('x') }}",
            '{{ release.tagg }}'
        ])
        // Advice only: nothing that was published stops publishing.
        expect(published.errors).toEqual([])
        expect(published.warnings.filter(({ path }) => path === 'rules[typo].reason')).toHaveLength(5)
    })

    it.each([
        ['release.field.url', '`release.field`', '`release.fields`'],
        ['release.comit.sha', '`release.comit`', '`release.commit`'],
        ['release.versoin.tags', '`release.versoin`', '`release.version`'],
        ['project.var.region', '`project.var`', '`project.vars`']
    ])('says which part of %s is not there', (name, wrong, meant) => {
        const found = checked(rules({ id: 'typo', when: 'true', reason: `{{ ${name} }}` }))

        expect(found.map(({ message }) => message)).toEqual([
            `There is no ${wrong}, so nothing is written there. Correct the name. Did you mean ${meant}?`
        ])
    })

    it('says nothing of a name in a reason that is there, or that Grant is yet to record', () => {
        const reason =
            '{{ release.tag }} {{ release.fields.image }} {{ release.commit.message }} {{ release.changes }} {{ environment.name }} {{ environment }} {{ release.version.major }}'

        expect(checked(rules({ id: 'fine', when: 'true', reason }))).toEqual([])
    })

    it('takes a `default` for what a rule with no environment never has, and warns of it without one', () => {
        const written = (reason: string) => {
            const document = rules({ id: 'anywhere', when: 'true', reason })
            for (const action of document.actions) action.availability.environments = []

            return checked(document).map(({ message }) => message)
        }
        const without =
            'No action of this rule has an environment, so nothing is written there. Remove it, or give it a `default` filter.'

        expect(written("{{ environment.name | default('all places') }}")).toEqual([])
        expect(written("{{ environment | default('all places') }}")).toEqual([])
        expect(written('{{ environment.name }}')).toEqual([without])
        expect(written('{{ environment }}')).toEqual([without])
        // A wrong name is one whether or not there is a `default`.
        expect(written("{{ environment.nmae | default('all places') }}")).toEqual([
            expect.stringContaining('`environment.nmae`, so only its `default` is ever written there.')
        ])
    })

    it('says nothing of what else is wrong with the document', () => {
        const document = rules({ id: 'fine', when: 'true' })
        document.actions[0].availability.visibleWhen = 'release.tag =='

        expect(checkConfig(document, context).errors).not.toEqual([])
        expect(checked(document)).toEqual([])
    })

    it('has a regex cap of its own, and says of every rule with one left out that it was', () => {
        // Some 4 million units each, so that there is room for 14.
        const dear = (n: number) => `release.tag.matches("(?i)${'a'.repeat(490)}-${n}")`
        const document = rules(
            ...Array.from({ length: 16 }, (_, n) => ({ id: `dear-${n}`, when: dear(n) })),
            { id: 'plain', when: "release.tag == 'v1'" },
            // Written as one that was left out: read once in a check, and left out here as well.
            { id: 'again', when: dear(15) }
        )

        const found = checked(document)
        const published = checkConfig(document, context).errors.filter(({ code }) => code === 'CFG-409')

        expect(found.map(({ code, path }) => `${code} ${path}`)).toEqual([
            'CFG-409 rules[dear-14].when',
            'CFG-409 rules[dear-15].when',
            'CFG-409 rules[again].when'
        ])
        expect([found[0]]).toEqual(published)
        // The same again: nothing is kept from one check to the next.
        expect(checked(document)).toEqual(found)
    })
})

describe('a project’s own value that a protected action would newly send (CFG-719)', () => {
    const HTTP = '0193f2c4-0000-7000-8000-0000000000aa'
    const OTHER = '0193f2c4-0000-7000-8000-0000000000bb'
    const http = { kind: 'http', capabilities: ['executor'], executorKinds: ['http.request'] }
    const connections = new Map([
        [HTTP, http],
        [OTHER, http]
    ])
    const value = {
        connection: 'Deploy API',
        setBy: said('setter.name', { params: { name: 'Ann' }, message: 'Ann' }),
        setAt: new Date('2026-12-30T09:05:59Z'),
        fingerprint: '1a2b3c4d'
    }
    const approval = {
        ...context,
        connections,
        ownSecrets: new Map([[HTTP, new Map([['TOKEN', value]])]]),
        requireApprovalForProtectedScope: true
    }
    /** The action calls an address with a secret in a header, in the environments given. */
    const reading = (
        environments = ['production'],
        change: (document: Record<string, any>) => void = () => {}
    ) =>
        documentOf((document) => {
            document.actions[0].executor = {
                connection: HTTP,
                kind: 'http.request',
                config: { headers: { authorization: 'Bearer {{ secrets.TOKEN }}' } }
            }
            document.actions[0].mapping = {}
            document.actions[0].availability.environments = environments
            change(document)
        })
    const unprotected = (document: Record<string, any>) => {
        delete document.environments[1].protected
    }
    const told = (document: unknown, published?: unknown) =>
        preparePublish(document, published, approval).warnings.filter((issue) => issue.code === 'CFG-719')

    it('is told of at a first publish, with the name, the connection, who set it, when and which', () => {
        const prepared = preparePublish(reading(), undefined, approval)

        expect(prepared).toMatchObject({ ok: true })
        expect(prepared.warnings[0]).toMatchObject({
            code: 'CFG-719',
            severity: 'warning',
            // A header's name is left out of every issue.
            path: 'actions[deploy].executor.config.headers'
        })
        expect(prepared.warnings[0]?.message).toContain(
            'would send the project’s own value of `TOKEN` for the connection `Deploy API`. Ann set it on 2026-12-30 09:05 UTC (fingerprint `1a2b3c4d`)'
        )
        expect(prepared.warnings[0]?.words).toEqual({
            message: [
                // The header's name is left out, and its place said first.
                { id: 'config.header_at', params: { at: 1, length: 13 } },
                { id: 'CFG-719.value', params: { name: 'TOKEN', connection: 'Deploy API', once: 'no' } },
                { id: 'setter.name', params: { name: 'Ann' } },
                {
                    id: 'CFG-719.set_at',
                    params: { setAt: '2026-12-30T09:05:59.000Z', fingerprint: '1a2b3c4d' }
                }
            ]
        })
        expect(untold(prepared.warnings[0] as ConfigIssue)).toEqual([])
    })

    it('is told of where the published configuration did not protect that place', () => {
        // The action did not reach production; production was not protected; nothing of it can be read.
        expect(told(reading(), reading(['staging']))).toHaveLength(1)
        expect(told(reading(), reading(['production'], unprotected))).toHaveLength(1)
        expect(told(reading(), { schemaVersion: 'from another Grant' })).toHaveLength(1)
        // It read the name through another connection.
        const elsewhere = reading(['production'], (document) => {
            document.actions[0].executor.connection = OTHER
        })
        expect(told(reading(), elsewhere)).toHaveLength(1)
        // A change that unprotects the environment as it brings the action there counts as protected still.
        expect(told(reading(['production'], unprotected), reading(['staging']))).toHaveLength(1)
    })

    it('is not told of again once the place is published as protected', () => {
        const relabeled = reading(['production'], (document) => {
            document.actions[0].label = 'Ship it'
        })

        expect(told(reading(), reading())).toEqual([])
        expect(told(relabeled, reading(['staging', 'production']))).toEqual([])
    })

    // Production counts as protected still, as before the change; nothing would be sent there after it.
    // Without the limit it is told of: the control is beside it.
    it.each<[string, object]>([
        ['its connection is for protected environments and the action is left with none', {}],
        ['the same and the project may not use the connection', { projectIds: [] }]
    ])('says nothing would be sent where %s', (_, limits) => {
        // Published through another connection, so that the place is new.
        const published = reading(['production'], (document) => {
            document.actions[0].executor.connection = OTHER
        })
        const of = (connection: object) =>
            preparePublish(reading(['production'], unprotected), published, {
                ...approval,
                connections: new Map([
                    [HTTP, connection as typeof http],
                    [OTHER, http]
                ]),
                project: { id: GITHUB }
            }).warnings.filter((issue) => issue.code === 'CFG-719')

        expect(of(http)).toHaveLength(1)
        expect(of({ ...http, ...limits, protectedOnly: true })).toEqual([])
    })

    // A value written while nothing protected read it, the connection then shut to the project, and the
    // published action moved to production.
    it('is told of before the project may use the connection, as nothing would tell of it later', () => {
        const shut = {
            ...approval,
            connections: new Map([[HTTP, { ...http, projectIds: [] }]]),
            project: { id: GITHUB }
        }
        const moved = preparePublish(reading(), reading(['staging']), shut)

        expect(moved.ok).toBe(true)
        expect(moved.warnings.map((issue) => issue.code)).toEqual(
            expect.arrayContaining(['CFG-215', 'CFG-719'])
        )
        expect(moved.warnings.find((issue) => issue.code === 'CFG-719')?.message).toContain(
            'for the connection `Deploy API` once the project may use the connection. Ann set it on'
        )
        expect(moved.warnings.find((issue) => issue.code === 'CFG-719')?.words).toMatchObject({
            message: expect.arrayContaining([
                { id: 'CFG-719.value', params: { name: 'TOKEN', connection: 'Deploy API', once: 'yes' } }
            ])
        })
        // Let in again: the published place is protected by then, so nothing tells of it.
        expect(told(reading(), reading())).toEqual([])
    })

    it('says nothing where no protected action would send a value of the project’s', () => {
        expect(told(reading(['staging']))).toEqual([])
        expect(told(reading(['production'], unprotected))).toEqual([])
        const another = reading(['production'], (document) => {
            document.actions[0].executor.config.headers.authorization = '{{ secrets.ELSE }}'
        })
        expect(told(another)).toEqual([])
        const through = reading(['production'], (document) => {
            document.actions[0].executor.connection = OTHER
        })
        expect(told(through)).toEqual([])
        const none = preparePublish(reading(), undefined, { ...approval, ownSecrets: undefined })
        expect(none.warnings.filter((issue) => issue.code === 'CFG-719')).toEqual([])
    })

    it('says it at each setting that reads the name, once, also of a document with errors', () => {
        const twice = reading(['production'], (document) => {
            const both = '{{ secrets.TOKEN }} {{ secrets.TOKEN }}'
            document.actions[0].executor.config.auth = { type: 'bearer', secret: both }
        })
        const own = new Map([[HTTP, new Map([['TOKEN', { ...value, setBy: undefined }]])]])
        const found = preparePublish(twice, undefined, { ...approval, ownSecrets: own }).warnings

        expect(found.filter((issue) => issue.code === 'CFG-719').map((issue) => issue.path)).toEqual([
            'actions[deploy].executor.config.headers',
            'actions[deploy].executor.config.auth.secret'
        ])
        expect(found[0]?.message).toContain('An account that can no longer be named set it')
        expect(found[0]?.words).toMatchObject({ message: [{}, {}, { id: 'setter.gone' }, {}] })

        const broken = reading(['production'], (document) => {
            document.actions[0].label = '{{'
            document.rules[0].when = 'nothing +'
        })
        const prepared = preparePublish(broken, undefined, approval)
        expect(prepared.ok).toBe(false)
        expect(prepared.warnings[0]?.code).toBe('CFG-719')
    })
})

describe('a project’s own address that a webhook channel would newly post to (CFG-719)', () => {
    const CHAT = '0193f2c4-0000-7000-8000-0000000000cc'
    const chat = { kind: 'google_chat', capabilities: ['notifier'], executorKinds: [] }
    const value = {
        connection: 'Chat',
        setBy: said('setter.name', { params: { name: 'Ann' }, message: 'Ann' }),
        setAt: new Date('2026-12-30T09:05:59Z'),
        fingerprint: '1a2b3c4d'
    }
    const approval = {
        ...context,
        connections: new Map([...context.connections, [CHAT, chat]]),
        ownSecrets: new Map([[CHAT, new Map([['ROOM_HOOK', value]])]]),
        requireApprovalForProtectedScope: true
    }
    const posting = (target = 'ROOM_HOOK', protectedProduction = true, mode = 'webhook') =>
        documentOf((document) => {
            document.channels = [{ id: 'releases', kind: 'google_chat', mode, connection: CHAT, target }]
            if (!protectedProduction) delete document.environments[1].protected
        })
    const without = documentOf((document) => {
        document.channels = []
    })
    const told = (document: unknown, published?: unknown, over: object = {}) =>
        preparePublish(document, published, { ...approval, ...over }).warnings.filter(
            (issue) => issue.code === 'CFG-719'
        )

    it('is told of while an environment is protected, with who set it, when and which', () => {
        const [issue] = told(posting())

        expect(issue).toMatchObject({ severity: 'warning', path: 'channels[releases].target' })
        expect(issue?.message).toBe(
            'While an environment is protected, this channel would post to the address this project keeps of its own under `ROOM_HOOK` for the connection `Chat`. Ann set it on 2026-12-30 09:05 UTC (fingerprint `1a2b3c4d`), and the published configuration does not protect that name for this connection. Check that it is the value meant, or have a project admin set it again.'
        )
        expect(issue?.words).toMatchObject({
            message: [
                { id: 'CFG-719.channel', params: { name: 'ROOM_HOOK', connection: 'Chat', once: 'no' } },
                { id: 'setter.name' },
                { id: 'CFG-719.set_at' }
            ]
        })
        expect(untold(issue as ConfigIssue)).toEqual([])
    })

    it('is told of where the published configuration did not protect what a channel posts to', () => {
        // Nothing was protected, or no channel posted there.
        expect(told(posting(), posting('ROOM_HOOK', false))).toHaveLength(1)
        expect(told(posting(), without)).toHaveLength(1)
        // Protected still, by what is published, as this change takes the protection away.
        expect(told(posting('ROOM_HOOK', false), without)).toHaveLength(1)
        expect(told(posting(), posting())).toEqual([])
    })

    it('says nothing while nothing is protected, of an app channel, or of a name no value is kept of', () => {
        expect(told(posting('ROOM_HOOK', false))).toEqual([])
        expect(told(posting('ROOM_HOOK', true, 'app'))).toEqual([])
        expect(told(posting('OTHER_HOOK'))).toEqual([])
    })

    it('is told of before the project may use the connection', () => {
        const shut = {
            connections: new Map([
                ...context.connections,
                [CHAT, { ...chat, projectIds: [] } as typeof chat]
            ]),
            project: { id: GITHUB }
        }

        expect(told(posting(), undefined, shut)[0]?.message).toContain(
            'for the connection `Chat` once the project may use the connection. Ann set it on'
        )
    })
})

describe('the limits on a connection, at publish (CFG-215, CFG-216)', () => {
    const PROJECT = '0193f2c4-0000-7000-8000-0000000000cc'
    const limited = (limits: object) => ({
        ...context,
        connections: new Map([[GITHUB, { ...context.connections.get(GITHUB)!, ...limits }]]),
        project: { id: PROJECT },
        requireApprovalForProtectedScope: true
    })
    const none = limited({ projectIds: [] })
    const told = (issues: Array<{ code: string; severity: string }>) =>
        issues
            .filter(({ code }) => code === 'CFG-215' || code === 'CFG-216')
            .map(({ code, severity }) => `${code} ${severity}`)

    it('stops a publish that newly names a connection the project may not use', () => {
        const published = documentOf((document) => {
            document.actions = []
            document.rules = []
        })

        for (const before of [undefined, published]) {
            const prepared = preparePublish(documentOf(), before, none)

            expect(prepared.ok).toBe(false)
            expect(told(prepared.ok ? [] : prepared.errors)).toEqual(['CFG-215 error'])
        }
    })

    it('lets another change go out where the published configuration already does', () => {
        const relabeled = documentOf((document) => {
            document.actions[0].label = 'Ship it'
        })
        const prepared = preparePublish(relabeled, documentOf(), none)

        expect(prepared.ok).toBe(true)
        expect(told(prepared.warnings)).toEqual(['CFG-215 warning'])
    })

    // What cannot be read cannot say that anything was used before.
    it('takes every use for new where the published configuration cannot be read', () => {
        const prepared = preparePublish(documentOf(), { schemaVersion: 'from another Grant' }, none)

        expect(prepared.ok).toBe(false)
        expect(told(prepared.ok ? [] : prepared.errors)).toEqual(['CFG-215 error'])
    })

    it('stops a publish that unprotects the environment a protected-only action goes to', () => {
        const only = limited({ protectedOnly: true })
        const toProduction = (change: (document: Record<string, any>) => void = () => {}) =>
            documentOf((document) => {
                document.actions[0].availability.environments = ['production']
                change(document)
            })
        const unprotected = toProduction((document) => {
            delete document.environments[1].protected
        })
        const prepared = preparePublish(unprotected, toProduction(), only)

        expect(prepared.ok).toBe(false)
        expect(told(prepared.ok ? [] : prepared.errors)).toEqual(['CFG-216 error'])
        const kept = preparePublish(toProduction(), toProduction(), only)
        expect(kept.ok).toBe(true)
        expect(told(kept.warnings)).toEqual([])
    })

    it('says nothing of limits where no project is in question', () => {
        const { project: _project, ...alone } = none
        const prepared = preparePublish(documentOf(), undefined, alone)

        expect(prepared.ok).toBe(true)
        expect(told(prepared.warnings)).toEqual([])
    })

    it.each([
        ['CFG-215', { projectIds: [] }],
        ['CFG-216', { protectedOnly: true }]
    ])('only warns of %s when a file is moved', (code, limits) => {
        const checked = checkConfig(documentOf(), { ...limited(limits), transfer: true })

        expect(told(checked.errors)).toEqual([])
        expect(told(checked.warnings)).toEqual([`${code} warning`])
    })
})

describe('a channel’s target', () => {
    const CHAT = '0193f2c4-0000-7000-8000-00000000c4a7'
    const connections = new Map([
        ...context.connections,
        [CHAT, { kind: 'google_chat', capabilities: ['notifier'], executorKinds: [] }]
    ])
    const posting = (target: string) =>
        documentOf((doc) => {
            doc.channels = [{ id: 'team', kind: 'google_chat', connection: CHAT, target, mode: 'webhook' }]
            doc.routing = [{ id: 'all', when: 'true', channels: ['team'] }]
        })
    const at = 'channels[team].target'

    it('warns at publish of a shape that cannot work, and refuses it in a transfer', () => {
        const document = posting('spaces/AAAA')
        const published = checkConfig(document, { ...context, connections })
        const transfer = checkConfig(document, { ...context, connections, transfer: true })

        expect(published.errors).toEqual([])
        expect(published.warnings).toContainEqual(expect.objectContaining({ code: 'CFG-721', path: at }))
        expect(transfer.errors).toMatchObject([{ code: 'CFG-611', path: at }])
    })

    it.each([false, true])('refuses a URL, transfer %s', (transfer) => {
        const document = posting('https://chat.googleapis.com/v1/spaces/A/messages?key=k-31')
        const checked = checkConfig(document, { ...context, connections, transfer })

        expect(checked.errors).toMatchObject([{ code: 'CFG-611', path: at }])
        // The document comes back with the answer, as it was given; the issues say nothing of it.
        expect(JSON.stringify([checked.errors, checked.warnings])).not.toContain('k-31')
    })
})
