// Step 16: ask the person before anything destructive or irreversible.
//
// The server keeps nothing between calls (stateless), so the question's
// context travels to the client and back in `requestState`, which the client
// can read and could change. So we SEAL it: the MCP SDK's
// createRequestStateCodec signs it with an HMAC key (a Worker secret), adds an
// expiry, and checks both in constant time when it comes back.
//
// The codec only binds what WE give it. What we put in:
//   - bind():  the company and the user (from the verified token), so a state
//              from another user or company is refused by the SDK itself;
//   - payload: the tool name and a hash of the exact arguments, which we
//              compare ourselves, so a "yes" to one call can't run another.
// The payload is signed, not encrypted: never put a secret or personal data in it.
//
// Two ways to confirm:
//   1. Elicitation (form mode), for clients that declare it: the tool returns
//      input_required with a form and the sealed state; the client asks the
//      person, then retries with their answer and the state.
//   2. A two-call fallback, for clients without elicitation: the first call
//      returns what will happen plus a sealed `confirmation` value; the second
//      call must send it back, unchanged, within five minutes.
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";

export const CONFIRM_TTL_SECONDS = 5 * 60;
const FORM_KEY = "confirm";

// Every destructive tool takes this optional field, used only by the fallback.
export const confirmationField = z
  .string()
  .max(2_000)
  .optional()
  .describe(
    "Leave this out on the first call. If the first call answered that confirmation is needed, show the user what will happen, " +
      "and only if they agree, call again with exactly the same arguments plus this value.",
  );

// What the sealed state carries. Readable by the client, so no secrets here.
export interface ConfirmPayload {
  tool: string;
  args: string; // SHA-256 of the arguments, without `confirmation`
}

// One codec per request, bound to the caller. The key must be at least 32
// bytes (the SDK refuses shorter ones).
export function confirmCodec(key: string, tenant: Pick<TenantContext, "orgId" | "userId">): RequestStateCodec<ConfirmPayload> {
  return createRequestStateCodec<ConfirmPayload>({
    key,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    // A NUL byte between the parts, so "ab"+"c" can't match "a"+"bc".
    bind: () => `confirm\0${tenant.orgId}\0${tenant.userId}`,
  });
}

// Same arguments, same hash, whatever order the keys came in.
export async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const { confirmation: _ignored, ...rest } = args;
  const canonical = JSON.stringify(sortKeys(rest));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

type Envelope = Partial<Record<typeof CLIENT_CAPABILITIES_META_KEY, { elicitation?: { form?: unknown } & Record<string, unknown> }>> | undefined;
export function clientSupportsElicitation(envelope: unknown): boolean {
  const elicitation = (envelope as Envelope)?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
  // An empty `elicitation: {}` means form mode (the spec's default).
  return Boolean(elicitation);
}

export interface ConfirmSpec {
  tool: string;
  args: Record<string, unknown>;
  // What will happen, in plain words, shown to the person.
  summary: string;
  // What the person must type to confirm (an email, an id, or a word).
  typeToConfirm: string;
  // Step 20: the closing line. The default suits a destructive change; a
  // call that only costs something says what it costs instead.
  closing?: string;
}

// The form: one text field. Never ask for a password, token or card here.
const formSchema = z.object({
  typed: z.string().max(300).describe("Type the value shown in the message to confirm."),
});

export type ConfirmOutcome = { ok: true } | { ok: false; result: CallToolResult | InputRequiredResult };

const refused = (text: string): ConfirmOutcome => ({ ok: false, result: { content: [{ type: "text", text }], isError: true } });

const REFUSED_STATE =
  "That confirmation doesn't match this call (it was for other arguments, another tool, or has expired), so nothing was changed. " +
  "Call the tool again without `confirmation` to start a fresh confirmation.";

// Returns { ok: true } only when the person has confirmed THIS call.
// Otherwise returns what the tool should send back (a question, or a refusal).
export async function confirmFirst(codec: RequestStateCodec<ConfirmPayload>, ctx: ServerContext, spec: ConfirmSpec): Promise<ConfirmOutcome> {
  const args = await hashArgs(spec.args);
  const message =
    `${spec.summary}\n\n${spec.closing ?? "This can't be undone."} To confirm, type exactly: ${spec.typeToConfirm}`;

  // ---- 1. Elicitation (form mode).
  if (clientSupportsElicitation(ctx.mcpReq.envelope)) {
    // The SDK's requestState.verify hook has already checked the seal, the
    // expiry and the user/company binding before we get here; a bad state
    // never reaches this handler.
    const state = ctx.mcpReq.requestState<ConfirmPayload>();
    if (state === undefined || typeof state === "string") {
      return {
        ok: false,
        result: inputRequired({
          inputRequests: { [FORM_KEY]: inputRequired.elicit({ mode: "form", message, requestedSchema: formSchema }) },
          requestState: await codec.mint({ tool: spec.tool, args }, ctx),
        }),
      };
    }
    if (state.tool !== spec.tool || state.args !== args) return refused(REFUSED_STATE);
    const answer = acceptedContent(ctx.mcpReq.inputResponses, FORM_KEY, formSchema);
    if (!answer) return refused("The user didn't confirm, so nothing was changed.");
    if (answer.typed.trim() !== spec.typeToConfirm) {
      return refused(`What was typed doesn't match "${spec.typeToConfirm}", so nothing was changed. Ask the user whether they still want this, then call again.`);
    }
    return { ok: true };
  }

  // ---- 2. Two-call fallback.
  const confirmation = spec.args.confirmation;
  if (typeof confirmation !== "string" || confirmation.length === 0) {
    const token = await codec.mint({ tool: spec.tool, args }, ctx);
    return {
      ok: false,
      result: {
        content: [
          {
            type: "text",
            text:
              `Confirmation needed. Nothing has been changed yet.\n\n${spec.summary}\n\n` +
              // Step 16, after the manual check: Claude once called again straight
              // away, treating the user's original request as the confirmation.
              // This client has no elicitation, so the server can't see the
              // person; the words below are all we have, so make them explicit.
              `STOP and end your turn here: show this to the user and ask them to reply "${spec.typeToConfirm}" to confirm. ` +
              `Their earlier request does not count as confirmation, and you must not confirm on their behalf. ` +
              `Only after the user replies "${spec.typeToConfirm}" in a new message, call ${spec.tool} again within ${CONFIRM_TTL_SECONDS / 60} minutes with exactly the same arguments plus confirmation: "${token}".`,
          },
        ],
        isError: true,
      },
    };
  }
  let payload: ConfirmPayload;
  try {
    payload = await codec.verify(confirmation, ctx);
  } catch {
    // Bad seal, expired, or minted for another user or company.
    return refused(REFUSED_STATE);
  }
  if (payload.tool !== spec.tool || payload.args !== args) return refused(REFUSED_STATE);
  return { ok: true };
}
