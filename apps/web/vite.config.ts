// SPDX-License-Identifier: Apache-2.0
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { type HelpTexts, parseHelp } from './src/help-markdown.ts'

/** The licences of the typefaces and icons go with the build that holds them (OFL 1.1, ISC). */
function licences(): Plugin {
    const folders = ['styles/fonts/', 'icons/'].map(
        (folder) => new URL(`../../packages/ui/src/${folder}`, import.meta.url)
    )

    return {
        name: 'grant-licences',
        apply: 'build',
        async generateBundle() {
            for (const folder of folders) {
                for (const file of (await readdir(folder)).filter((name) => name.endsWith('.txt'))) {
                    const source = await readFile(new URL(file, folder))
                    this.emitFile({ type: 'asset', fileName: `licences/${file}`, source })
                }
            }
        }
    }
}

/** The help texts of one language as a module of their own: `virtual:grant-help/en`. */
function helpTexts(): Plugin {
    const prefix = 'virtual:grant-help/'
    const root = fileURLToPath(new URL('../docs/src/content/help/', import.meta.url))

    return {
        name: 'grant-help',
        resolveId(id) {
            if (id.startsWith(prefix)) return `\0${id}`
        },
        async load(id) {
            if (!id.startsWith(`\0${prefix}`)) return

            const locale = id.slice(prefix.length + 1)
            const folder = new URL(`../docs/src/content/help/${locale}/`, import.meta.url)
            const texts: HelpTexts = {}
            for (const file of (await readdir(folder)).filter((name) => name.endsWith('.md')).sort()) {
                const url = new URL(file, folder)
                this.addWatchFile(fileURLToPath(url))
                texts[file.slice(0, -'.md'.length)] = parseHelp(
                    await readFile(url, 'utf8'),
                    `${locale}/${file}`
                )
            }

            return `export default ${JSON.stringify(texts)}`
        },
        // `pnpm dev`: the folder lies outside the app, and a text that appears or goes changes its language.
        configureServer(server) {
            server.watcher.add(root)
        },
        hotUpdate({ type, file }) {
            if (type === 'update' || !file.startsWith(root)) return

            const locale = file.slice(root.length).split('/')[0]
            const module = this.environment.moduleGraph.getModuleById(`\0${prefix}${locale}`)

            return module ? [module] : []
        }
    }
}

export default defineConfig(({ mode }) => {
    // The address the server is told it has, from where `pnpm dev` tells it. Vite refuses a request for a
    // host it does not know before it proxies it, so a tunnel's host has to be named for its hooks to arrive.
    const root = fileURLToPath(new URL('../..', import.meta.url))
    const { GRANT_BASE_URL = '', GRANT_PORT = '8080' } = loadEnv(mode, root, ['GRANT_BASE_URL', 'GRANT_PORT'])
    const api = `http://localhost:${GRANT_PORT}`

    return {
        plugins: [react(), tailwindcss(), licences(), helpTexts()],
        server: {
            // `pnpm dev` runs the server on GRANT_PORT; the dashboard calls it through this proxy, and so do
            // services given a hook URL, which starts with the dashboard's address.
            proxy: { '/api': api, '/hooks': api },
            allowedHosts: URL.canParse(GRANT_BASE_URL) ? [new URL(GRANT_BASE_URL).hostname] : []
        }
    }
})
