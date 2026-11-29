// Generates the platform audit-head signing key (ADR 0019) for deploy/.env.production. Prints the four lines to paste.
// Run inside the image (the built packages/core is needed):
//   docker compose -f deploy/compose.prod.yml --env-file deploy/.env.production run --rm --no-deps tools node deploy/gen-audit-head-key.mjs
// The private key is printed in wrapped form (AES-256-GCM under AUDIT_HEAD_WRAP_KEY) next to the wrap key, so treat the
// whole output as secret (the wrap key is a NEW random secret, not MASTER_KEY). Keep the output out of shell history, tickets and chat; store it like MASTER_KEY.
import { randomBytes } from 'node:crypto';
import { generateSigningKey, parseMasterKey } from '../packages/core/dist/index.js';

const wrapKey = randomBytes(32).toString('base64');
const key = generateSigningKey(parseMasterKey(wrapKey));

console.log(`AUDIT_HEAD_SIGNING_KEY=${key.encryptedPrivateKey}`);
console.log(`AUDIT_HEAD_WRAP_KEY=${wrapKey}`);
console.log(`AUDIT_HEAD_KEY_ID=${key.kid}`);
console.log(`AUDIT_HEAD_PUBLIC_KEYS=${key.kid}:${key.publicKey}`);
