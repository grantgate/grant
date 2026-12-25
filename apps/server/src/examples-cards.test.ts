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
    it('shows who started a run on the release’s card, with a link to the workflow run (PV-15, PV-16)', async () => {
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
        expect(shown(server.messages[0]).buttons).toEqual(['Run log', 'Open in Grant'])
    })

    it('says a run of the Thai example in Thai, in Grant’s words and the action’s own (PV-23)', async () => {
        await released('acme-shop', 'web-v1.4.2')
        await running()

        expect(shown(server.messages[0])).toMatchObject({
            title: 'Deploy ขึ้น Production: web-v1.4.2',
            facts: { เริ่มโดย: 'Owner' }
        })
        await endAtGitHub()

        expect(shown(server.messages[0])).toMatchObject({
            title: 'Deploy เว็บสำเร็จ: web-v1.4.2',
            facts: { ขอโดย: 'Owner' }
        })
        expect(outcome()).toContain('acme/shop web-v1.4.2: Deploy เว็บสำเร็จ')
        expect(outcome()).toContain('สั่งโดย owner@acme.test')
    })

    it('tells what happens next after a hand-over of the Thai example, in Thai (PV-23, PV-24)', async () => {
        await released('acme-shop', 'mobile-v2.0.1')
        await running()

        await endAtGitHub()

        expect(shown(server.messages[0])).toMatchObject({
            title: 'ส่งต่องาน OTA แล้ว: mobile-v2.0.1',
            facts: { ขั้นต่อไป: 'Build service ทำงานต่อจากตรงนี้ ติดตามผลบิลด์และการรีวิวของ store ได้ที่นั่น' }
        })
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
        expect(outcome()).toContain('acme/app v1.3.1: Update hand-over done')
        expect(outcome()).toContain('Asked for by owner@acme.test.')
    })
})

