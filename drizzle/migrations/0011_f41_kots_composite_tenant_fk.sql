ALTER TABLE "branches" ADD CONSTRAINT "unq_branches_id_tenant" UNIQUE("id","tenant_id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "unq_orders_id_tenant" UNIQUE("id","tenant_id");--> statement-breakpoint
ALTER TABLE "kots" ADD CONSTRAINT "fk_kots_branch_tenant" FOREIGN KEY ("branch_id","tenant_id") REFERENCES "public"."branches"("id","tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kots" ADD CONSTRAINT "fk_kots_order_tenant" FOREIGN KEY ("order_id","tenant_id") REFERENCES "public"."orders"("id","tenant_id") ON DELETE no action ON UPDATE no action;
