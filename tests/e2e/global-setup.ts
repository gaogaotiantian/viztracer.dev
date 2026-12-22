// Starts the two-origin stack once per run; the returned function is Playwright's global teardown.
import { startStack } from "./support/stack";

export default async function globalSetup(): Promise<() => Promise<void>> {
  const stack = await startStack();
  // Workers are forked after global setup, so they inherit these values.
  process.env.VT_E2E_SESSION_COOKIE = stack.sessionCookie;
  return async () => {
    await stack.stop();
  };
}
