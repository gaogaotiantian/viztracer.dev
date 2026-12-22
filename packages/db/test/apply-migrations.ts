import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs before each test file (fresh storage per file): apply the real migrations to the Miniflare D1 binding.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
