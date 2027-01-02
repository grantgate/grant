// SPDX-License-Identifier: Apache-2.0
// axe on every page of the built dashboard, in a real browser: colour, size and layout are not there to be
// measured without one. A phone is a narrow screen that is touched. Each of its views is also measured at
// 320 px, for sideways scrolling, and a page of a project's configuration is measured again as zoom leaves it:
// narrow, with a mouse, and with everything that changes it. The server is not run: the browser's requests are
// answered here, from the build and from the areas. `pnpm a11y` builds and runs it;
// `pnpm a11y -- --only=text` runs the scenes whose name has that text.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseConfig } from '@grantgate/config-model'
import { type Browser, chromium, type Page, type Request, type Route } from 'playwright-core'
import { type Area, type Endpoint, Refused, type Scene, type State } from './area.ts'
import { builderArea } from './builder.ts'
import { AT } from './data.ts'
import { cramped } from './fit.ts'
import { known } from './known.ts'
import { waitingLines } from './loading.ts'
import { operateArea } from './operate.ts'
import { organizationArea } from './organization.ts'
import { uncovered } from './routes.ts'

const areas: Area[] = [organizationArea, builderArea, operateArea]
const scenes = areas.flatMap((area) => area.scenes)
const endpoints = new Map<string, Endpoint>(
    areas.flatMap((area) => area.endpoints.map((each) => [`${each.method} ${each.path}`, each]))
)

// https, so the pages have what a browser keeps for a secure one, such as passkeys. No certificate is
// needed: nothing leaves the browser.
const ORIGIN = 'https://dashboard.test'
const DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const AXE = createRequire(import.meta.url).resolve('axe-core/axe.min.js')
const WIDTHS = { wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } }
const NARROWEST = { width: 320, height: 640 }
/** A 1280 px window at 200 % zoom. */
const ZOOMED = { width: 640, height: 450 }
/** The pages that change a project's configuration. */
const CHANGES = /^\/projects\/[^/]+(\/configure(\/|$)|$)/
const LOCALES = ['en', 'th']
/** The rules whose answer depends on the colours: all that the dark theme can change. */
const COLOUR_RULES = ['color-contrast', 'link-in-text-block']
/** What axe leaves off unless asked: the size of a target is WCAG 2.2. */
const ALSO = { 'target-size': { enabled: true } }
const AT_ONCE = 4
/** How long a view may take to be read before it is told as one that never was. */
const PATIENCE = 30_000
const TYPES: Record<string, string> = {
    '.css': 'text/css',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.js': 'text/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2'
}

interface Violation {
    id: string
    impact: string | null
    help: string
    nodes: { target: string[]; failureSummary?: string }[]
}

interface Finding {
    scene: string
    locale: string
    variant: string
    rule: string
    help: string
    target: string
    summary: string
}

async function launch(): Promise<Browser> {
    const path = process.env.A11Y_BROWSER
    if (path) return chromium.launch({ executablePath: path })
    // The Chrome of the machine, which CI runners have; else a browser Playwright installed.
    const failures: string[] = []
    for (const options of [{ channel: 'chrome' }, {}]) {
        try {
            return await chromium.launch(options)
        } catch (error) {
            failures.push(String(error).split('\n')[0] ?? '')
        }
    }
    throw new Error(
        'No browser to check with. Install Chrome, run\n' +
            '  pnpm --filter @grantgate/web exec playwright-core install chromium\n' +
            `or set A11Y_BROWSER to the path of one.\n${failures.join('\n')}`
    )
}

async function file(pathname: string) {
    const path = join(DIST, normalize(pathname))
    const found = extname(path) && existsSync(path) ? path : join(DIST, 'index.html')

    return { body: await readFile(found), contentType: TYPES[extname(found)] ?? 'application/octet-stream' }
}

