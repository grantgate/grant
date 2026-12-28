// SPDX-License-Identifier: Apache-2.0
import { type InboundHandler, type InboundRequest, toHex } from '@grantgate/connector-sdk'
import { createTestContext, type FakeGitHub, fakeGitHub } from '@grantgate/connector-sdk/testing'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { github } from './index.ts'
import { snippet } from './snippet.ts'

let fake: FakeGitHub
let inbound: InboundHandler

beforeAll(async () => {
    fake = await fakeGitHub()
    inbound = github.create(
        createTestContext({
            connection: { config: { clientId: fake.clientId } },
            secrets: { WEBHOOK_SECRET: 'whsec' }
        })
    ).inbound as InboundHandler
})

async function toInbound(request: Request): Promise<InboundRequest> {
    const bytes = new Uint8Array(await request.arrayBuffer())

    return {
        method: request.method,
        url: new URL(request.url),
        headers: request.headers,
        body: async () => bytes,
        receivedAt: new Date()
    }
}

const sending = (text: string) => async () => new TextEncoder().encode(text)

const run = {
    id: 9001,
    repo: 'acme/app',
    workflow: 'deploy.yml',
    ref: 'main',
    inputs: {},
    event: 'workflow_dispatch' as const,
    status: 'completed' as const,
    conclusion: 'success',
    displayTitle: 'Deploy',
    createdAt: new Date(),
    htmlUrl: 'https://github.test/acme/app/actions/runs/9001'
}

describe('inbound', () => {
    it('turns a signed workflow_run into run.status', async () => {
        const request = await toInbound(
            await fake.webhook('workflow_run', fake.workflowRunPayload(run, 'completed'), 'whsec', 'd-1')
        )
        const verified = await inbound.verify(request)

        expect(verified).toEqual({ ok: true, deliveryId: 'd-1' })
        expect(await inbound.parse(request, verified as never)).toEqual([
            {
                type: 'run.status',
                deliveryId: 'd-1',
                externalRef: { id: '9001', url: run.htmlUrl, data: { repo: 'acme/app' } },
                report: expect.objectContaining({ status: 'succeeded', providerStatus: 'completed/success' })
            }
        ])
    })

    it('answers ping and ignores events it does not handle yet', async () => {
        const ping = await toInbound(await fake.webhook('ping', { zen: 'hi' }, 'whsec', 'd-2'))
        const push = await toInbound(await fake.webhook('push', { ref: 'refs/heads/main' }, 'whsec', 'd-3'))

        expect(await inbound.parse(ping, { ok: true, deliveryId: 'd-2' })).toEqual([
            { type: 'ping', deliveryId: 'd-2' }
        ])
        expect(await inbound.parse(push, { ok: true, deliveryId: 'd-3' })).toEqual([])
    })

    it('refuses a missing or wrong signature, and a body changed after signing', async () => {
        const signed = await fake.webhook('ping', { zen: 'hi' }, 'whsec')
        const unsigned = new Request(signed.url, { method: 'POST', body: '{}' })
        const wrongKey = await fake.webhook('ping', { zen: 'hi' }, 'other')
        const tampered = new Request(signed.url, {
            method: 'POST',
            headers: signed.headers,
            body: JSON.stringify({ zen: 'bye' })
        })
        const notHex = new Request(signed.url, {
            method: 'POST',
            headers: { 'x-hub-signature-256': 'sha256=zz' },
            body: '{}'
        })

        expect(await inbound.verify(await toInbound(unsigned))).toEqual({
            ok: false,
            reason: 'missing_signature'
        })
        expect(await inbound.verify(await toInbound(wrongKey))).toEqual({
            ok: false,
            reason: 'bad_signature'
        })
        expect(await inbound.verify(await toInbound(tampered))).toEqual({
            ok: false,
            reason: 'bad_signature'
        })
        expect(await inbound.verify(await toInbound(notHex))).toEqual({ ok: false, reason: 'bad_signature' })
    })

    it('reads no byte of a delivery that carries no signature to check them with', async () => {
        const url = 'https://grant.example.com/hooks/x'
        const unsigned: Array<Record<string, string>> = [
            {},
            { 'x-hub-signature-256': 'sha256=zz' },
            { 'x-hub-signature-256': 'sha1=ab' }
        ]

        for (const headers of unsigned) {
            const body = vi.fn(async () => new Uint8Array())
            const request = { ...(await toInbound(new Request(url, { method: 'POST', headers }))), body }

            expect((await inbound.verify(request)).ok).toBe(false)
            expect(body).not.toHaveBeenCalled()
        }
    })

    it('checks the signature over the bytes, whatever they are, before anything reads them', async () => {
        const text = '{not json'
        const signature = toHex(
            await createTestContext().crypto.hmacSha256('whsec', new TextEncoder().encode(text))
        )
        const request = await toInbound(
            new Request('https://grant.example.com/hooks/x', {
                method: 'POST',
                headers: { 'x-hub-signature-256': `sha256=${signature}`, 'x-github-delivery': 'd-7' },
                body: text
            })
        )

        expect(await inbound.verify(request)).toEqual({ ok: true, deliveryId: 'd-7' })
    })

    it('turns a signed body that is not JSON into a clear error', async () => {
        const base = await toInbound(await fake.webhook('workflow_run', {}, 'whsec', 'd-9'))
        const broken = { ...base, body: sending('{"action":') }

        await expect(inbound.parse(broken, { ok: true, deliveryId: 'd-9' })).rejects.toMatchObject({
            code: 'invalid_request',
            message: 'The GitHub workflow_run delivery is not valid JSON.'
        })
        expect(
            await inbound.parse({ ...base, body: sending('null') }, { ok: true, deliveryId: 'd-9' })
        ).toEqual([])
    })

    it('refuses every delivery while the connection has no webhook secret', async () => {
        const handler = github.create(createTestContext({ connection: { config: { clientId: 'x' } } }))
            .inbound as InboundHandler
        const request = await toInbound(await fake.webhook('ping', {}, 'any'))

        // Not the sender's fault: the reason points at the missing secret.
        expect(await handler.verify(request)).toEqual({ ok: false, reason: 'missing_secret' })
    })
})

