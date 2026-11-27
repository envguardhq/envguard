CREATE TABLE "approval_requests" (
	"organization_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"project_id" uuid,
	"env" text,
	"target" text,
	"payload_sealed" text,
	"payload" jsonb,
	"fingerprint" text,
	"reason" text,
	"requested_by_user_id" uuid,
	"requested_by_token_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by_user_id" uuid,
	"decided_at" timestamp with time zone,
	"valid_until" timestamp with time zone,
	"break_glass" boolean DEFAULT false NOT NULL,
	CONSTRAINT "approval_requests_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "approval_requests_kind" CHECK ("approval_requests"."kind" in ('vault.write', 'release', 'settings')),
	CONSTRAINT "approval_requests_status" CHECK ("approval_requests"."status" in ('pending', 'approved', 'rejected', 'cancelled', 'executed'))
);
--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action";--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "approval_envs" text[];--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_organization_id_project_id_projects_organization_id_id_fk" FOREIGN KEY ("organization_id","project_id") REFERENCES "public"."projects"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_requests_org_status" ON "approval_requests" USING btree ("organization_id","status","created_at");--> statement-breakpoint
CREATE INDEX "approval_requests_release" ON "approval_requests" USING btree ("organization_id","project_id","env","target");--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action" CHECK (action in ('publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke', 'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'user.create', 'user.update', 'project.create', 'snapshot', 'fingerprint_key.read', 'env.reveal', 'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'send.create', 'send.open', 'send.revoke', 'grant.set', 'grant.remove', 'sso.provider.set', 'sso.provider.remove', 'sso.enforce', 'sso.link', 'approval.request', 'approval.approve', 'approval.reject', 'approval.cancel', 'approval.break_glass', 'approval.settings'));