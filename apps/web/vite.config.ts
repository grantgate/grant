// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
    // The address the server is told it has, from where `pnpm dev` tells it. Vite refuses a request for a
    // host it does not know before it proxies it, so a tunnel's host has to be named for its hooks to arrive.
    const root = fileURLToPath(new URL('../..', import.meta.url))
    const { GRANT_BASE_URL = '', GRANT_PORT = '8080' } = loadEnv(mode, root, ['GRANT_BASE_URL', 'GRANT_PORT'])
    const api = `http://localhost:${GRANT_PORT}`

    return {
        plugins: [react(), tailwindcss()],
        server: {
            // `pnpm dev` runs the server on GRANT_PORT; the dashboard calls it through this proxy, and so do
            // services given a hook URL, which starts with the dashboard's address.
            proxy: { '/api': api, '/hooks': api },
            allowedHosts: URL.canParse(GRANT_BASE_URL) ? [new URL(GRANT_BASE_URL).hostname] : []
        }
    }
})