function serve(state: State, unknown: Set<string>) {
    return async (route: Route) => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin !== ORIGIN) return route.abort()
        if (!url.pathname.startsWith('/api/')) return route.fulfill(await file(url.pathname))

        const path = url.pathname.replace(/^\/api\/(v1\/)?/, '')
        const found = endpoints.get(`${request.method()} ${path}`)
        if (!found) unknown.add(`${request.method()} ${url.pathname}`)
        const body = found ? found.answer(state) : new Refused(404, 'not_found')

        return route.fulfill({
            status: body instanceof Refused ? body.status : 200,
            contentType: 'application/json',
            headers: found?.etag ? { etag: found.etag } : {},
            body: JSON.stringify(body instanceof Refused ? { ...body.more, code: body.code } : body)
        })
    }
}

/** What the dashboard shows where something went wrong; a warning is none. */
const ERRORS =
    '.note--error:visible, .fault:not(.fault--care):visible, [role="alert"]:not(.fault--care):visible'

async function violations(page: Page, rules?: string[]): Promise<Violation[]> {
    const result = await page.evaluate(
        async ({ only, also }) => {
            const { axe } = window as unknown as {
                axe: { run(context: Document, options: object): Promise<{ violations: Violation[] }> }
            }

            return axe.run(document, {
                resultTypes: ['violations'],
                rules: also,
                ...(only ? { runOnly: { type: 'rule', values: only } } : {})
            })
        },
        { only: rules, also: ALSO }
    )

    return result.violations.filter((found) => found.impact === 'serious' || found.impact === 'critical')
}

/** In the page: what on it still says that it waits, or nothing. */
function stillWaiting(lines: string[]): string | null {
    if (document.querySelector('[aria-busy="true"]')) return 'something marked as busy'
    const waiting = lines.map((line) => new RegExp(line))
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? ''
        const holder = node.parentElement
        // An option is drawn by its box, and only the chosen one.
        const drawn = holder instanceof HTMLOptionElement ? holder.selected && holder.parentElement : holder
        if (drawn && drawn.getClientRects().length > 0 && waiting.some((line) => line.test(text))) return text
    }

    return null
}

/**
 * In the page: what reaches past the right edge of the window, or of an open dialog, and so makes it scroll
 * sideways; or nothing. What scrolls inside a box of its own, as a wide table may, does not.
 */
function tooWide(): { target: string; width: number } | null {
    const root = document.documentElement
    for (const box of [root, ...document.querySelectorAll('dialog[open]')]) {
        if (box.scrollWidth <= box.clientWidth) continue
        const edge = box === root ? root.clientWidth : box.getBoundingClientRect().right
        const past = [...box.querySelectorAll('*')].find(
            (each) => each.getBoundingClientRect().right > edge + 1
        )
        const name = [past ?? box].map((each) => [each.tagName.toLowerCase(), ...each.classList].join('.'))

        return { target: name.join(), width: box.scrollWidth }
    }

    return null
}

/**
 * In the page: what changes the configuration or the help drawer's foot, or the words that say the form is
 * left out, where the other belongs.
 * Only a phone leaves it out (D-04.3): a narrow window with a mouse is zoomed, and loses nothing (WCAG 1.4.4).
 */
function wrongForm(phone: boolean): string | null {
    const wrong = [...document.querySelectorAll('.edits, .routes__do, .helppanel__foot, .phone-only')].find(
        (each) => {
            const shown = getComputedStyle(each).display !== 'none'

            return each.matches('.phone-only') ? shown !== phone : shown === phone
        }
    )

    return wrong ? [wrong.tagName.toLowerCase(), ...wrong.classList].join('.') : null
}

/**
 * The page shows what `ready` names, nothing on it says that it is loading, and no request of it is open.
 * Waited for and not timed: a view that does not get there fails.
 */
async function settled(page: Page, ready: string, lines: string[], open: Set<Request>) {
    await page.locator(ready).first().waitFor({ timeout: PATIENCE })
    const deadline = Date.now() + PATIENCE
    const left = async () =>
        open.size > 0 ? `the request ${[...open][0]?.url()}` : await page.evaluate(stillWaiting, lines)

    for (;;) {
        if ((await left()) === null) {
            // What an answer starts has started by the time the page has drawn twice.
            await page.evaluate(
                () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
            )
            if ((await left()) === null) return
        }
        if (Date.now() > deadline) throw new Error(`the page never stopped waiting: ${await left()}`)
        await new Promise((done) => setTimeout(done, 20))
    }
}

