import { defineConfig } from 'vitest/config';

// @igaro/core exports its built JS by default; tests load its source.
export default defineConfig({ resolve: { conditions: ['igaro-src'] } });
