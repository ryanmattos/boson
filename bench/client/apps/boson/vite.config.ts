import { defineConfig } from 'vite';
// `development` resolve @boson/client direto para src/*.ts (sem precisar de build antes).
export default defineConfig({ base: './', resolve: { conditions: ['development'] }, build: { target: 'esnext' } });
