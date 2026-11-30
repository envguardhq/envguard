CREATE TABLE "customers" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customers_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "customers_slug" CHECK ("customers"."slug" ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_role";--> statement-breakpoint
DROP INDEX "role_grants_scope";--> statement-breakpoint
ALTER TABLE "role_grants" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "customer_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "customer_id" uuid;--> statement-breakpoint
ALTER TABLE "role_grants" ADD COLUMN "customer_id" uuid;--> statement-breakpoint
ALTER TABLE "role_grants" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "role_grants" ADD COLUMN "provider_id" uuid;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customers_org_slug" ON "customers" USING btree ("organization_id","slug");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_organization_id_customer_id_customers_organization_id_id_fk" FOREIGN KEY ("organization_id","customer_id") REFERENCES "public"."customers"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_organization_id_customer_id_customers_organization_id_id_fk" FOREIGN KEY ("organization_id","customer_id") REFERENCES "public"."customers"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "projects_org_customer" ON "projects" USING btree ("organization_id","customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "role_grants_scope" ON "role_grants" USING btree ("organization_id","user_id","source",coalesce("provider_id", '00000000-0000-0000-0000-000000000000'),coalesce("project_id", "customer_id"),coalesce("env", ''));--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action" CHECK (action in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke', 'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'user.create', 'user.update', 'project.create', 'snapshot', 'fingerprint_key.read', 'env.reveal', 'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'send.create', 'send.open', 'send.revoke', 'grant.set', 'grant.remove', 'sso.provider.set', 'sso.provider.remove', 'sso.enforce', 'sso.link', 'approval.request', 'approval.approve', 'approval.reject', 'approval.cancel', 'approval.break_glass', 'approval.settings', 'audit_export.set', 'audit_export.remove', 'scim.token.create', 'scim.token.revoke', 'scim.user.create', 'scim.user.update', 'scim.user.disable', 'license.set', 'customer.create', 'customer.update', 'customer.delete', 'project.update'));--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_target" CHECK (("role_grants"."project_id" is null) <> ("role_grants"."customer_id" is null));--> statement-breakpoint
ALTER TABLE "role_grants" ADD CONSTRAINT "role_grants_source" CHECK ("role_grants"."source" in ('manual', 'sso') and ("role_grants"."source" = 'sso') = ("role_grants"."provider_id" is not null));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_role" CHECK ("users"."role" in ('admin', 'maintainer', 'operator', 'viewer', 'none'));