import { useState } from "react";
import { errorMessage } from "../lib/api";
import { PROVIDERS, signIn } from "../lib/auth";
import { Button, ErrorText } from "./ui";

export function SignInButtons({ callbackURL = "/dashboard" }: { callbackURL?: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {PROVIDERS.map((p) => (
          <Button
            key={p.id}
            variant="secondary"
            data-testid={`sign-in-${p.id}`}
            onClick={() => signIn(p.id, callbackURL).catch((e: unknown) => setError(errorMessage(e)))}
          >
            Sign in with {p.label}
          </Button>
        ))}
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
