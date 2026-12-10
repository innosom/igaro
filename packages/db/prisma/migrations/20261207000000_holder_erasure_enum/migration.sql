-- T-104 (ADR 0069 D3), part 1 of 2: the new event type.
-- A new enum value cannot be used in the transaction that adds it (each migration file runs in
-- one transaction), and the next migration uses it in partial-index predicates, so it is added here.
ALTER TYPE "credential_event_type" ADD VALUE IF NOT EXISTS 'ERASED';
