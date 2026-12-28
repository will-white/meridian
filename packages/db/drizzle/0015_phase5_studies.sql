CREATE TABLE "plan_study" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scenario_id" uuid NOT NULL,
	"scenario_name" text NOT NULL,
	"job_id" uuid,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"input" jsonb NOT NULL,
	"study_hash" text NOT NULL,
	"seed" bigint NOT NULL,
	"data_version" text NOT NULL,
	"engine_version" text,
	"baseline_as_of" date NOT NULL,
	"profile_revision" integer NOT NULL,
	"scenario_revision" integer NOT NULL,
	"paths_total" integer DEFAULT 0 NOT NULL,
	"paths_done" integer DEFAULT 0 NOT NULL,
	"stage" text,
	"progress_at" timestamp with time zone,
	"result" jsonb,
	"error_code" text,
	"error_message" text,
	"duration_ms" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "plan_study_kind_check" CHECK ("kind" IN ('withdrawal_order', 'roth_conversion', 'claiming', 'safe_spending', 'earliest_retirement', 'sensitivity')),
	CONSTRAINT "plan_study_status_check" CHECK ("status" IN ('queued', 'running', 'done', 'failed', 'cancelled')),
	CONSTRAINT "plan_study_seed_check" CHECK ("seed" >= 0 AND "seed" <= 4294967295),
	CONSTRAINT "plan_study_paths_check" CHECK ("paths_total" >= 0 AND "paths_done" >= 0),
	CONSTRAINT "plan_study_input_object" CHECK (jsonb_typeof("input") = 'object'),
	CONSTRAINT "plan_study_result_object" CHECK ("result" IS NULL OR jsonb_typeof("result") = 'object'),
	CONSTRAINT "plan_study_hash_shape" CHECK ("study_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "plan_study_error_message_length" CHECK ("error_message" IS NULL OR char_length("error_message") <= 500),
	CONSTRAINT "plan_study_done_shape" CHECK ("status" <> 'done' OR ("result" IS NOT NULL AND "engine_version" IS NOT NULL AND "finished_at" IS NOT NULL)),
	CONSTRAINT "plan_study_failed_shape" CHECK ("status" <> 'failed' OR "error_code" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "sim_run_series" DROP CONSTRAINT "sim_run_series_kind_check";--> statement-breakpoint
ALTER TABLE "sim_run_series" DROP CONSTRAINT "sim_run_series_shape";--> statement-breakpoint
ALTER TABLE "plan_study" ADD CONSTRAINT "plan_study_scenario_id_scenario_id_fk" FOREIGN KEY ("scenario_id") REFERENCES "public"."scenario"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_study" ADD CONSTRAINT "plan_study_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_study" ADD CONSTRAINT "plan_study_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plan_study_scenario_idx" ON "plan_study" USING btree ("scenario_id","kind","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "plan_study_hash_idx" ON "plan_study" USING btree ("study_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "plan_study_active_idx" ON "plan_study" USING btree ((true)) WHERE "status" IN ('queued', 'running');--> statement-breakpoint
ALTER TABLE "sim_run_series" ADD CONSTRAINT "sim_run_series_kind_check" CHECK ("kind" IN ('ending_real_cents', 'depletion_year', 'lifetime_tax_real_cents', 'lifetime_spending_real_cents', 'lifetime_charges_real_cents', 'ending_deferred_real_cents'));--> statement-breakpoint
ALTER TABLE "sim_run_series" ADD CONSTRAINT "sim_run_series_shape" CHECK (("kind" IN ('ending_real_cents', 'lifetime_tax_real_cents', 'lifetime_spending_real_cents', 'lifetime_charges_real_cents', 'ending_deferred_real_cents') AND "encoding" = 'i64le' AND octet_length("data") = 8 * "count") OR ("kind" = 'depletion_year' AND "encoding" = 'i16le' AND octet_length("data") = 2 * "count"));