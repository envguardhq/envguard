CREATE TABLE "sends" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"views_left" integer NOT NULL,
	"size" integer NOT NULL,
	"private_key" boolean DEFAULT false NOT NULL,
	"password" boolean DEFAULT false NOT NULL,
	"opened_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sends_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "sends_views_left" CHECK ("sends"."views_left" between 0 and 10),
	CONSTRAINT "sends_size" CHECK ("sends"."size" > 0)
);
--> statement-breakpoint
ALTER TABLE "sends" ADD CONSTRAINT "sends_organization_id_created_by_user_id_users_organization_id_id_fk" FOREIGN KEY ("organization_id","created_by_user_id") REFERENCES "public"."users"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sends_id" ON "sends" USING btree ("id");--> statement-breakpoint
CREATE INDEX "sends_org_user_time" ON "sends" USING btree ("organization_id","created_by_user_id","created_at");