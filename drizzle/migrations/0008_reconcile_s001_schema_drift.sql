CREATE TYPE "public"."dietary_type" AS ENUM('PURE_VEG', 'VEG_AND_NON_VEG', 'VEGAN', 'CUSTOM');--> statement-breakpoint
ALTER TABLE "tenant_brandings" ALTER COLUMN "brand_color" SET DEFAULT '#EE3B2B';--> statement-breakpoint
ALTER TABLE "in_app_ads" ADD COLUMN "image_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN "timezone" text DEFAULT 'Asia/Kolkata' NOT NULL;--> statement-breakpoint
ALTER TABLE "combos" ADD COLUMN "image_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "tenant_brandings" ADD COLUMN "brand_color_secondary" text;--> statement-breakpoint
ALTER TABLE "tenant_brandings" ADD COLUMN "border_radius" text DEFAULT '0.5rem' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenant_brandings" ADD COLUMN "logo_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "tenant_brandings" ADD COLUMN "logo_dark_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "tenant_brandings" ADD COLUMN "favicon_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "dietary_type" "dietary_type" DEFAULT 'VEG_AND_NON_VEG' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "job_title" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "timezone" text DEFAULT 'UTC';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "bio" text;--> statement-breakpoint
ALTER TABLE "menu_categories" ADD COLUMN "image_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "menu_items" ADD COLUMN "image_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN "started_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN "ended_at" timestamp;--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN "created_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN "updated_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
UPDATE "table_sessions" SET "started_at" = "opened_at", "ended_at" = "closed_at";--> statement-breakpoint
ALTER TABLE "table_sessions" DROP COLUMN "opened_at";--> statement-breakpoint
ALTER TABLE "table_sessions" DROP COLUMN "closed_at";