// SPDX-License-Identifier: Apache-2.0
// What a person or a space is told when something goes wrong between a press and the end of a run, on the
// projects under examples/: every answer names the problem and what to do next.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ExampleServer, json, pressable, shown, startServer } from './examples.fixtures.ts'

let server: ExampleServer

afterEach(async () => {
    vi.restoreAllMocks()
    await server.close()
})

/** acme-web installed, a release announced to it and its ready card posted. */
async function released(options: { runners?: string[]; reports?: string } = {}) {
    server = await startServer({ runActions: true, ...options })
    const project = await server.install('acme-web')
    const announce = async (commit: string) => {
        const answered = await project.announce({ tag: 'v1.4.2', commit })
        const { release } = await json(answered)
        await server.postCards()

        return release as { id: string; revision: number }
    }
    await announce('a'.repeat(40))

    return { announce }
}

/** The ready card's button pressed in Chat: the words of the answer and its link. */
function press() {
    const [button] = pressable(server.messages[0])
    if (!button) throw new Error('the card has no button')

    return server.pressInChat(button)
}

const pressedLink = async () => (await press()).link?.url as string

/** A run asked for from a press, confirmed on the page its link opens. */
const ask = async () => server.confirm(await pressedLink())

/** A run asked for, sent, and told to Chat. */
async function sent() {
    const answer = await ask()
    expect(answer).toMatchObject({ http: 201 })
    await server.work()
    await server.tellRuns()

    return answer.run.id as string
}

/** What the release's card says of the run under its status, and the second space's message. */
function told() {
    const card = shown(server.messages[0])
    // biome-ignore lint/suspicious/noExplicitAny: a posted card, read loosely.
    const posted = server.messages[0]?.body as any
    const sections = posted.cardsV2[0].card.sections as { widgets?: { textParagraph?: { text: string } }[] }[]
    const why = sections
        .flatMap((section) => section.widgets ?? [])
        .flatMap((widget) => widget.textParagraph?.text ?? [])

    return {
        title: card.title,
        why,
        buttons: card.buttons,
        outcome: JSON.stringify(server.messages[1]?.body)
    }
}

/** As the fake GitHub refuses a dispatch. */
const refused = async (status: number, message: string) => {
    server.github.failNext('dispatch', { status, body: { message } })
    await sent()
}

/** A time of the run moved long into the past, as the database's clock cannot be moved. */
const longAgo = (time: 'its time limit' | 'its dispatch') =>
    // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
    (server.store.authDatabase.db as any).$client
        .prepare(
            time === 'its time limit'
                ? "UPDATE run SET timeout_at = '2000-01-01T00:00:00.000Z'"
                : "UPDATE run SET executor_state = json_set(executor_state, '$.dispatchedAt', '2000-01-01T00:00:00.000Z')"
        )
        .run()

/** GitHub fails to answer the dispatch, so that nothing says whether a run started. */
const lost = async () => {
    server.github.failNext('dispatch', { status: 500, body: { message: 'Server Error' } })
    await sent()
    await server.look()
}

