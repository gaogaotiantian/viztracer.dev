import type { CreateReportRequestInput } from "@vt/contracts";
import { useState } from "react";
import { api, errorMessage } from "../lib/api";
import { TurnstileWidget } from "./TurnstileWidget";
import { Button, ErrorText, Modal } from "./ui";

const REASONS: Array<{ id: CreateReportRequestInput["reason"]; label: string }> = [
  { id: "malware", label: "Malware" },
  { id: "illegal", label: "Illegal content" },
  { id: "doxxing", label: "Personal data / doxxing" },
  { id: "copyright", label: "Copyright" },
  { id: "spam", label: "Spam" },
  { id: "other", label: "Other" },
];

export function ReportModal({ shareToken, onClose }: { shareToken: string; onClose(): void }) {
  const [reason, setReason] = useState<CreateReportRequestInput["reason"]>("other");
  const [details, setDetails] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [state, setState] = useState<"form" | "sending" | "sent">("form");
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Report abuse" onClose={onClose} testId="report-modal">
      {state === "sent" ? (
        <div className="space-y-3 text-sm">
          <p>Thanks — the report was sent to the moderators.</p>
          <div className="flex justify-end">
            <Button onClick={onClose}>Close</Button>
          </div>
        </div>
      ) : (
        <form
          className="space-y-3 text-sm"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!token) return;
            setState("sending");
            setError(null);
            try {
              await api.reportShare(shareToken, { reason, details: details.trim(), turnstileToken: token });
              setState("sent");
            } catch (err) {
              setError(errorMessage(err));
              setState("form");
              setToken(null);
            }
          }}
        >
          <label className="block">
            <span className="font-medium">Reason</span>
            <select
              value={reason}
              onChange={(e) => setReason(e.currentTarget.value as CreateReportRequestInput["reason"])}
              className="mt-1 block w-full rounded-md border border-slate-300 px-2 py-1"
            >
              {REASONS.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="font-medium">Details (optional)</span>
            <textarea
              value={details}
              maxLength={1000}
              rows={3}
              onChange={(e) => setDetails(e.currentTarget.value)}
              className="mt-1 block w-full rounded-md border border-slate-300 px-2 py-1"
            />
          </label>
          <TurnstileWidget onToken={setToken} />
          <ErrorText>{error}</ErrorText>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={!token || state === "sending"}>
              Send report
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
