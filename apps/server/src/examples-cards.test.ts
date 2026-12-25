// SPDX-License-Identifier: Apache-2.0
// What Chat is told of a run of the projects under examples/: from a press on the ready card, through the run
// jobs, the scan for run cards and its job, to the fake Google Chat. A deploy result of the older release
// route is one of the ways a run ends here.

import { afterEach, describe, expect, it } from 'vitest'
import {
    type Example,
    type ExampleServer,
    json,
    pressable,
    SPACE,
    shown,
    startServer
} from './examples.fixtures.ts'

let server: ExampleServer

afterEach(() => server.close())

/** An installed example with a release announced to it and its ready card posted. */
async function released(name: Example, tag: string, reports?: string) {
    server = await startServer({ runActions: true, ...(reports && { reports }) })
    const project = await server.install(name)
    const answered = await project.announce({ tag })

    expect(answered.status).toBe(201)
    await json(answered)
    await server.postCards()
}

/** The first button of the ready card pressed in Chat: what its link reads. */
async function pressed() {
    const [button] = pressable(server.messages[0])
    if (!button) throw new Error('the card has no button')

    return /<(https:[^|>]+)\|/.exec(await server.pressInChat(button))?.[1] as string
}

/** A run started from that button, sent, and told to Chat. */
async function running() {
    const { run } = await server.confirm(await pressed())
    await server.work()
    await server.tellRuns()
    const stored = await server.store.getRunDetail(run.id as string)
    expect(stored?.status).toBe('running')

    return { id: run.id as string, url: stored?.externalRef?.url as string }
}

async function endAtGitHub() {
    server.github.updateRun(server.github.runs[0]?.id as number, {
        status: 'completed',
        conclusion: 'success'
    })
    await server.look()
    await server.tellRuns()
}

/** The second message: what the `outcomes` channel of the examples is told, in its own template. */
const outcome = () => JSON.stringify(server.messages[1]?.body)

describe('the run cards of the example projects', () => {
    it('shows who started a run on the release’s card, with a link to the workflow run', async () => {
        await released('acme-web', 'v1.4.2')
        const [first, second] = [await pressed(), await pressed()]
        const started = await server.confirm(first)

        // The other press is told who holds the release, and sees it on the card.
        expect(await server.confirm(second)).toMatchObject({
            code: 'run.lock_conflict',
            holder: { id: started.run.id }
        })
        await server.work()
        await server.tellRuns()

        expect(server.messages).toHaveLength(1)
        expect(shown(server.messages[0])).toMatchObject({
            title: 'Ship to production: v1.4.2',
            facts: { 'Started by': 'Owner' }
        })
        expect(shown(server.messages[0]).buttons).toContain('Run log')
    })

    it('edits that card when the run ends, and tells it in a new message, in the action’s words', async () => {
        await released('acme-app', 'v1.3.1')
        await running()

        await endAtGitHub()

        const finished = {
            title: 'Update hand-over done: v1.3.1',
            facts: {
                'Requested by': 'Owner',
                Next: 'The build service carries on from here. Follow the build and the store review there.'
            }
        }
        expect(server.messages.map((message) => [message.space, message.updates > 0])).toEqual([
            [SPACE, true],
            [SPACE, false]
        ])
        expect(shown(server.messages[0])).toMatchObject(finished)
        expect(outcome()).toContain('acme/app v1.3.1 ended as succeeded. Asked for by owner@acme.test.')
    })
})

describe('a deploy result of the older release route, on the run cards', () => {
    const words = { result_title: 'Hotfix shipped', result_note: 'Ask Sam to look.' }

    it('changes no card where it is only noted, and gives the scan nothing to do', async () => {
        await released('acme-web', 'v1.4.2')
        const run = await running()
        const before = JSON.stringify(server.messages)

        expect(
            await server.deployResult('acme-web', {
                release_tag: 'v1.4.2',
                status: 'success',
                run_url: run.url,
                ...words
            })
        ).toEqual({ ok: true })

        expect((await server.store.getRun(run.id))?.status).toBe('running')
        expect(await server.store.listRunEvents(run.id)).toContainEqual(
            expect.objectContaining({ type: 'callback_event', actor: 'system:legacy_shim' })
        )
        expect(await server.store.listDueRunCards({ limit: 10 })).toEqual([])
        await server.tellRuns()
        expect(JSON.stringify(server.messages)).toBe(before)
    })

    it('gives a run it ends its finished card, with the action’s title and none of the report’s words', async () => {
        await released('acme-web', 'v1.4.2', 'deploy')
        const run = await running()

        await server.deployResult('acme-web', {
            release_tag: 'v1.4.2',
            status: 'success',
            run_url: run.url,
            requested_by: 'sam',
            ...words
        })
        expect(await server.store.getRunDetail(run.id)).toMatchObject({
            status: 'succeeded',
            result: { note: 'Hotfix shipped\nAsk Sam to look.' }
        })
        expect(await server.store.listDueRunCards({ limit: 10 })).toMatchObject([{ runId: run.id }])
        await server.tellRuns()

        // Its own card and the new message, as for a run that its provider ended.
        expect(server.messages).toHaveLength(2)
        expect(shown(server.messages[0]).title).toBe('Web release shipped: v1.4.2')
        expect(outcome()).toContain('acme/web v1.4.2 ended as succeeded.')
        // Grant's requester, not the report's, and no line for a note: the action has none of its own.
        expect(shown(server.messages[0]).facts).toMatchObject({ 'Requested by': 'Owner' })
        expect(shown(server.messages[0]).facts).not.toHaveProperty('Next')
        expect(JSON.stringify(server.messages)).not.toMatch(/Hotfix|Ask Sam/)
        expect(await server.store.listDueRunCards({ limit: 10 })).toEqual([])
    })
})
