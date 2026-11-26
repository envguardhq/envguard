-- SEC-06: one fingerprint key per environment. Rows that exist now were fingerprinted with the project key (scheme 1);
-- new rows default to the environment's key (scheme 2). Edited by hand after drizzle-kit generate: DEFAULT 1 first, so
-- existing rows get 1, then the default becomes 2 (the final state that schema.ts and the snapshot describe).
ALTER TABLE "snapshots" ADD COLUMN "fingerprint_scheme" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "snapshots" ALTER COLUMN "fingerprint_scheme" SET DEFAULT 2;--> statement-breakpoint
ALTER TABLE "vault_values" ADD COLUMN "fingerprint_scheme" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_values" ALTER COLUMN "fingerprint_scheme" SET DEFAULT 2;--> statement-breakpoint
ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_fingerprint_scheme" CHECK ("snapshots"."fingerprint_scheme" in (1, 2));--> statement-breakpoint
ALTER TABLE "vault_values" ADD CONSTRAINT "vault_values_fingerprint_scheme" CHECK ("vault_values"."fingerprint_scheme" in (1, 2));--> statement-breakpoint
-- The project key was handed to every env:report principal before SEC-06; anyone holding it could derive every
-- environment key. A new random key (gen_random_uuid uses the strong random source, 2 × 122 bits) closes that.
-- Scheme-1 rows stay comparable with each other (same old key); vault values are recomputed with the new key.
UPDATE "projects" SET "fingerprint_key" = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