/**
 * In the page: the stream of what changes, which says hello and has nothing to tell, so that the page is live
 * and stays as it is. Answered here because a route can only send a whole answer, which would end the stream.
 */
function quietStream() {
    const real = window.fetch.bind(window)
    window.fetch = (input, init) => {
        if (input !== '/api/v1/events') return real(input, init)
        const body = new ReadableStream({
            start(stream) {
                stream.enqueue(new TextEncoder().encode('data: {"kind":"hello"}\n\n'))
                init?.signal?.addEventListener('abort', () => stream.error(init.signal?.reason))
            }
        })

        return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    }
}

/** A page as one person in one language at one width gets it. */
async function visit(browser: Browser, state: State, locale: string, width: keyof typeof WIDTHS) {
    const unknown = new Set<string>()
    const broken: string[] = []
    const open = new Set<Request>()
    const context = await browser.newContext({
        viewport: WIDTHS[width],
        // Which makes the pointer a coarse one, as a phone's is.
        hasTouch: width === 'phone',
        reducedMotion: 'reduce',
        timezoneId: 'UTC'
    })
    context.setDefaultTimeout(PATIENCE)
    await context.addInitScript((value) => localStorage.setItem('grant-locale', value), locale)
    // A refused stream is asked of the fake server like everything else.
    if (state.stream !== 'refused') await context.addInitScript(quietStream)
    await context.route('**/*', serve(state, unknown))
    const page = await context.newPage()
    // The data is of one time, so the page is too: what has run out stays so, whatever the day.
    await page.clock.setFixedTime(new Date(AT))
    page.on('request', (request) => open.add(request))
    page.on('requestfinished', (request) => open.delete(request))
    page.on('requestfailed', (request) => open.delete(request))
    page.on('pageerror', (error) => broken.push(error.message))
    // What an error boundary caught is only said on the console. An answer that is meant to refuse is said
    // there too, and is no fault.
    page.on('console', (message) => {
        const text = message.text()
        if (message.type() === 'error' && !text.startsWith('Failed to load resource')) broken.push(text)
    })

    return { context, page, unknown, broken, open }
}

