// Shared card design package (ADR 0052): template schema and validation, contrast maths, fonts, built-in layouts,
// sample data, layout engine (layout.ts, T-077). Pure TypeScript, no I/O.
import { createHash } from 'node:crypto';
import { canonicalize } from '@igaro/core';
import type { Template } from './types.js';

export * from './types.js';
export * from './fonts.js';
export * from './contrast.js';
export * from './validate.js';
export * from './publish.js';
export * from './builtins.js';
export * from './sample.js';
export * from './layout.js';

/** Lowercase hex SHA-256 of the RFC 8785 canonical UTF-8 bytes of the template. Not signed; pins what was published. */
export function templateSha256(t: Template): string {
  return createHash('sha256').update(canonicalize(t), 'utf8').digest('hex');
}
