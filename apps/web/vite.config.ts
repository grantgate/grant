// SPDX-License-Identifier: Apache-2.0
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/** The licence of each typeface goes with the build that holds the typeface (OFL 1.1). */
function fontLicences(): Plugin {
    const fonts = new URL('../../packages/ui/src/styles/fonts/', import.meta.url)

    return {
        name: 'grant-font-licences',
        apply: 'build',
        async generateBundle() {
            for (const file of (await readdir(fonts)).filter((name) => name.endsWith('.txt'))) {
                const source = await readFile(new URL(file, fonts))
                this.emitFile({ type: 'asset', fileName: `licences/${file}`, source })
            }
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
        plugins: [react(), tailwindcss(), fontLicences()],
        server: {
            // `pnpm dev` runs the server on GRANT_PORT; the dashboard calls it through this proxy, and so do
            // services given a hook URL, which starts with the dashboard's address.
            proxy: { '/api': api, '/hooks': api },
            allowedHosts: URL.canParse(GRANT_BASE_URL) ? [new URL(GRANT_BASE_URL).hostname] : []
        }
    }
})
