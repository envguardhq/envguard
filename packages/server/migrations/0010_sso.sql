CREATE TABLE "identities" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "identities_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "sso_providers" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_sealed" text NOT NULL,
	"group_claim" text DEFAULT 'groups' NOT NULL,
	"role_map" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_role" text,
	"link_by_email" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sso_providers_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "sso_providers_slug_format" CHECK ("sso_providers"."slug" ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
	CONSTRAINT "sso_providers_issuer_https" CHECK ("sso_providers"."issuer" ~ '^https://'),
	CONSTRAINT "sso_providers_default_role" CHECK ("sso_providers"."default_role" in ('maintainer', 'operator', 'viewer'))
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action";--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "sso_enforced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "method" text DEFAULT 'password' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "identity_id" uuid;--> statement-breakpoint
ALTER TABLE "identities" ADD CONSTRAINT "identities_organization_id_user_id_users_organization_id_id_fk" FOREIGN KEY ("organization_id","user_id") REFERENCES "public"."users"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identities" ADD CONSTRAINT "identities_organization_id_provider_id_sso_providers_organization_id_id_fk" FOREIGN KEY ("organization_id","provider_id") REFERENCES "public"."sso_providers"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_providers" ADD CONSTRAINT "sso_providers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "identities_subject" ON "identities" USING btree ("organization_id","provider_id","subject");--> statement-breakpoint
CREATE INDEX "identities_user" ON "identities" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sso_providers_slug" ON "sso_providers" USING btree ("organization_id","slug");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action" CHECK (action in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke', 'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'user.create', 'user.update', 'project.create', 'snapshot', 'fingerprint_key.read', 'env.reveal', 'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'send.create', 'send.open', 'send.revoke', 'grant.set', 'grant.remove', 'sso.provider.set', 'sso.provider.remove', 'sso.enforce', 'sso.link'));--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_method" CHECK ("sessions"."method" in ('password', 'passkey', 'sso'));