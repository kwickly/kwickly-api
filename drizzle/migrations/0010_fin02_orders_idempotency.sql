ALTER TABLE "orders" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "idempotency_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_orders_tenant_idempotency" ON "orders" USING btree ("tenant_id","idempotency_key") WHERE "orders"."idempotency_key" IS NOT NULL;