async function look(
    browser: Browser,
    scene: Scene,
    locale: string,
    width: keyof typeof WIDTHS
): Promise<Finding[]> {
    const variant = `${locale} ${width}`
    const lines = waitingLines(locale)
    const { context, page, unknown, broken, open } = await visit(browser, scene.state ?? {}, locale, width)
    const sound = () => {
        if (broken.length > 0) {
            throw new Error(`the page reported an error: ${broken.join('; ').slice(0, 300)}`)
        }
        if (unknown.size > 0) throw new Error(`calls with no answer: ${[...unknown].join(', ')}`)
    }

    try {
        await page.goto(`${ORIGIN}${scene.path}`)
        await settled(page, scene.ready, lines, open)
        if (scene.act) {
            await scene.act(page)
            await settled(page, scene.after ?? scene.ready, lines, open)
        }
        sound()
        const error = page.locator(ERRORS).first()
        if (!scene.expectsError && (await error.count()) > 0) {
            throw new Error(`the page shows an error: ${(await error.textContent())?.slice(0, 200)}`)
        }

        await page.addScriptTag({ path: AXE })
        const light = await violations(page)
        await page.emulateMedia({ colorScheme: 'dark' })
        const dark = await violations(page, COLOUR_RULES)
        // What is run again in another window is run in the light theme, as the first run was.
        await page.emulateMedia({ colorScheme: 'light' })
        const all = [...found(light, variant), ...found(dark, `${variant} dark`)]
        await form(variant)

        if (width === 'phone') await narrow(NARROWEST)
        else if (CHANGES.test(scene.path)) {
            // As zoom leaves the window of a computer: 200 % and then 400 % of 1280 px.
            await narrow(ZOOMED)
            all.push(...found(await violations(page), `${locale} ${ZOOMED.width}`))
            await form(`${locale} ${ZOOMED.width}`)
            await fits(ZOOMED.width)
            await narrow(NARROWEST)
            await fits(NARROWEST.width)
        }

        return all

        /** Narrows the window, and tells what then scrolls it sideways (WCAG 1.4.10). */
        async function narrow(size: typeof NARROWEST) {
            await page.setViewportSize(size)
            await page.evaluate(
                () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
            )
            const wide = await page.evaluate(tooWide)
            if (!wide) return
            all.push({
                scene: scene.name,
                locale,
                variant: `${locale} ${size.width}`,
                rule: 'reflow',
                help: `The page scrolls sideways at ${size.width} px (WCAG 1.4.10)`,
                target: wide.target,
                summary: `It is ${wide.width} px wide.`
            })
        }

        async function fits(at: number) {
            for (const { target, summary } of await page.evaluate(cramped)) {
                const help = `Everything can be read at ${at} px (WCAG 1.4.10)`
                all.push({
                    scene: scene.name,
                    locale,
                    variant: `${locale} ${at}`,
                    rule: 'fit',
                    help,
                    target,
                    summary
                })
            }
        }

        async function form(of: string) {
            const target = await page.evaluate(wrongForm, width === 'phone')
            if (!target) return
            all.push({
                scene: scene.name,
                locale,
                variant: of,
                rule: 'form',
                help: 'The configuration is changed on every screen but a phone, which says so',
                target,
                summary: width === 'phone' ? 'A phone shows what it should leave out.' : 'It is left out.'
            })
        }
    } catch (error) {
        // What the page said or asked for says more than what was waited for in vain.
        sound()
        throw error
    } finally {
        await context.close()
    }

    function found(list: Violation[], of: string): Finding[] {
        return list.flatMap((violation) =>
            violation.nodes.map((node) => ({
                scene: scene.name,
                locale,
                variant: of,
                rule: violation.id,
                help: violation.help,
                target: node.target.join(' '),
                summary: (node.failureSummary ?? '').replaceAll('\n', ' ')
            }))
        )
    }
}

/** The routes of the router, as the dashboard that was built has them. */
async function routes(browser: Browser) {
    const { context, page, open } = await visit(browser, {}, 'en', 'wide')

    try {
        await page.goto(`${ORIGIN}/`)
        await settled(page, 'h1', waitingLines('en'), open)

        return await page.evaluate(() => {
            const { __TSR_ROUTER__: router } = window as unknown as {
                __TSR_ROUTER__?: { routesByPath: Record<string, unknown> }
            }
            if (!router) throw new Error('the router is not on `window`: the routes cannot be read')

            return Object.keys(router.routesByPath)
        })
    } finally {
        await context.close()
    }
}

/** A page with a button that has no name has to fail, or a green run says nothing. */
async function canary(browser: Browser) {
    const page = await browser.newPage()

    try {
        await page.setContent(
            '<!doctype html><html lang="en"><title>x</title><main><h1>x</h1><button></button>'
        )
        await page.addScriptTag({ path: AXE })
        const ids = (await violations(page)).map((violation) => violation.id)
        if (!ids.includes('button-name')) throw new Error('axe did not find a button with no name')
    } finally {
        await page.close()
    }
}

/**
 * The pages are given what the server could give, or they show the faults of the data instead of their own:
 * each answer is parsed with the server's schema, and each configuration as publishing parses it.
 */
