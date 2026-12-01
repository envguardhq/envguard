CREATE UNIQUE INDEX "projects_org_customer_slug" ON "projects" USING btree ("organization_id",coalesce("customer_id", '00000000-0000-0000-0000-000000000000'::uuid),"slug");--> statement-breakpoint
DROP INDEX "projects_org_slug";
