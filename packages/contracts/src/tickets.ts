import { z } from "zod";

// Ticket wire format: "v1.<kid>.<b64url(JSON)>.<b64url(MAC)>"
// MAC input: HMAC-SHA256(keyForKid(kid), UTF8("v1." + kid + "." + b64urlPayload))
export const TicketPayloadSchema = z.object({
  v: z.literal(1),
  tid: z.string().min(10).max(32),
  key: z.string().regex(/^(anon|traces)\/tr_[0-9A-Za-z_-]{10,32}\.json\.gz$/),
  act: z.enum(["view", "download"]),
  fn: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,80}$/)
    .optional(),
  exp: z.number().int().positive(), // epoch SECONDS
});
export type TicketPayload = z.infer<typeof TicketPayloadSchema>;

export interface TicketService {
  sign(payload: Omit<TicketPayload, "v">): Promise<string>;
  verify(token: string, expectedAct: "view" | "download", nowSec?: number): Promise<TicketPayload | null>;
}
