CREATE TABLE IF NOT EXISTS "cycle_steps" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" text NOT NULL,
	"agent" text NOT NULL,
	"node" text NOT NULL,
	"ticket_id" text,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"error_category" text,
	"error_message" text,
	"request_id" text,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"branch" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ticket_status_history" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" text NOT NULL,
	"cycle_id" text,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"note" text
);
--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "failed_node" text;--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "error_category" text;--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "error_message" text;--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "error_request_id" text;--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "epic_closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "iteration_cycles" ADD COLUMN "lock_acquired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "cycle_id" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cycle_steps" ADD CONSTRAINT "cycle_steps_cycle_id_iteration_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."iteration_cycles"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cycle_steps" ADD CONSTRAINT "cycle_steps_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ticket_status_history" ADD CONSTRAINT "ticket_status_history_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ticket_status_history" ADD CONSTRAINT "ticket_status_history_cycle_id_iteration_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."iteration_cycles"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cycle_steps_cycle_id_idx" ON "cycle_steps" USING btree ("cycle_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ticket_status_history_ticket_id_idx" ON "ticket_status_history" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ticket_status_history_cycle_id_idx" ON "ticket_status_history" USING btree ("cycle_id");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "tickets" ADD CONSTRAINT "tickets_cycle_id_iteration_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."iteration_cycles"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_cycle_id_idx" ON "tickets" USING btree ("cycle_id");