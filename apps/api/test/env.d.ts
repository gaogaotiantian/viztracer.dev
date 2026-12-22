import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { AppEnv } from "@vt/contracts/env";

declare global {
  namespace Cloudflare {
    interface Env extends Omit<AppEnv, "ASSETS"> {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