describe('snippet', () => {
    const base = {
        action: { id: 'deploy', label: 'Publish "OTA" update' },
        project: { slug: 'acme-app' },
        config: { repo: 'acme/app', workflow: 'deploy-prod.yml', ref: 'main' },
        mappingKeys: ['release_tag', 'requested-by']
    }

    it('declares every input, marks the run and reports back in callback mode', () => {
        const { content, title, language } = snippet({ ...base, resultMode: 'callback' })

        expect({ title, language }).toEqual({ title: '.github/workflows/deploy-prod.yml', language: 'yaml' })
        expect(content).toContain(
            '# Generated by Grant for action "Publish \\"OTA\\" update" (project acme-app)'
        )
        expect(content).toContain(
            '      release_tag: { description: "Release tag", required: true, type: string }\n' +
                '      requested-by: { description: "Requested by", required: true, type: string }\n' +
                '      grant_context: { description: "Grant run context (do not edit)", required: true, type: string }'
        )
        expect(content).toContain(
            'run-name: "${{ github.workflow }} · grant:${{ fromJSON(inputs.grant_context).runId }}"'
        )
        expect(content).toContain('      GRANT_INPUT_REQUESTED_BY: ${{ inputs.requested-by }}\n    steps:')
        // The context holds the run token, and a step's env is printed in its log: the step reads the event.
        expect(content).not.toContain('GRANT_CONTEXT')
        expect(content).not.toContain('GRANT_INPUT_GRANT_CONTEXT')
        expect(content).toContain('      - name: Report the result to Grant\n        if: always()\n')
        expect(content).toContain('        shell: bash # the step needs jq and curl too\n')
        // A Grant that is restarting is tried again, and none that hangs holds the job.
        expect(content).toContain('curl -sS --retry 5 --retry-connrefused --max-time 30 ')
        expect(content).toContain(`context=$(jq -er '.inputs.grant_context' "$GITHUB_EVENT_PATH")`)
        expect(content).toContain('echo "::add-mask::$token"')
        // The token goes to curl on stdin: an argument could be read by others on the runner.
        expect(content).toContain('-H @- ')
        expect(content).toContain('<<<"Authorization: Bearer $token")')
        expect(content).not.toMatch(/-H ["']Authorization/)
        expect(content).not.toContain('npx')
        expect(content).toMatch(/actions\/checkout@[0-9a-f]{40} # v/)
    })

    it.each<[string, unknown]>([
        ['a template', '{{ release.fields.workflow }}.yml'],
        ['a workflow’s number', '161335'],
        ['a path', '../deploy.yml'],
        ['no YAML file', 'deploy.sh'],
        ['not set', undefined]
    ])('names an example file, and says so, where the workflow is %s', (_what, workflow) => {
        const asked = { ...base, config: { ...base.config, workflow }, resultMode: 'callback' as const }

        const { title, notes } = snippet(asked)

        expect(title).toBe('.github/workflows/deploy.yml')
        expect(notes[0]).toContain('only an example')
        expect(notes[0]).toContain('the action’s workflow setting names')
    })

    it('takes a .yaml file name too, with nothing to say of it', () => {
        const config = { ...base.config, workflow: 'ship_it.v2.yaml' }

        const { title, notes } = snippet({ ...base, config, resultMode: 'callback' })

        expect(title).toBe('.github/workflows/ship_it.v2.yaml')
        expect(notes.join(' ')).not.toContain('only an example')
    })

    it('sets no variable that the shell or the runner reads, whatever an input is called', () => {
        const mappingKeys = ['path', 'home', 'shell', 'bash_env', 'ref']
        const { content } = snippet({ ...base, mappingKeys, resultMode: 'callback' })
        const job = content.split('    env:\n')[1]?.split('    steps:')[0] ?? ''

        expect(
            job
                .trim()
                .split('\n')
                .map((line) => line.trim())
        ).toEqual(mappingKeys.map((key) => `GRANT_INPUT_${key.toUpperCase()}: \${{ inputs.${key} }}`))
    })

    it('offers the checkout of the release itself, turned off, under the input that carries its tag', () => {
        const checkout = (tagKey?: string) => {
            const { content } = snippet({ ...base, tagKey, resultMode: 'provider_status' })

            return content
                .split('    steps:\n')[1]
                ?.split('      - name: Deploy')[0]
                ?.split('\n')
                .slice(1, -1)
        }

        expect(checkout('release_tag')).toEqual([
            '        # Turn on to build the release itself, not only to deploy what is already built for it:',
            '        # with:',
            '        #   ref: ${{ inputs.release_tag }}'
        ])
        expect(checkout()).toEqual([])
    })

    it('never interpolates inputs inside run: commands', () => {
        const { content } = snippet({ ...base, resultMode: 'callback' })

        for (const line of content.split('\n').filter((l) => /^\s+(- )?run:/.test(l))) {
            expect(line).not.toContain('inputs.')
        }
        // Nor anything else of GitHub's: the report step, a block of lines, takes what it needs from env.
        expect(content.split('        run: |\n')[1]).not.toContain('${{')
    })

    it('leaves the report step and marker out when they are not used', () => {
        const status = snippet({ ...base, resultMode: 'provider_status' })
        const noContext = snippet({
            ...base,
            config: { ...base.config, includeGrantContext: false },
            resultMode: 'callback'
        })

        expect(status.content).not.toContain('/finish')
        expect(status.content).not.toContain('GRANT_CONTEXT')
        expect(status.notes.join(' ')).toContain('asks GitHub for the run’s status')
        expect(status.notes.join(' ')).not.toContain('webhook')
        expect(noContext.content).not.toContain('grant_context')
        expect(noContext.content).not.toContain('run-name')
        expect(noContext.notes.join(' ')).toContain('needs grant_context')
    })
})
