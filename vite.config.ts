import { defineConfig } from 'vite'
export default defineConfig({ base: './', publicDir: false, build: { target: ['chrome80', 'edge80', 'firefox78', 'safari13.1'], cssTarget: 'chrome80' } })
