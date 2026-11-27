CREATE TABLE "audit_exports" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret_sealed" text NOT NULL,
	"header_name" text,
	"header_value_sealed" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"cursor_at" timestamp with time zone NOT NULL,
	"cursor_id" uuid,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"failures" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_exports_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "audit_exports_url_https" CHECK ("audit_exports"."url" ~ '^https://'),
	CONSTRAINT "audit_exports_header_name" CHECK ("audit_exports"."header_name" ~ '^[A-Za-z0-9-]{1,64}$')
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action";--> statement-breakpoint
ALTER TABLE "audit_exports" ADD CONSTRAINT "audit_exports_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action" CHECK (action in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke', 'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'user.create', 'user.update', 'project.create', 'snapshot', 'fingerprint_key.read', 'env.reveal', 'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'send.create', 'send.open', 'send.revoke', 'grant.set', 'grant.remove', 'sso.provider.set', 'sso.provider.remove', 'sso.enforce', 'sso.link', 'approval.request', 'approval.approve', 'approval.reject', 'approval.cancel', 'approval.break_glass', 'approval.settings', 'audit_export.set', 'audit_export.remove'));