function validData() {
    const wrong: string[] = []
    const states: State[] = [
        {},
        { empty: true },
        { readOnly: true },
        { signedOut: true },
        { setupRequired: true }
    ]

    for (const document of areas.flatMap((area) => area.documents ?? [])) {
        const errors = parseConfig(document).issues.filter((issue) => issue.severity === 'error')
        wrong.push(...errors.map((issue) => `a configuration: ${issue.path}: ${issue.message}`))
    }
    for (const [name, each] of endpoints) {
        if (!('parse' in each.schema)) continue
        for (const state of states) {
            const body = each.answer(state)
            if (body instanceof Refused) continue
            try {
                each.schema.parse(body)
            } catch (error) {
                wrong.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
                break
            }
        }
    }
    if (wrong.length > 0) throw new Error(`The data is not what the server answers:\n${wrong.join('\n')}`)
}

async function main() {
    if (!existsSync(join(DIST, 'index.html'))) {
        throw new Error('The dashboard is not built: run "pnpm a11y", which builds it first.')
    }

    const only = process.argv.find((argument) => argument.startsWith('--only='))?.slice('--only='.length)
    const chosen = scenes.filter((scene) => !only || scene.name.includes(only))
    if (chosen.length === 0) throw new Error(`No scene has "${only}" in its name.`)
    const jobs = chosen.flatMap((scene) =>
        LOCALES.flatMap((locale) =>
            (['wide', 'phone'] as const)
                .filter((width) => !scene.only || scene.only === width)
                .map((width) => ({ scene, locale, width }))
        )
    )
    const started = Date.now()
    validData()
    const browser = await launch()
    const findings: Finding[] = []
    const failed: string[] = []

    try {
        await canary(browser)
        if (!only) {
            const addresses = scenes.map((scene) => scene.path)
            failed.push(...uncovered(await routes(browser), addresses))
        }
        let next = 0
        const worker = async () => {
            for (let job = jobs[next++]; job; job = jobs[next++]) {
                const { scene, locale, width } = job
                try {
                    findings.push(...(await look(browser, scene, locale, width)))
                } catch (error) {
                    const why = error instanceof Error ? error.message.split('\n').slice(0, 3).join(' ') : ''
                    failed.push(`not checked: ${scene.name} (${locale} ${width}): ${why}`)
                }
            }
        }
        await Promise.all(Array.from({ length: AT_ONCE }, worker))
    } finally {
        await browser.close()
    }

    report(findings, failed, only === undefined)
    console.log(`${jobs.length} views of ${chosen.length} scenes in ${(Date.now() - started) / 1000} s`)
}

/** What is new fails; so does an entry of the known list that nothing matches any more. */
function report(findings: Finding[], failed: string[], whole: boolean) {
    const used = new Set<(typeof known)[number]>()
    const fresh = new Map<string, Finding & { variants: Set<string>; scenes: Set<string> }>()

    for (const finding of findings) {
        const entry = known.find(
            (one) =>
                one.rule === finding.rule &&
                one.target === finding.target &&
                (one.scene === undefined || one.scene === finding.scene) &&
                (one.locale === undefined || one.locale === finding.locale)
        )
        if (entry) {
            used.add(entry)
            continue
        }
        const key = `${finding.rule} ${finding.target}`
        const seen = fresh.get(key) ?? { ...finding, variants: new Set(), scenes: new Set() }
        seen.variants.add(finding.variant)
        seen.scenes.add(finding.scene)
        fresh.set(key, seen)
    }

    for (const one of fresh.values()) {
        console.error(`\n${one.rule}: ${one.help}\n  at ${one.target}\n  ${one.summary}`)
        console.error(`  scenes: ${[...one.scenes].join(', ')}\n  views: ${[...one.variants].join(', ')}`)
    }
    for (const line of failed) console.error(`\n${line}`)

    const stale = whole && failed.length === 0 ? known.filter((entry) => !used.has(entry)) : []
    for (const entry of stale) {
        console.error(`\nmended, so take it out of known.ts: ${entry.rule} at ${entry.target}`)
    }

    if (fresh.size + failed.length + stale.length > 0) process.exitCode = 1
    console.log(`\n${fresh.size} new, ${failed.length} failed, ${used.size} of ${known.length} known`)
}

await main()
