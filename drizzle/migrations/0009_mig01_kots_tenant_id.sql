ALTER TABLE "kots" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
UPDATE "kots" SET "tenant_id" = "orders"."tenant_id" FROM "orders" WHERE "kots"."order_id" = "orders"."id" AND "kots"."tenant_id" IS NULL;--> statement-breakpoint
ALTER TABLE "kots" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "kots" ADD CONSTRAINT "kots_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_kots_tenant_id" ON "kots" USING btree ("tenant_id");