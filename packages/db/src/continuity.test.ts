// T-121 (ADR 0075 D8, D9, D12): views, snapshot register, grants and key destruction.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { continuityKeyYears } from './continuity-config.js';
import { createHarness, hasDatabase, type Harness } from './testing/harness.js';

describe('continuityKeyYears', () => {
  it('defaults to 10, accepts 5 or more, refuses less and junk', () => {
    expect(continuityKeyYears({})).toBe(10);
    expect(continuityKeyYears({ CONTINUITY_KEY_YEARS: ' ' })).toBe(10);
    expect(continuityKeyYears({ CONTINUITY_KEY_YEARS: '5' })).toBe(5);
    expect(continuityKeyYears({ CONTINUITY_KEY_YEARS: '25' })).toBe(25);
    expect(() => continuityKeyYears({ CONTINUITY_KEY_YEARS: '4' })).toThrow(/at least 5/);
    expect(() => continuityKeyYears({ CONTINUITY_KEY_YEARS: '10.5' })).toThrow();
    expect(() => continuityKeyYears({ CONTINUITY_KEY_YEARS: '-10' })).toThrow();
  });
});

describe.skipIf(!hasDatabase)('continuity snapshots (needs Postgres at DATABASE_URL)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness('t121');
  }, 60000);
  afterAll(async () => {
    await h?.close();
  });

  const snap = (inst: string, reason: string, final: boolean, sha = 'a'.repeat(64)): [string, unknown[]] => [
    `INSERT INTO continuity_snapshots (id, institution_id, reason, final, as_of, snapshot_sha256, signer_kid, credential_count, storage_prefix)
     VALUES ($1,$2,$3,$4,now(),$5,'platform-k',1,'continuity/x/y/')`,
    [h.uid(), inst, reason, final, sha],
  ];
  const roles = ['igaro_worker', 'igaro_continuity'] as const;
  const asRole = <T>(role: string, inst: string | null, fn: (c: Harness['owner']) => Promise<T>) =>
    h.asWorker(inst ? { 'app.institution_id': inst } : {}, async (c) => {
      if (role !== 'igaro_worker') await c.query(`SET LOCAL ROLE ${role}`);
      return fn(c);
    });

  it('the views expose only the allow-listed columns, only for the session institution', async () => {
    for (const role of roles) {
      await asRole(role, h.A.institutionId, async (c) => {
        const r = await c.query('SELECT * FROM continuity_credential_rows');
        expect(r.rowCount).toBe(1);
        expect(Object.keys(r.rows[0]).sort()).toEqual([
          'credential_number',
          'data_hash',
          'erased',
          'expires_at',
          'institution_id',
          'issuer_key_id',
          'status',
          'status_since',
          'superseded_by_number',
        ]);
        expect(r.rows[0].credential_number).toBe(h.A.credentialNumber);
        expect(r.rows[0].status).toBe('ACTIVE');
        expect(r.rows[0].erased).toBe(false);
        expect(r.rows[0].status_since).toBeInstanceOf(Date);
        expect(r.rows[0].superseded_by_number).toBeNull();
        const k = await c.query('SELECT * FROM continuity_public_keys');
        expect(k.rowCount).toBe(1);
        expect(Object.keys(k.rows[0]).sort()).toEqual([
          'algorithm',
          'created_at',
          'institution_id',
          'kid',
          'public_key',
          'retired_at',
          'status',
        ]);
        expect(k.rows[0].institution_id).toBe(h.A.institutionId);
      });
      // No scope, no rows.
      await asRole(role, null, async (c) => {
        expect((await c.query('SELECT 1 FROM continuity_credential_rows')).rowCount).toBe(0);
        expect((await c.query('SELECT 1 FROM continuity_public_keys')).rowCount).toBe(0);
      });
    }
    // Platform-admin scope alone does not widen the views.
    await h.asWorker({ 'app.is_platform_admin': 'true' }, async (c) => {
      expect((await c.query('SELECT 1 FROM continuity_credential_rows')).rowCount).toBe(0);
    });
  });

  it('the credential view leaves out DRAFT credentials', async () => {
    const def = await h.owner.query(`SELECT pg_get_viewdef('continuity_credential_rows'::regclass) AS d`);
    expect(String(def.rows[0].d)).toMatch(/<> 'DRAFT'/);
  });

  it('igaro_continuity has no table grant on credentials, holders, keys or audit metadata', async () => {
    for (const t of ['credentials', 'credential_holders', 'institution_keys', 'sessions', 'verification_logs']) {
      await asRole('igaro_continuity', h.A.institutionId, async (c) => {
        expect(await h.code(() => c.query(`SELECT 1 FROM ${t}`))).toBe('42501');
      });
    }
    await asRole('igaro_continuity', h.A.institutionId, async (c) => {
      expect(await h.code(() => c.query('SELECT metadata FROM audit_logs'))).toBe('42501');
      expect(await h.code(() => c.query('SELECT seq, entry_hash FROM audit_logs'))).toBeUndefined();
      expect(await h.code(() => c.query('SELECT id, slug, name, status FROM institutions'))).toBeUndefined();
    });
  });

  it('allows one final snapshot per institution and unlimited drills', async () => {
    for (const role of roles) {
      const inst = h.A.institutionId;
      await asRole(role, inst, async (c) => {
        expect(await h.code(() => c.query(...snap(inst, 'DRILL', false)))).toBeUndefined();
        expect(await h.code(() => c.query(...snap(inst, 'DRILL', false)))).toBeUndefined();
      });
    }
    const inst = h.B.institutionId;
    await asRole('igaro_continuity', inst, async (c) => {
      expect(await h.code(() => c.query(...snap(inst, 'INSTITUTION_EXIT', true)))).toBeUndefined();
      // A second final one is refused (unique violation), whatever its reason.
      expect(await h.code(() => c.query(...snap(inst, 'PLATFORM_SHUTDOWN', true)))).toBe('23505');
    });
  });

  it('only igaro_continuity may write a FINAL row (review M1); igaro_worker may only write drills', async () => {
    await asRole('igaro_worker', h.A.institutionId, async (c) => {
      expect(await h.code(() => c.query(...snap(h.A.institutionId, 'INSTITUTION_EXIT', true)))).toBe('42501');
      expect(await h.code(() => c.query(...snap(h.A.institutionId, 'PLATFORM_SHUTDOWN', true)))).toBe('42501');
    });
  });

  it('refuses inconsistent final/reason, bad hashes, another tenant, update, delete', async () => {
    const A = h.A.institutionId;
    await asRole('igaro_continuity', A, async (c) => {
      expect(await h.code(() => c.query(...snap(A, 'DRILL', true)))).toBe('23514');
    });
    await asRole('igaro_worker', A, async (c) => {
      expect(await h.code(() => c.query(...snap(A, 'INSTITUTION_EXIT', false)))).toBe('23514');
      expect(await h.code(() => c.query(...snap(A, 'DRILL', false, 'XYZ')))).toBe('23514');
      expect(await h.code(() => c.query(...snap(h.B.institutionId, 'DRILL', false)))).toBe('42501');
      await c.query(...snap(A, 'DRILL', false));
      expect(await h.code(() => c.query(`UPDATE continuity_snapshots SET final = true`))).toBe('42501');
      expect(await h.code(() => c.query(`DELETE FROM continuity_snapshots`))).toBe('42501');
    });
    // Even the table owner cannot change or delete a row (trigger).
    await h.asOwner(async (c) => {
      await c.query(...snap(A, 'DRILL', false));
      expect(await h.code(() => c.query(`UPDATE continuity_snapshots SET credential_count = 9`))).toBeDefined();
      expect(await h.code(() => c.query(`DELETE FROM continuity_snapshots`))).toBeDefined();
    });
  });

  it('igaro_app reads only its own snapshots and cannot write', async () => {
    await h.asTenant(h.A.institutionId, async (c) => {
      expect((await c.query(`SELECT 1 FROM continuity_snapshots WHERE institution_id <> $1`, [h.A.institutionId])).rowCount).toBe(0);
      expect(await h.code(() => c.query(...snap(h.A.institutionId, 'DRILL', false)))).toBe('42501');
    });
  });

  describe('key destruction', () => {
    const destroy = (c: Harness['owner'], inst: string) =>
      c.query(`SELECT igaro_destroy_institution_keys($1) AS kids`, [inst]);

    it('is refused without a final snapshot and while a key is ACTIVE; then keeps public data', async () => {
      const A = h.A.institutionId;
      await h.asOwner(async (c) => {
        expect(await h.code(() => destroy(c, A))).toBe('23514');
        // A DRILL does not count.
        await c.query(...snap(A, 'DRILL', false));
        expect(await h.code(() => destroy(c, A))).toBe('23514');
        await c.query(...snap(A, 'INSTITUTION_EXIT', true));
        // The key is still ACTIVE.
        expect(await h.code(() => destroy(c, A))).toBe('23514');
        await c.query(`UPDATE institution_keys SET status = 'RETIRED', retired_at = now() WHERE institution_id = $1`, [A]);
        const r = await destroy(c, A);
        expect(r.rows[0].kids).toEqual([h.A.kid]);
        const k = await c.query(
          `SELECT kid, public_key, status, encrypted_private_key FROM institution_keys WHERE institution_id = $1`,
          [A],
        );
        expect(k.rows[0].encrypted_private_key).toBeNull();
        expect(k.rows[0].kid).toBe(h.A.kid);
        expect(k.rows[0].public_key).toBeTruthy();
        expect(k.rows[0].status).toBe('RETIRED');
        // Idempotent.
        expect((await destroy(c, A)).rows[0].kids).toEqual([]);
        const o = await c.query(`SELECT encrypted_private_key FROM institution_keys WHERE institution_id = $1`, [
          h.B.institutionId,
        ]);
        expect(o.rows[0].encrypted_private_key).not.toBeNull();
      });
    });

    it('nulling or changing key material outside the function is refused', async () => {
      await h.asOwner(async (c) => {
        expect(await h.code(() => c.query(`UPDATE institution_keys SET encrypted_private_key = NULL`))).toBe('23514');
        expect(await h.code(() => c.query(`UPDATE institution_keys SET encrypted_private_key = 'x'`))).toBe('23514');
      });
    });

    it('the setting alone is not enough: igaro_app cannot null a key envelope, and no ACTIVE key is ever nulled', async () => {
      await h.asTenant(h.A.institutionId, async (c) => {
        await c.query(`SELECT set_config('igaro.key_destruction','on',true)`);
        expect(await h.code(() => c.query(`UPDATE institution_keys SET encrypted_private_key = NULL`))).toBe('42501');
      });
      await h.asOwner(async (c) => {
        // Final snapshot exists, setting is on, but the key is ACTIVE: the trigger refuses.
        await c.query(...snap(h.A.institutionId, 'INSTITUTION_EXIT', true));
        await c.query(`SELECT set_config('igaro.key_destruction','on',true)`);
        expect(await h.code(() => c.query(`UPDATE institution_keys SET encrypted_private_key = NULL`))).toBe('23514');
      });
      await h.asOwner(async (c) => {
        // No final snapshot, setting is on, key retired: still refused.
        await c.query(`UPDATE institution_keys SET status = 'RETIRED', retired_at = now()`);
        await c.query(`SELECT set_config('igaro.key_destruction','on',true)`);
        expect(await h.code(() => c.query(`UPDATE institution_keys SET encrypted_private_key = NULL`))).toBe('23514');
      });
    });

    it('a new key cannot be inserted without its envelope', async () => {
      await h.asTenant(h.A.institutionId, async (c) => {
        expect(
          await h.code(() =>
            c.query(
              `INSERT INTO institution_keys (id, institution_id, kid, public_key, encrypted_private_key, status)
               VALUES ($1,$2,'kid-null','pk',NULL,'ACTIVE')`,
              [h.uid(), h.A.institutionId],
            ),
          ),
        ).toBe('23514');
      });
    });

    it('is not executable by igaro_app, igaro_worker or igaro_continuity', async () => {
      await h.asTenant(h.A.institutionId, async (c) => {
        expect(await h.code(() => destroy(c, h.A.institutionId))).toBe('42501');
      });
      for (const role of roles) {
        await asRole(role, h.A.institutionId, async (c) => {
          expect(await h.code(() => destroy(c, h.A.institutionId))).toBe('42501');
        });
      }
    });
  });
});