describe('a deploy result of the older release route, on the run cards', () => {
    const words = { result_title: 'Hotfix shipped', result_note: 'Ask Sam to look.' }
    const actions = 'The build service carries on from here. Follow the build and the store review there.'

    /** A report about the run, by the URL of its workflow run. */
    const report = (
        project: Example,
        tag: string,
        run: { url: string },
        given: Record<string, string> = words,
        status = 'success'
    ) =>
        server.deployResult(project, {
            release_tag: tag,
            status,
            run_url: run.url,
            requested_by: 'sam',
            ...given
        })

    /** A run of the app's release, whose action its provider ends. */
    async function appRunning() {
        await released('acme-app', 'v1.3.1')

        return running()
    }

    const appReport = (run: { url: string }, given?: Record<string, string>, status?: string) =>
        report('acme-app', 'v1.3.1', run, given, status)
    /** The release's card of the run, without what says who asked for it. */
    const finished = () => shown(server.messages[0])

    it('changes no card while the run is going, and gives the finished one the report’s words (PV-25)', async () => {
        const run = await appRunning()
        const before = JSON.stringify(server.messages)

        expect(await appReport(run)).toEqual({ ok: true })
        expect((await server.store.getRun(run.id))?.status).toBe('running')
        expect(await server.store.listDueRunCards({ limit: 10 })).toEqual([])
        await server.tellRuns()
        expect(JSON.stringify(server.messages)).toBe(before)
        await endAtGitHub()

        // Its status and requester stay Grant's own.
        expect(finished()).toMatchObject({
            title: 'Hotfix shipped: v1.3.1',
            facts: { 'Requested by': 'Owner', Next: 'Ask Sam to look.' }
        })
        expect(server.messages).toHaveLength(2)
    })

    it('ends a run that its workflow reports, with the report’s words on its card (PV-21, PV-22)', async () => {
        await released('acme-web', 'v1.4.2', 'deploy')
        const run = await running()

        await report('acme-web', 'v1.4.2', run)
        expect((await server.store.getRun(run.id))?.status).toBe('succeeded')
        await server.tellRuns()

        // The card is changed where it stands, and the outcome is a message of its own.
        expect(server.messages.map((message) => [message.space, message.updates > 0])).toEqual([
            [SPACE, true],
            [SPACE, false]
        ])
        expect(finished()).toMatchObject({
            title: 'Hotfix shipped: v1.4.2',
            facts: { 'Requested by': 'Owner', Next: 'Ask Sam to look.' }
        })
        expect(outcome()).toContain('acme/web v1.4.2: Hotfix shipped')
        expect(outcome()).toContain('Asked for by owner@acme.test.')
        expect(outcome()).toContain(run.url)
    })

    // A report’s title need not say how the run ended, so each message says it itself.
    it('says that a run failed where the report’s title does not', async () => {
        await released('acme-web', 'v1.4.2', 'deploy')
        const run = await running()

        await report('acme-web', 'v1.4.2', run, { result_title: 'Checkout hotfix' }, 'failure')
        expect((await server.store.getRun(run.id))?.status).toBe('failed')
        await server.tellRuns()

        expect(finished().title).toBe('Checkout hotfix: v1.4.2')
        expect(outcome()).toContain('<b>Failed</b>')
        expect(outcome()).toContain('acme/web v1.4.2: Checkout hotfix')
    })

    // Too long in bytes for the event of the run’s history, which the card reads the words from.
    it('keeps the words of a report with a very long note on the finished card', async () => {
        await released('acme-web', 'v1.4.2', 'deploy')
        const run = await running()

        await report('acme-web', 'v1.4.2', run, { ...words, result_note: '🚀'.repeat(4000) })
        await server.tellRuns()

        expect(finished().title).toBe('Hotfix shipped: v1.4.2')
        expect(finished().facts.Next).toMatch(/^(🚀){100}/u)
    })

    it('changes the card of a run that has ended once, and sends no new message', async () => {
        const run = await appRunning()
        await endAtGitHub()
        const [updates, told] = [server.messages[0]?.updates as number, outcome()]

        await appReport(run)
        await server.tellRuns()

        expect(finished()).toMatchObject({ title: 'Hotfix shipped: v1.3.1' })
        expect(server.messages.map((message) => message.updates)).toEqual([updates + 1, 0])
        expect(outcome()).toBe(told)
        await appReport(run)
        await server.tellRuns()
        expect(server.messages.map((message) => message.updates)).toEqual([updates + 1, 0])
    })

    it('says the last of two reports, and the action’s note where the last has none', async () => {
        const run = await appRunning()

        await appReport(run)
        await appReport(run, { result_title: 'Second wave shipped' })
        await endAtGitHub()

        expect(finished()).toMatchObject({
            title: 'Second wave shipped: v1.3.1',
            facts: { Next: actions }
        })
    })

    it('keeps to the action’s words where the run ended otherwise than the report says', async () => {
        const run = await appRunning()
        const own = { title: 'Update hand-over done: v1.3.1', facts: { Next: actions } }

        await appReport(run, words, 'failure')
        await endAtGitHub()
        expect(finished()).toMatchObject(own)
        await appReport(run, { result_title: 'Rolled back' }, 'cancelled')
        await server.tellRuns()

        expect(finished()).toMatchObject(own)
        expect(JSON.stringify(server.messages)).not.toMatch(/Hotfix|Ask Sam|Rolled back/)
    })

    it('shows the markup of a report as the text it is', async () => {
        const run = await appRunning()
        const markup = '<users/all> <https://evil.test|here> {{ project.name }}'

        await appReport(run, { result_title: markup, result_note: markup })
        await endAtGitHub()

        // A card's header is plain text in Chat. Its other texts take HTML, so they are escaped.
        expect(finished()).toMatchObject({
            title: `${markup}: v1.3.1`,
            facts: { Next: '&lt;users/all&gt; &lt;https://evil.test|here&gt; {{ project.name }}' }
        })
        for (const { body } of server.messages) {
            // Mentions and links of a message are read from these two alone.
            expect(body).not.toHaveProperty('text')
            expect((body as { fallbackText: string }).fallbackText).not.toContain('users/all')
        }
    })
})

describe('a tag built again after it was run', () => {
    it.each(['never_after_success', 'after_failure'])(
        'can be run again for a new commit, and not for the same one, under %s (PV-26)',
        async (rerun) => {
            server = await startServer({ runActions: true })
            const project = await server.install('acme-web', { rerun })
            const announce = async (commit: string) => {
                const answered = await json(await project.announce({ tag: 'v1.4.2', commit }))
                await server.postCards()

                return answered
            }
            await announce('a'.repeat(40))
            await running()
            await endAtGitHub()

            // Announced again as it was, it is the same build, which has had its success.
            expect(await announce('a'.repeat(40))).toMatchObject({
                outcome: 'unchanged',
                release: { revision: 1 }
            })
            expect(await server.confirm(await pressed())).toMatchObject({ code: 'run.rerun_not_allowed' })

            expect(await announce('b'.repeat(40))).toMatchObject({
                outcome: 'reannounced',
                release: { revision: 2 }
            })
            // The release’s one card is about the new build, with its button.
            expect(server.messages).toHaveLength(2)
            expect(shown(server.messages[0])).toMatchObject({
                title: 'A web build is ready',
                buttons: expect.arrayContaining(['Ship to production'])
            })
            expect(await server.confirm(await pressed())).toMatchObject({
                http: 201,
                run: { status: 'queued' }
            })
            await server.work()
            expect(server.github.runs).toHaveLength(2)
        }
    )
})
