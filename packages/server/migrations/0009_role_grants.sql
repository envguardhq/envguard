CREATE TABLE "role_grants" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"env" text,
	"role" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_grants_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "role_grants_role" CHECK ("role_grants"."role" in ('maintainer', 'operator', 'viewer')),
	CONSTRAINT "role_grants_env" CHECK ("role_grants"."env" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action";--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_organization_id_user_id_users_organization_id_id_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."users"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "role_grants_scope" ON "role_grants" USING btree ("organization_id","user_id","project_id",coalesce("env", ''));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action" CHECK (action in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke', 'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'user.create', 'user.update', 'project.create', 'snapshot', 'fingerprint_key.read', 'env.reveal', 'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'send.create', 'send.open', 'send.revoke', 'grant.set', 'grant.remove'));