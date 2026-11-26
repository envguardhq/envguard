CREATE TABLE "snapshots" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"env" text NOT NULL,
	"version" text,
	"items" jsonb NOT NULL,
	"host" text,
	"reported_by_token_id" uuid,
	"reported_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "snapshots_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "snapshots_env" CHECK ("snapshots"."env" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "snapshots" ADD CONSTRAINT "snapshots_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "snapshots_org_project_env_time" ON "snapshots" USING btree ("organization_id","project_id","env","created_at");