describe('a run that goes wrong, as the space is told (PV-28)', () => {
    it.each([
        [
            422,
            'Unexpected inputs provided: ["release_tag"]',
            'ship.yml does not declare every input Grant sends. Not declared: release_tag. Declare every input the action sends under on.workflow_dispatch.inputs.'
        ],
        [
            403,
            'Resource not accessible by integration',
            'The GitHub App may not run workflows in acme/web. Give the App the Actions: Read and write permission, then accept it on the installation.'
        ]
    ])('says why GitHub refused to start it (%i), and what to change', async (status, message, why) => {
        await released()

        await refused(status, message)

        expect(told()).toMatchObject({ title: 'Web release failed: v1.4.2', why: [why] })
        expect(told().buttons).toContain('Ship to production')
        expect(told().outcome).toContain('acme/web v1.4.2: Web release failed')
        // GitHub's own words are not repeated.
        expect(JSON.stringify(server.messages)).not.toContain(message)
    })

    it.each([
        ['failure', 'Web release failed'],
        ['cancelled', 'Web release cancelled']
    ])('tells of a workflow that ended in %s, with its log to look at', async (conclusion, title) => {
        await released()
        await sent()

        server.github.updateRun(server.github.runs[0]?.id as number, { status: 'completed', conclusion })
        await server.look()
        await server.tellRuns()

        expect(told()).toMatchObject({ title: `${title}: v1.4.2`, why: [] })
        expect(told().buttons).toContain('Run log')
        expect(told().outcome).toContain(`acme/web v1.4.2: ${title}`)
    })

    it('says of a run past its time limit that it may still be working, and where to look', async () => {
        await released()
        await sent()
        server.github.updateRun(server.github.runs[0]?.id as number, { status: 'in_progress' })

        longAgo('its time limit')
        await server.look()
        await server.tellRuns()

        expect(told()).toMatchObject({
            title: 'Web release took too long: v1.4.2',
            why: [
                'This run did not finish within its time limit, so Grant ended it. It may still be working. Check it where it was started before running the action again.'
            ]
        })
        expect(told().outcome).toContain('acme/web v1.4.2: Web release took too long')
    })

    it('says, past the time limit, that it does not know whether GitHub started a run', async () => {
        await released()
        await lost()

        longAgo('its time limit')
        await server.look()
        await server.tellRuns()

        expect(told().title).toBe('Web release took too long: v1.4.2')
        expect(told().why[0]).toMatch(
            /^Grant does not know whether this run was started, and its time limit has passed\./
        )
        // What to do is said once, in the search’s words.
        expect(told().why[0]?.match(/before running the action again/g)).toHaveLength(1)
        expect(told().why[0]).toContain('Check the repository’s Actions for the run')
    })

    it('says, of a workflow that reports back, that it does not know whether a run started', async () => {
        await released({ reports: 'deploy' })
        await lost()

        longAgo('its dispatch')
        await server.look()
        await server.tellRuns()

        expect(told().title).toBe('Web release failed: v1.4.2')
        expect(told().why[0]).toContain('Grant does not know whether the provider started a run')
        expect(told().why[0]).toContain('Run the action again only if nothing started.')
    })
})

describe('a press that starts nothing, as the person is told (PV-28)', () => {
    it('answers a second request with the run that holds the lock', async () => {
        await released()
        const [first, second] = [await pressedLink(), await pressedLink()]
        const started = await server.confirm(first)

        // The confirm page words this; what it names is here (link.test.tsx).
        expect(await server.confirm(second)).toMatchObject({
            http: 409,
            code: 'run.lock_conflict',
            holder: { id: started.run.id, number: started.run.number, status: 'queued' }
        })
        await server.work()
        expect(server.github.runs).toHaveLength(1)
    })

    it('refuses another run of a build that has succeeded', async () => {
        await released()
        const link = await pressedLink()
        const id = await sent()
        server.github.updateRun(server.github.runs[0]?.id as number, {
            status: 'completed',
            conclusion: 'success'
        })
        await server.look()

        // The words, and the run they are about.
        expect(await server.confirm(link)).toMatchObject({
            http: 409,
            code: 'run.rerun_not_allowed',
            title: 'Rerun not allowed',
            detail: expect.stringContaining('Check that run or choose an eligible release revision.'),
            blockedBy: { id, status: 'succeeded' }
        })
    })

    it('refuses someone who is not on the action’s run list (PV-13)', async () => {
        await released({ runners: ['release-manager@acme.test'] })

        expect(await ask()).toMatchObject({
            http: 403,
            code: 'run.not_in_run_list',
            title: 'Not on the action’s run list',
            detail: expect.stringContaining('Ask a project admin to allow your role or verified email')
        })
        await server.work()
        expect(server.github.runs).toEqual([])
    })

    it('says that a card is out of date once the release was built again', async () => {
        const { announce } = await released()
        const [button] = pressable(server.messages[0])
        await announce('b'.repeat(40))

        const answer = await server.pressInChat(button as NonNullable<typeof button>)

        expect(answer.text).toContain(
            'This card is out of date: the release has changed since it was posted.'
        )
        // The card was updated in place, so the one pressed is the one that shows the new build.
        expect(answer.text).not.toContain('Another card in this space')
        expect(answer.link).toEqual({
            label: 'Open the release',
            url: expect.stringContaining('/releases/')
        })
    })

    it('asks to press again when Grant could not check the press', async () => {
        await released()
        vi.spyOn(server.store, 'getReleaseSummary').mockRejectedValueOnce(new Error('database is locked'))

        expect((await press()).text).toBe(
            'Grant could not check this just now. Press the button again in a moment.'
        )
        expect((await press()).text).toContain('confirm it in Grant')
    })
})
