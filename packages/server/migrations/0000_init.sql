CREATE TABLE "audit_events" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" uuid,
	"action" text NOT NULL,
	"target_id" uuid,
	"project_id" uuid,
	"env" text,
	"key" text,
	"from_version" text,
	"to_version" text,
	"host" text,
	CONSTRAINT "audit_events_organization_id_occurred_at_id_pk" PRIMARY KEY("organization_id","occurred_at","id"),
	CONSTRAINT "audit_events_actor_type" CHECK ("audit_events"."actor_type" in ('user', 'token', 'system')),
	CONSTRAINT "audit_events_action" CHECK ("audit_events"."action" in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke'))
) PARTITION BY RANGE ("occurred_at"); -- hand-written: drizzle-kit cannot express partitioning; monthly partitions come from src/db/audit-partitions.ts
--> statement-breakpoint
CREATE TABLE "manifests" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"version" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"sha256" text NOT NULL,
	"git_sha" text,
	"published_by_token_id" uuid,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manifests_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"fingerprint_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "projects_slug" CHECK ("projects"."slug" ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
	CONSTRAINT "projects_fingerprint_key" CHECK ("projects"."fingerprint_key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"project_id" uuid,
	"env" text,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tokens_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "tokens_type" CHECK ("tokens"."type" in ('pat', 'deploy')),
	CONSTRAINT "tokens_scopes" CHECK ("tokens"."scopes" <@ array['manifest:publish', 'manifest:read', 'env:report', 'env:read', 'audit:read']::text[]),
	CONSTRAINT "tokens_deploy_project" CHECK ("tokens"."type" <> 'deploy' or "tokens"."project_id" is not null),
	CONSTRAINT "tokens_hash_hex" CHECK ("tokens"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "manifests" ADD CONSTRAINT "manifests_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_org_project_time" ON "audit_events" USING btree ("organization_id","project_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "manifests_org_project_version" ON "manifests" USING btree ("organization_id","project_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_org_slug" ON "projects" USING btree ("organization_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "tokens_hash" ON "tokens" USING btree ("token_hash");