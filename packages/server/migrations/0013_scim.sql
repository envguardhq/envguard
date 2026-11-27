CREATE TABLE "scim_tokens" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "scim_tokens_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "scim_tokens_hash_hex" CHECK ("scim_tokens"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "scim_external_id" text;--> statement-breakpoint
ALTER TABLE "scim_tokens" ADD CONSTRAINT "scim_tokens_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scim_tokens_hash" ON "scim_tokens" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action" CHECK (action in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke', 'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'user.create', 'user.update', 'project.create', 'snapshot', 'fingerprint_key.read', 'env.reveal', 'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'send.create', 'send.open', 'send.revoke', 'grant.set', 'grant.remove', 'sso.provider.set', 'sso.provider.remove', 'sso.enforce', 'sso.link', 'approval.request', 'approval.approve', 'approval.reject', 'approval.cancel', 'approval.break_glass', 'approval.settings', 'audit_export.set', 'audit_export.remove', 'scim.token.create', 'scim.token.revoke', 'scim.user.create', 'scim.user.update', 'scim.user.disable'));