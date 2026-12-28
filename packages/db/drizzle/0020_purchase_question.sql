CREATE TABLE "purchase_question" (
	"history_id" uuid NOT NULL,
	"bank_id" uuid NOT NULL,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"two_at" timestamp with time zone,
	CONSTRAINT "purchase_question_history_id_bank_id_pk" PRIMARY KEY("history_id","bank_id")
);
--> statement-breakpoint
ALTER TABLE "purchase_question" ADD CONSTRAINT "purchase_question_history_id_transaction_id_fk" FOREIGN KEY ("history_id") REFERENCES "public"."transaction"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_question" ADD CONSTRAINT "purchase_question_bank_id_transaction_id_fk" FOREIGN KEY ("bank_id") REFERENCES "public"."transaction"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_question_bank_idx" ON "purchase_question" USING btree ("bank_id");