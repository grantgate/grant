// SPDX-License-Identifier: Apache-2.0
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
    plugins: [react(), tailwindcss()],
    server: {
        // `pnpm dev` runs the server on 8080; the dashboard calls it through this proxy.
        proxy: { '/api': 'http://localhost:8080' }
    }
})
