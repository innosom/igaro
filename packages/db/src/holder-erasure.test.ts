// T-104 (ADR 0069 D3, acceptance E15-E19): database rules for holder erasure.
// Skipped when DATABASE_URL is unset. Runs in a scratch schema (dropped afterwards); every value is a
// test value. Fixtures are COMMITTED (as the owner, platform scope) because the rules under test fire
// at COMMIT or depend on earlier transactions; each test uses its own holders and credentials.
//
// "app" = igaro_app with a tenant session (what the API uses); "owner" = the connecting role, which
// proves the triggers hold even without the grants. UPDATE of credentials.payload is not granted to
// igaro_app (42501, existing tests); the only app path is igaro_erase_credential_payload() (see the
// migration), which is what the erasure tests below call.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createHarness, hasDatabase, type Harness } from './testing/harness.js';

const ERASED_V1 = 'igaro.credential.erased.v1';
const HEX = 'a'.repeat(64);
const SENTINEL_NAME = 'Sentinel Holder Name';

describe.skipIf(!hasDatabase)('holder erasure database rules (E15-E19; needs Postgres at DATABASE_URL)', () => {
  let h: Harness;
  let c: pg.Client;
  let inst: string;
  let n = 0;
  const uid = (): string => {
    n += 1;
    return `00000000-0000-4000-b000-${String(n).padStart(12, '0')}`;
  };

  type Role = 'app' | 'owner';
  async function begin(role: Role, institution = inst): Promise<void> {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.institution_id', $1, true)`, [institution]);
    if (role === 'owner') await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    else await c.query('SET LOCAL ROLE igaro_app');
  }
  /** Run fn in a transaction that is rolled back. */
  async function rolledBack<T>(role: Role, fn: () => Promise<T>): Promise<T> {
    await begin(role);
    try {
      return await fn();
    } finally {
      await c.query('ROLLBACK');
    }
  }
  /** Run fn in a committed transaction; returns undefined or the SQLSTATE of a failing COMMIT. */
  async function committed(role: Role, fn: () => Promise<unknown>): Promise<string | undefined> {
    await begin(role);
    try {
      await fn();
      await c.query('COMMIT');
      return undefined;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      return (e as { code?: string }).code ?? String(e);
    }
  }
  const code = (fn: () => Promise<unknown>) => h.code(fn);

  // ---- fixtures -----------------------------------------------------------------------------
  async function mkHolder(opts: { name?: string; email?: string } = {}): Promise<string> {
    const id = uid();
    await committed('owner', () =>
      c.query(
        `INSERT INTO credential_holders (id, institution_id, full_name, external_id, email, photo_key, photo_sha256, updated_at)
         VALUES ($1,$2,$3,$4,$5,'k','s',now())`,
        [id, inst, opts.name ?? SENTINEL_NAME, `ext-${id.slice(-6)}`, opts.email ?? 'sentinel@example.test'],
      ),
    );
    return id;
  }
  const payloadOf = (id: string, num: string) => ({
    schemaVersion: 'igaro.credential.v1',
    credentialId: id,
    credentialNumber: num,
    institutionId: inst,
    issuerKeyId: h.A.kid,
    credentialType: 'STUDENT_ID',
    issuedAt: '2026-12-01T00:00:00Z',
    expiresAt: null,
    holder: { fullName: SENTINEL_NAME, externalId: 'x', photoSha256: HEX },
    attributes: { programme: 'x' },
    salt: 'sentinel-salt',
  });
  async function mkCred(holder: string, status: 'DRAFT' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED' | 'SUPERSEDED'): Promise<string> {
    const id = uid();
    const num = `NUM-${id.slice(-6)}`;
    const ok = async (fn: () => Promise<unknown>) => {
      const e = await committed('owner', fn);
      if (e) throw new Error(`fixture failed: ${e}`);
    };
    await ok(() =>
      c.query(
        `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload,
           data_hash, issuer_kid, signature, issued_at, verification_token, holder_token_hash, updated_at)
         VALUES ($1,$2,$3,$4,$5,'DRAFT',$6,$7,$8,'sig','2026-12-01T00:00:00Z',$9,$10,now())`,
        [id, inst, holder, h.A.typeId, num, JSON.stringify(payloadOf(id, num)), HEX, h.A.kid, `vt-${num}`, `ht-${num}`],
      ),
    );
    const ev = (type: string) =>
      c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,$4)`, [uid(), inst, id, type]);
    const set = (s: string, by: string | null = null) =>
      c.query(`UPDATE credentials SET status = $2, superseded_by = $3 WHERE id = $1`, [id, s, by]);
    if (status === 'DRAFT') return id;
    await ok(async () => {
      await ev('ISSUED');
      await set('ACTIVE');
    });
    if (status === 'ACTIVE') return id;
    if (status === 'SUSPENDED') {
      await ok(async () => {
        await ev('SUSPENDED');
        await set('SUSPENDED');
      });
    } else if (status === 'REVOKED') {
      await ok(async () => {
        await ev('REVOKED');
        await set('REVOKED');
      });
    } else {
      // The replacement belongs to another holder so erasing this one does not have to touch it
      // (a same-holder replacement is erased together with it: see the "two credentials" test).
      const target = await mkCred(await mkHolder(), 'ACTIVE');
      await ok(async () => {
        await ev('REISSUED');
        await set('SUPERSEDED', target);
      });
    }
    return id;
  }

  /** The exact tombstone of a credential, erasedAt computed from the transaction time. */
  async function tombstone(id: string, tweak: (t: Record<string, unknown>) => void = () => undefined): Promise<Record<string, unknown>> {
    const r = await c.query(
      `SELECT payload, credential_number, data_hash,
              to_char(date_trunc('second', now()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
         FROM credentials WHERE id = $1`,
      [id],
    );
    const row = r.rows[0] as { payload: Record<string, unknown>; credential_number: string; data_hash: string; at: string };
    const t: Record<string, unknown> = {
      schemaVersion: ERASED_V1,
      originalSchemaVersion: row.payload.schemaVersion,
      credentialId: id,
      credentialNumber: row.credential_number,
      institutionId: inst,
      issuerKeyId: h.A.kid,
      credentialType: row.payload.credentialType,
      issuedAt: row.payload.issuedAt,
      expiresAt: row.payload.expiresAt,
      dataHash: row.data_hash,
      erasedAt: row.at,
    };
    tweak(t);
    return t;
  }
  const erasedEvent = (id: string, payload: unknown = { dataHash: HEX, tombstoneSha256: 'b'.repeat(64) }) =>
    c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type, payload) VALUES ($1,$2,$3,'ERASED',$4)`, [
      uid(),
      inst,
      id,
      JSON.stringify(payload),
    ]);
  const eraseFn = async (id: string, t?: Record<string, unknown>) =>
    c.query(`SELECT igaro_erase_credential_payload($1, $2::jsonb)`, [id, JSON.stringify(t ?? (await tombstone(id)))]);
  const eraseHolder = (id: string) =>
    c.query(
      `UPDATE credential_holders SET full_name = NULL, external_id = NULL, email = NULL, photo_key = NULL,
         photo_sha256 = NULL, group_id = NULL, archived_at = now(), erased_at = now() WHERE id = $1`,
      [id],
    );
  /** Full correct erasure of one credential's holder: events, payloads, holder. */
  async function fullErase(holder: string, creds: string[]): Promise<void> {
    for (const id of creds) {
      await erasedEvent(id);
      await eraseFn(id);
    }
    await eraseHolder(holder);
  }
  /** A holder with one REVOKED credential, erased and committed through the app role. */
  async function mkErased(status: 'REVOKED' | 'SUPERSEDED' = 'REVOKED'): Promise<{ holder: string; cred: string }> {
    const holder = await mkHolder();
    const cred = await mkCred(holder, status);
    const e = await committed('app', () => fullErase(holder, [cred]));
    expect(e).toBeUndefined();
    return { holder, cred };
  }

  beforeAll(async () => {
    h = await createHarness('t104');
    c = h.owner;
    inst = h.A.institutionId;
  });
  afterAll(async () => {
    await h?.close();
  });

  describe('migration objects', () => {
    it('adds the columns, ERASED and the partial unique indexes', async () => {
      const cols = await c.query(
        `SELECT table_name, column_name, is_nullable FROM information_schema.columns
          WHERE table_schema = $1 AND column_name IN ('erased_at','full_name')
            AND table_name IN ('credentials','credential_holders') ORDER BY 1,2`,
        [h.schema],
      );
      expect(cols.rows).toEqual([
        { table_name: 'credential_holders', column_name: 'erased_at', is_nullable: 'YES' },
        { table_name: 'credential_holders', column_name: 'full_name', is_nullable: 'YES' },
        { table_name: 'credentials', column_name: 'erased_at', is_nullable: 'YES' },
      ]);
      const types = await c.query(`SELECT unnest(enum_range(NULL::credential_event_type))::text AS t`);
      expect(types.rows.map((r: { t: string }) => r.t)).toContain('ERASED');
      const idx = await c.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'credential_events'
            AND indexname LIKE 'credential_events_credential_%_key' ORDER BY 1`,
        [h.schema],
      );
      expect(idx.rows.map((r: { indexname: string }) => r.indexname)).toEqual([
        'credential_events_credential_erased_key',
        'credential_events_credential_txid_status_key',
      ]);
    });

    it('the app role may not UPDATE payload directly (existing rule kept), nor DELETE credentials or events', async () => {
      await rolledBack('app', async () => {
        const holder = h.A.holderId;
        expect(await code(() => c.query(`UPDATE credentials SET payload = '{}' WHERE holder_id = $1`, [holder]))).toBe('42501');
        expect(await code(() => c.query(`DELETE FROM credentials`))).toBe('42501');
        expect(await code(() => c.query(`DELETE FROM credential_events`))).toBe('42501');
      });
    });
  });

  describe('E16: the erasure branch of the credential guard', () => {
    it('erases a REVOKED credential with the exact tombstone and an ERASED event (and commits)', async () => {
      const { holder, cred } = await mkErased('REVOKED');
      const r = await c.query(`SELECT payload, erased_at, status, data_hash, signature FROM credentials WHERE id = $1`, [cred]);
      expect(r.rows[0].erased_at).not.toBeNull();
      expect(r.rows[0].status).toBe('REVOKED');
      expect(r.rows[0].data_hash).toBe(HEX);
      expect(r.rows[0].signature).toBe('sig');
      expect(Object.keys(r.rows[0].payload).sort()).toHaveLength(11);
      expect(JSON.stringify(r.rows[0].payload)).not.toMatch(/Sentinel|salt|holder|attributes/i);
      const hrow = await c.query(`SELECT full_name, external_id, email, photo_key, photo_sha256, archived_at, erased_at FROM credential_holders WHERE id = $1`, [holder]);
      expect(hrow.rows[0]).toMatchObject({ full_name: null, external_id: null, email: null, photo_key: null, photo_sha256: null });
      expect(hrow.rows[0].archived_at).not.toBeNull();
      expect(hrow.rows[0].erased_at).not.toBeNull();
    });

    it('also erases a SUPERSEDED credential, keeping superseded_by', async () => {
      const { cred } = await mkErased('SUPERSEDED');
      const r = await c.query(`SELECT status, superseded_by, erased_at FROM credentials WHERE id = $1`, [cred]);
      expect(r.rows[0].status).toBe('SUPERSEDED');
      expect(r.rows[0].superseded_by).not.toBeNull();
      expect(r.rows[0].erased_at).not.toBeNull();
    });

    it('an ACTIVE credential can be revoked and erased in ONE transaction (REVOKED + ERASED events)', async () => {
      const holder = await mkHolder();
      const cred = await mkCred(holder, 'ACTIVE');
      const e = await committed('app', async () => {
        await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'REVOKED')`, [uid(), inst, cred]);
        await c.query(`UPDATE credentials SET status = 'REVOKED' WHERE id = $1`, [cred]);
        await fullErase(holder, [cred]);
      });
      expect(e).toBeUndefined();
      const ev = await c.query(`SELECT type FROM credential_events WHERE credential_id = $1 ORDER BY seq`, [cred]);
      expect(ev.rows.map((r: { type: string }) => r.type)).toEqual(['ISSUED', 'REVOKED', 'ERASED']);
    });

    it('refuses a correct tombstone without an ERASED event in the same transaction', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      await rolledBack('app', async () => {
        expect(await code(() => eraseFn(cred))).toBe('23514');
      });
      // An ERASED event committed earlier does not count (the txid must be this transaction's).
    });

    it('refuses a tombstone with one wrong, one missing or one extra member', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      const bad: Array<[string, (t: Record<string, unknown>) => void]> = [
        ['credentialType', (t) => (t.credentialType = 'OTHER')],
        ['dataHash', (t) => (t.dataHash = 'c'.repeat(64))],
        ['credentialId', (t) => (t.credentialId = uid())],
        ['credentialNumber', (t) => (t.credentialNumber = 'X')],
        ['institutionId', (t) => (t.institutionId = h.B.institutionId)],
        ['issuerKeyId', (t) => (t.issuerKeyId = 'other')],
        ['issuedAt', (t) => (t.issuedAt = '2026-12-02T00:00:00Z')],
        ['expiresAt', (t) => (t.expiresAt = '2027-12-02T00:00:00Z')],
        ['schemaVersion', (t) => (t.schemaVersion = 'igaro.credential.v1')],
        ['originalSchemaVersion', (t) => (t.originalSchemaVersion = 'igaro.credential.v2')],
        ['erasedAt', (t) => (t.erasedAt = '2020-01-01T00:00:00Z')],
        ['erasedAt type', (t) => (t.erasedAt = 5)],
        ['missing member', (t) => delete t.expiresAt],
        ['extra holder', (t) => (t.holder = { fullName: SENTINEL_NAME })],
        ['extra salt', (t) => (t.salt = 'sentinel-salt')],
      ];
      for (const [name, tweak] of bad) {
        await rolledBack('app', async () => {
          await erasedEvent(cred);
          const t = await tombstone(cred, tweak);
          expect(await code(() => eraseFn(cred, t)), name).toBe('23514');
        });
      }
      const row = await c.query(`SELECT erased_at FROM credentials WHERE id = $1`, [cred]);
      expect(row.rows[0].erased_at).toBeNull();
    });

    it('refuses a non-object payload and the original payload as the "tombstone"', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      await rolledBack('app', async () => {
        await erasedEvent(cred);
        for (const v of ['null', '[]', '"x"', '{}']) {
          expect(await code(() => c.query(`SELECT igaro_erase_credential_payload($1, $2::jsonb)`, [cred, v])), v).toBe('23514');
        }
        const orig = (await c.query(`SELECT payload FROM credentials WHERE id = $1`, [cred])).rows[0].payload;
        expect(await code(() => eraseFn(cred, orig))).toBe('23514');
      });
    });

    it('refuses erased_at other than now(), and any other column changed alongside (as owner, grants out of the way)', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      await rolledBack('owner', async () => {
        await erasedEvent(cred);
        const t = JSON.stringify(await tombstone(cred));
        expect(
          await code(() => c.query(`UPDATE credentials SET payload = $2::jsonb, erased_at = now() + interval '1 second' WHERE id = $1`, [cred, t])),
        ).toBe('23514');
        expect(await code(() => c.query(`UPDATE credentials SET payload = $2::jsonb, erased_at = now() - interval '1 hour' WHERE id = $1`, [cred, t]))).toBe('23514');
        for (const extra of [`signature = 'x'`, `data_hash = 'x'`, `issuer_kid = 'x'`, `status = 'ACTIVE'`, `holder_token_hash = 'x'`,
          `anchor_status = 'ANCHORED'`, `updated_at = now() + interval '1 day'`, `superseded_by = NULL, holder_id = '${h.A.holderId}'`]) {
          expect(await code(() => c.query(`UPDATE credentials SET payload = $2::jsonb, erased_at = now(), ${extra} WHERE id = $1`, [cred, t])), extra).toBe('23514');
        }
        // Control: the same statement without the extra column is accepted.
        expect(await code(() => c.query(`UPDATE credentials SET payload = $2::jsonb, erased_at = now() WHERE id = $1`, [cred, t]))).toBeUndefined();
      });
    });

    it('refuses setting erased_at alone (no tombstone) as the app role', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      await rolledBack('app', async () => {
        await erasedEvent(cred);
        expect(await code(() => c.query(`UPDATE credentials SET erased_at = now() WHERE id = $1`, [cred]))).toBe('23514');
      });
    });

    it('an ACTIVE, SUSPENDED or DRAFT credential cannot be erased at all', async () => {
      const holder = await mkHolder();
      for (const status of ['ACTIVE', 'SUSPENDED', 'DRAFT'] as const) {
        const cred = await mkCred(holder, status);
        await rolledBack('app', async () => {
          await erasedEvent(cred);
          expect(await code(() => eraseFn(cred)), status).toBe('23514');
        });
        await rolledBack('owner', async () => {
          await erasedEvent(cred);
          const t = JSON.stringify(await tombstone(cred));
          expect(await code(() => c.query(`UPDATE credentials SET payload = $2::jsonb, erased_at = now() WHERE id = $1`, [cred, t])), status).toBe('23514');
        });
      }
    });

    it('erasure of another tenant\'s credential, or in a platform session, finds nothing (P0002)', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      await rolledBack('app', async () => {
        await c.query(`SELECT set_config('app.institution_id', $1, true)`, [h.B.institutionId]);
        expect(await code(() => eraseFn(cred, { x: 1 }))).toBe('P0002');
      });
      await rolledBack('app', async () => {
        await c.query(`SELECT set_config('app.institution_id', '', true)`);
        await c.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
        expect(await code(() => eraseFn(cred, { x: 1 }))).toBe('P0002');
      });
    });

    it('the erase function is not callable by PUBLIC-only roles (EXECUTE only for igaro_app)', async () => {
      const r = await c.query(
        `SELECT has_function_privilege('igaro_app', p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS pub
           FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
          WHERE s.nspname = $1 AND p.proname = 'igaro_erase_credential_payload'`,
        [h.schema],
      );
      expect(r.rows).toEqual([{ app: true, pub: false }]);
    });
  });

  describe('E15: an erased credential is frozen', () => {
    it('refuses every UPDATE as the app role and as the owner', async () => {
      const { cred } = await mkErased();
      await rolledBack('app', async () => {
        const stmts: Array<[string, string]> = [
          [`status = 'ACTIVE'`, '23514'],
          [`status = 'SUPERSEDED'`, '23514'],
          [`erased_at = NULL`, '23514'],
          [`erased_at = now()`, '23514'],
          [`holder_token_hash = 'new'`, '23514'],
          [`anchor_status = 'ANCHORED'`, '23514'],
          [`updated_at = now()`, '23514'],
          [`superseded_by = NULL`, '23514'],
          [`payload = '{}'`, '42501'], // no column grant at all for the app role
        ];
        for (const [set, state] of stmts) {
          expect(await code(() => c.query(`UPDATE credentials SET ${set} WHERE id = $1`, [cred])), set).toBe(state);
        }
        // The erase function cannot re-erase or rewrite the tombstone either.
        await erasedEvent(cred).catch(() => undefined);
      });
      await rolledBack('app', async () => {
        expect(await code(() => eraseFn(cred, { x: 1 }))).toBe('23514');
      });
      await rolledBack('owner', async () => {
        for (const set of [`payload = '{}'`, `payload = payload`, `erased_at = NULL`, `status = 'ACTIVE'`, `signature = 'x'`, `holder_token_hash = 'n'`]) {
          expect(await code(() => c.query(`UPDATE credentials SET ${set} WHERE id = $1`, [cred])), set).toBe('23514');
        }
      });
    });

    it('is still undeletable, and a tombstone edited by the owner is refused (superuser must disable triggers)', async () => {
      const { cred } = await mkErased();
      await rolledBack('owner', async () => {
        expect(await code(() => c.query(`DELETE FROM credentials WHERE id = $1`, [cred]))).toBe('42501');
        expect(
          await code(() => c.query(`UPDATE credentials SET payload = jsonb_set(payload, '{dataHash}', '"x"') WHERE id = $1`, [cred])),
        ).toBe('23514');
      });
    });
  });

  describe('E17: REVOKED stays final (the existing lifecycle tests are unchanged)', () => {
    it('a REVOKED, not erased credential refuses status changes and every other change', async () => {
      const cred = await mkCred(await mkHolder(), 'REVOKED');
      await rolledBack('app', async () => {
        await c.query(`INSERT INTO credential_events (id, institution_id, credential_id, type) VALUES ($1,$2,$3,'REINSTATED')`, [uid(), inst, cred]);
        expect(await code(() => c.query(`UPDATE credentials SET status = 'ACTIVE' WHERE id = $1`, [cred]))).toBe('23514');
        expect(await code(() => c.query(`UPDATE credentials SET holder_token_hash = 'n' WHERE id = $1`, [cred]))).toBe('23514');
        expect(await code(() => c.query(`UPDATE credentials SET anchor_status = 'ANCHORED' WHERE id = $1`, [cred]))).toBe('23514');
      });
    });
  });

  describe('E18: the deferred checks (refused at COMMIT)', () => {
    it('an ERASED event for a credential whose holder is not erased in the same transaction', async () => {
      const holder = await mkHolder();
      const cred = await mkCred(holder, 'REVOKED');
      const e = await committed('app', async () => {
        await erasedEvent(cred);
        await eraseFn(cred);
      });
      expect(e).toBe('23514');
      const r = await c.query(`SELECT erased_at FROM credentials WHERE id = $1`, [cred]);
      expect(r.rows[0].erased_at).toBeNull();
    });

    it('an ERASED event without the credential being erased', async () => {
      const holder = await mkHolder();
      const cred = await mkCred(holder, 'REVOKED');
      expect(await committed('app', () => erasedEvent(cred))).toBe('23514');
    });

    it('an ERASED event with a wrong payload shape or a wrong dataHash', async () => {
      for (const payload of [{}, { dataHash: HEX }, { dataHash: 'c'.repeat(64), tombstoneSha256: HEX }, { dataHash: HEX, tombstoneSha256: 'XYZ' },
        { dataHash: HEX, tombstoneSha256: HEX, name: 'x' }, [HEX]]) {
        const holder = await mkHolder();
        const cred = await mkCred(holder, 'REVOKED');
        const e = await committed('app', async () => {
          await erasedEvent(cred, payload);
          await fullErase(holder, []);
          await eraseFn(cred);
          await eraseHolder(holder);
        });
        expect(e, JSON.stringify(payload)).toBe('23514');
      }
    });

    it('a second ERASED event for the same credential', async () => {
      const { cred } = await mkErased();
      await rolledBack('app', async () => {
        expect(await code(() => erasedEvent(cred))).toBe('23505');
      });
      await rolledBack('owner', async () => {
        expect(await code(() => erasedEvent(cred))).toBe('23505');
      });
    });

    it('an erased holder whose credential still has erased_at NULL at commit (REVOKED, ACTIVE, SUSPENDED, DRAFT)', async () => {
      for (const status of ['REVOKED', 'ACTIVE', 'SUSPENDED', 'DRAFT'] as const) {
        const holder = await mkHolder();
        const other = await mkCred(holder, 'REVOKED');
        const left = await mkCred(holder, status);
        const e = await committed('app', async () => {
          await erasedEvent(other);
          await eraseFn(other);
          await eraseHolder(holder);
        });
        expect(e, status).toBe('23514');
        const r = await c.query(`SELECT erased_at FROM credential_holders WHERE id = $1`, [holder]);
        expect(r.rows[0].erased_at, status).toBeNull();
        void left;
      }
    });

    it('an erased holder with no credentials at all can be erased', async () => {
      const holder = await mkHolder();
      expect(await committed('app', () => eraseHolder(holder))).toBeUndefined();
    });

    it('two ERASED events may share one transaction only for different credentials; one holder, two credentials commit', async () => {
      const holder = await mkHolder();
      const a = await mkCred(holder, 'REVOKED');
      const b = await mkCred(holder, 'SUPERSEDED');
      expect(await committed('app', () => fullErase(holder, [a, b]))).toBeUndefined();
    });

    it('one erase in the holder transaction cannot be used for a credential of another holder', async () => {
      const h1 = await mkHolder();
      const h2 = await mkHolder();
      const c1 = await mkCred(h1, 'REVOKED');
      const c2 = await mkCred(h2, 'REVOKED');
      const e = await committed('app', async () => {
        await erasedEvent(c1);
        await eraseFn(c1);
        await erasedEvent(c2);
        await eraseFn(c2);
        await eraseHolder(h1); // h2 is not erased: c2's ERASED event is refused at commit
      });
      expect(e).toBe('23514');
    });
  });

  describe('E19: erased holders', () => {
    it('any UPDATE of an erased holder is refused (app and owner), so it cannot be un-erased', async () => {
      const { holder } = await mkErased();
      const sets = [`erased_at = NULL`, `full_name = 'Back Again'`, `email = 'x@example.test'`, `updated_at = now()`, `archived_at = NULL`,
        `external_id = 'e'`, `photo_key = 'k'`, `group_id = NULL`, `erased_at = now()`];
      await rolledBack('app', async () => {
        for (const s of sets) {
          const state = await code(() => c.query(`UPDATE credential_holders SET ${s} WHERE id = $1`, [holder]));
          expect(['23514'], `${s} -> ${state}`).toContain(state);
        }
      });
      await rolledBack('owner', async () => {
        for (const s of sets) {
          expect(await code(() => c.query(`UPDATE credential_holders SET ${s} WHERE id = $1`, [holder])), s).toBe('23514');
        }
      });
    });

    it('inserting a credential (DRAFT or ACTIVE) for an erased holder is refused', async () => {
      const { holder } = await mkErased();
      for (const role of ['app', 'owner'] as const) {
        for (const status of ['DRAFT', 'ACTIVE']) {
          await rolledBack(role, async () => {
            const id = uid();
            const state = await code(() =>
              c.query(
                `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash,
                   issuer_kid, signature, verification_token, holder_token_hash, updated_at)
                 VALUES ($1,$2,$3,$4,$5,$6,'{}','h',$7,'s',$8,$9,now())`,
                [id, inst, holder, h.A.typeId, `N-${id.slice(-6)}`, status, h.A.kid, `vt-${id}`, `ht-${id}`],
              ),
            );
            expect(state, `${role} ${status}`).toBe('23514');
          });
        }
      }
    });

    it('a credential cannot be inserted already erased, nor a holder', async () => {
      await rolledBack('owner', async () => {
        const id = uid();
        expect(
          await code(() =>
            c.query(
              `INSERT INTO credentials (id, institution_id, holder_id, type_id, credential_number, status, payload, data_hash,
                 issuer_kid, signature, verification_token, holder_token_hash, erased_at, updated_at)
               VALUES ($1,$2,$3,$4,'N-ins','DRAFT','{}','h',$5,'s','vt-ins','ht-ins', now(), now())`,
              [id, inst, h.A.holderId, h.A.typeId, h.A.kid],
            ),
          ),
        ).toBe('23514');
        expect(
          await code(() =>
            c.query(
              `INSERT INTO credential_holders (id, institution_id, archived_at, erased_at, updated_at) VALUES ($1,$2,now(),now(),now())`,
              [uid(), inst],
            ),
          ),
        ).toBe('23514');
      });
    });

    it('CHECKs: a name is required until erased; an erasing UPDATE must clear every personal column and archive', async () => {
      const holder = await mkHolder();
      await rolledBack('app', async () => {
        expect(await code(() => c.query(`UPDATE credential_holders SET full_name = NULL WHERE id = $1`, [holder]))).toBe('23514');
        // erased_at set but the email is still there / not archived
        expect(await code(() => c.query(`UPDATE credential_holders SET full_name = NULL, external_id = NULL, photo_key = NULL,
          photo_sha256 = NULL, archived_at = now(), erased_at = now() WHERE id = $1`, [holder]))).toBe('23514');
        expect(await code(() => c.query(`UPDATE credential_holders SET full_name = NULL, external_id = NULL, email = NULL,
          photo_key = NULL, photo_sha256 = NULL, erased_at = now() WHERE id = $1`, [holder]))).toBe('23514');
        // erased_at must be the transaction time
        expect(await code(() => c.query(`UPDATE credential_holders SET full_name = NULL, external_id = NULL, email = NULL,
          photo_key = NULL, photo_sha256 = NULL, archived_at = now(), erased_at = now() + interval '1 hour' WHERE id = $1`, [holder]))).toBe('23514');
      });
    });

    it('erasure clears group_id and archives; a holder in a group can be erased', async () => {
      const holder = await mkHolder();
      await committed('owner', () => c.query(`UPDATE credential_holders SET group_id = $2 WHERE id = $1`, [holder, h.A.groupId]));
      expect(await committed('app', () => eraseHolder(holder))).toBeUndefined();
      const r = await c.query(`SELECT group_id, archived_at, erased_at FROM credential_holders WHERE id = $1`, [holder]);
      expect(r.rows[0].group_id).toBeNull();
      expect(r.rows[0].archived_at).not.toBeNull();
    });
  });

  describe('import_rows and personal data left in the database', () => {
    it('the app role can scrub import_rows.data/original/error (D7)', async () => {
      await rolledBack('app', async () => {
        const r = await c.query(
          `UPDATE import_rows SET data = '{"erased":true}', original = NULL, error = 'Holder data erased' WHERE id = $1`,
          [h.A.rowId],
        );
        expect(r.rowCount).toBe(1);
      });
    });

    it('after erasure no row of the holder or its credentials holds the sentinel name, email, external id or salt', async () => {
      const holder = await mkHolder({ name: 'Zorblax Quimby', email: 'zorblax@example.test' });
      const cred = await mkCred(holder, 'REVOKED');
      expect(await committed('app', () => fullErase(holder, [cred]))).toBeUndefined();
      const r = await c.query(
        `SELECT (SELECT count(*) FROM credential_holders t WHERE t.id = $1 AND t::text ~* 'zorblax|ext-') AS holders,
                (SELECT count(*) FROM credentials t WHERE t.id = $2 AND t::text ~* 'zorblax|sentinel-salt|attributes') AS creds,
                (SELECT count(*) FROM credential_events t WHERE t.credential_id = $2 AND t::text ~* 'zorblax|sentinel') AS events`,
        [holder, cred],
      );
      expect(r.rows[0]).toEqual({ holders: '0', creds: '0', events: '0' });
    });
  });

  describe('append-only tables are untouched by the erasure migration', () => {
    it('audit_logs, credential_events and verification_logs still refuse UPDATE and DELETE', async () => {
      await rolledBack('app', async () => {
        expect(await code(() => c.query(`UPDATE audit_logs SET action = 'x'`))).toBe('42501');
        expect(await code(() => c.query(`DELETE FROM audit_logs`))).toBe('42501');
        expect(await code(() => c.query(`UPDATE credential_events SET payload = '{}'`))).toBe('42501');
        expect(await code(() => c.query(`DELETE FROM verification_logs`))).toBe('42501');
      });
      await rolledBack('owner', async () => {
        expect(await code(() => c.query(`UPDATE credential_events SET payload = '{}'`))).toBe('42501');
        expect(await code(() => c.query(`DELETE FROM audit_logs`))).toBe('42501');
      });
    });
  });
});
