CREATE INDEX "split_transaction_idx" ON "split" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "split_category_idx" ON "split" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "transaction_tag_tag_idx" ON "transaction_tag" USING btree ("tag_id");