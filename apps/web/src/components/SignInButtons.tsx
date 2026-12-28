import { useState } from "react";
import { errorMessage } from "../lib/api";
import { PROVIDERS, signIn } from "../lib/auth";
import { GitHubIcon, GoogleIcon, MicrosoftIcon } from "./icons";
import { ErrorText } from "./ui";

const PROVIDER_ICONS = {
  github: GitHubIcon,
  google: GoogleIcon,
  microsoft: MicrosoftIcon,
};

export function SignInButtons({ callbackURL = "/dashboard" }: { callbackURL?: string }) {
  // A failed OAuth redirect returns with `?error=…`. Anyone can craft that URL, so never show its text.
  const [error, setError] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).has("error")
      ? "Sign-in didn't complete. Please try again."
      : null,
  );
  return (
    <div className="space-y-3">
      {PROVIDERS.filter((provider) => provider.id !== "microsoft").map((provider) => {
        const Icon = PROVIDER_ICONS[provider.id];
        const colors =
          provider.id === "github"
            ? "border-slate-900 bg-slate-900 text-white hover:border-slate-800 hover:bg-slate-800"
            : "border-slate-300 bg-white text-slate-800 hover:bg-slate-50";
        return (
          <button
            key={provider.id}
            type="button"
            className={`grid h-12 w-full grid-cols-[1.25rem_1fr_1.25rem] items-center gap-3 rounded-lg border px-4 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 ${colors}`}
            data-testid={`sign-in-${provider.id}`}
            onClick={() => signIn(provider.id, callbackURL).catch((e: unknown) => setError(errorMessage(e)))}
          >
            <Icon className="h-5 w-5" />
            <span>Sign in with {provider.label}</span>
          </button>
        );
      })}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
