CREATE TABLE `abuse_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`trace_id` text NOT NULL,
	`reporter_ip_hash` text NOT NULL,
	`reason` text NOT NULL,
	`details` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`resolved_by` text,
	`created_at` integer NOT NULL,
	`resolved_at` integer
);
--> statement-breakpoint
CREATE INDEX `idx_abuse_reports_status` ON `abuse_reports` (`status`,"created_at" DESC);--> statement-breakpoint
CREATE TABLE `api_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`token_hint` text NOT NULL,
	`scopes_json` text NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_tokens_token_hash_unique` ON `api_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `idx_api_tokens_user` ON `api_tokens` (`user_id`,"created_at" DESC);--> statement-breakpoint
CREATE TABLE `blocked_hashes` (
	`sha256` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`reported_trace_id` text,
	`blocked_by` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `daily_upload_counters` (
	`actor_key` text NOT NULL,
	`utc_day` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`actor_key`, `utc_day`)
);
--> statement-breakpoint
CREATE TABLE `entitlements` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`source` text NOT NULL,
	`tier` text NOT NULL,
	`external_id` text,
	`status` text NOT NULL,
	`current_period_end` integer,
	`last_verified_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_entitlements_user` ON `entitlements` (`user_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_entitlements_source_verified` ON `entitlements` (`source`,`status`,`last_verified_at`);--> statement-breakpoint
CREATE INDEX `idx_entitlements_period_end` ON `entitlements` (`current_period_end`) WHERE "entitlements"."status" = 'active' AND "entitlements"."current_period_end" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `entitlements_source_external_id_unique` ON `entitlements` (`source`,`external_id`);--> statement-breakpoint
CREATE TABLE `hourly_report_counters` (
	`ip_prefix_hash` text NOT NULL,
	`utc_hour` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`ip_prefix_hash`, `utc_hour`)
);
--> statement-breakpoint
CREATE TABLE `moderation_audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`admin_id` text NOT NULL,
	`action` text NOT NULL,
	`target_id` text NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_mod_audit_created` ON `moderation_audit_log` ("created_at" DESC);--> statement-breakpoint
CREATE TABLE `system_config` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `traces` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text,
	`actor_key` text NOT NULL,
	`r2_key` text NOT NULL,
	`state` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`tags_json` text DEFAULT '[]' NOT NULL,
	`visibility` text NOT NULL,
	`share_token` text,
	`anon_delete_hash` text,
	`compressed_bytes` integer NOT NULL,
	`raw_bytes` integer,
	`sha256` text NOT NULL,
	`has_source_code` integer DEFAULT 0 NOT NULL,
	`is_scrubbed` integer DEFAULT 0 NOT NULL,
	`summary_json` text DEFAULT '{}' NOT NULL,
	`expires_at` integer NOT NULL,
	`quarantined_at` integer,
	`quarantine_reason` text,
	`deleted_at` integer,
	`r2_purged_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "traces_compressed_bytes_check" CHECK("traces"."compressed_bytes" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `traces_r2_key_unique` ON `traces` (`r2_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `traces_share_token_unique` ON `traces` (`share_token`);--> statement-breakpoint
CREATE INDEX `idx_traces_owner_active` ON `traces` (`owner_id`,`visibility`,"created_at" DESC) WHERE "traces"."state" = 'active';--> statement-breakpoint
CREATE INDEX `idx_traces_owner_quota` ON `traces` (`owner_id`,`state`) WHERE "traces"."state" IN ('pending', 'active');--> statement-breakpoint
CREATE INDEX `idx_traces_actor_pending` ON `traces` (`actor_key`) WHERE "traces"."state" = 'pending';--> statement-breakpoint
CREATE INDEX `idx_traces_pending_stale` ON `traces` (`created_at`) WHERE "traces"."state" = 'pending';--> statement-breakpoint
CREATE INDEX `idx_traces_expires_active` ON `traces` (`expires_at`) WHERE "traces"."state" = 'active';--> statement-breakpoint
CREATE INDEX `idx_traces_pending_purge` ON `traces` (`deleted_at`) WHERE "traces"."state" = 'deleted' AND "traces"."r2_purged_at" IS NULL;--> statement-breakpoint
CREATE INDEX `idx_traces_purged_old` ON `traces` (`r2_purged_at`) WHERE "traces"."state" = 'deleted' AND "traces"."r2_purged_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_traces_sha256` ON `traces` (`sha256`);--> statement-breakpoint
CREATE TABLE `user_profiles` (
	`user_id` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`tier` text DEFAULT 'free' NOT NULL,
	`quota_used_bytes` integer DEFAULT 0 NOT NULL,
	`quota_trace_count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "user_profiles_quota_used_bytes_check" CHECK("user_profiles"."quota_used_bytes" >= 0),
	CONSTRAINT "user_profiles_quota_trace_count_check" CHECK("user_profiles"."quota_trace_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`account_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `accounts_provider_id_account_id_unique` ON `accounts` (`provider_id`,`account_id`);--> statement-breakpoint
CREATE INDEX `idx_accounts_user_id` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `device_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`device_code` text NOT NULL,
	`user_code` text NOT NULL,
	`user_id` text,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	`last_polled_at` integer,
	`polling_interval` integer,
	`client_id` text,
	`scope` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_codes_device_code_unique` ON `device_codes` (`device_code`);--> statement-breakpoint
CREATE UNIQUE INDEX `device_codes_user_code_unique` ON `device_codes` (`user_code`);--> statement-breakpoint
CREATE INDEX `idx_device_codes_expires_at` ON `device_codes` (`expires_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token` text NOT NULL,
	`expires_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_unique` ON `sessions` (`token`);--> statement-breakpoint
CREATE INDEX `idx_sessions_user_id` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE TABLE `verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_verifications_identifier` ON `verifications` (`identifier`);