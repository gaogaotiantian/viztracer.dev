import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export { createRepos, type RepoOptions, type Repos } from "./repos";
export * as schema from "./schema";
export { authSchema } from "./schema";

/** Drizzle handle over D1 with the full schema (pass `authSchema` — not this — to Better Auth's `drizzleAdapter`). */
export function createDb(d1: D1Database) {
  return drizzle(d1, { schema });
}
export type Db = ReturnType<typeof createDb>;
