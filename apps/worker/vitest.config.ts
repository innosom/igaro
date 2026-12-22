import { defineConfig } from 'vitest/config';

// Workspace packages export built JS by default (plain `node dist/...` works); tests load their source.
// Test files run one after another: several real Chrome launches in parallel made launches time out on small CI runners (T-128).
export default defineConfig({ resolve: { conditions: ['igaro-src'] }, test: { fileParallelism: false } });
