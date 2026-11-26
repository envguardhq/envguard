CREATE TABLE "vault_config" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"backup_method" text NOT NULL,
	"key_check" text NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	"last_recovery_test_at" timestamp with time zone,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vault_config_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "vault_config_backup_method" CHECK ("vault_config"."backup_method" in ('bundle', 'shamir', 'kms')),
	CONSTRAINT "vault_config_key_check" CHECK ("vault_config"."key_check" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "vault_keys" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"wrapped_key" text NOT NULL,
	"nonce" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vault_keys_organization_id_id_pk" PRIMARY KEY("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "vault_values" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"env" text NOT NULL,
	"path" text NOT NULL,
	"version" integer NOT NULL,
	"ciphertext" text NOT NULL,
	"nonce" text NOT NULL,
	"key_version" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vault_values_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "vault_values_path" CHECK ("vault_values"."path" ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$'),
	CONSTRAINT "vault_values_env" CHECK ("vault_values"."env" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "vault_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "vault_config" ADD CONSTRAINT "vault_config_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vault_keys" ADD CONSTRAINT "vault_keys_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vault_values" ADD CONSTRAINT "vault_values_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vault_config_org" ON "vault_config" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vault_keys_org_project_version" ON "vault_keys" USING btree ("organization_id","project_id","key_version");--> statement-breakpoint
CREATE UNIQUE INDEX "vault_values_org_project_env_path_version" ON "vault_values" USING btree ("organization_id","project_id","env","path","version");