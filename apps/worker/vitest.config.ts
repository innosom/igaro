import { defineConfig } from 'vitest/config';

// Workspace packages export built JS by default (plain `node dist/...` works); tests load their source.
export default defineConfig({ resolve: { conditions: ['igaro-src'] } });
