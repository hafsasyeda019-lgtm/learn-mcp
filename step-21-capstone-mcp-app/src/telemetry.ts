// Step 17: traces (book: field guide F7, "Seeing the server's spans").
//
// Cloudflare already traces every request, fetch, KV read, D1 query and
// queue send on its own (observability.traces in cloudflare.config.ts). This
// file adds OUR spans around the parts that matter to a support question:
//   mcp.tool <name>    one tool call, with the company, user and outcome
//   db.transaction     one forTenant transaction on Neon (shared or dedicated)
//   queue.send         a batch sent to a queue
//   workflow.create    a report run started
// so one trace shows where the time went, e.g. 8 of 9 seconds waiting for Neon.
//
// Background work. A queue message or a Workflow run is handled in a NEW
// invocation, with its own trace, and Workers does not carry trace context
// across a queue by itself. So the tool puts its span's ids in the message
// (TraceRef, inside the tenant envelope), and the consumer's span LINKS back
// to it: in the dashboard you can jump from the import's consumer trace to
// the tool call that started it. requestId does the same job in the logs.
//
// Never put arguments, customer names, emails or tokens in a span: like a
// log line, a span is the wrong place for personal data.
import { tracing } from "cloudflare:workers";
import { z } from "zod";

// The ids that point at one span, carried in queue messages and Workflow params.
export interface TraceRef {
  traceId: string;
  spanId: string;
}

type Attrs = Record<string, string | number | boolean | undefined>;

// Runs fn inside a span named `name`. The span ends when fn settles; if fn
// throws, the span is marked as an error first (with the error's class, not
// its message, which may hold data).
export function withSpan<T>(name: string, attrs: Attrs, fn: (span: Span) => Promise<T>, link?: TraceRef): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attrs);
    if (link) span.addLink({ context: { ...link, traceFlags: 1 }, attributes: { "link.reason": "started by" } });
    try {
      return await fn(span);
    } catch (err) {
      span.setStatus({ code: "error" });
      span.recordException({ name: err instanceof Error ? err.name : "Error", message: errorType(err) });
      throw err;
    }
  });
}

// The span that is running now, as ids to pass to background work. Undefined
// when tracing is off (all-zero ids), so a message never carries a fake link.
export function currentTrace(): TraceRef | undefined {
  const ctx = tracing.getActiveSpan()?.spanContext();
  if (!ctx || /^0+$/.test(ctx.traceId)) return undefined;
  return { traceId: ctx.traceId, spanId: ctx.spanId };
}

// A short, fixed label for how a call failed, safe to log and count:
// never the error's message, which may quote the user's input.
export type ErrorType =
  | "confirmation_required"
  | "not_confirmed"
  | "invalid_input"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "plan_limit"
  | "conflict"
  | "unavailable"
  | "tool_error"
  | "exception";

// Classifies a tool's error RESULT (isError: true) by its wording: the
// server's errors say "403 Forbidden: ...", "No order SO-1 was found",
// "... could not be saved just now", and the SDK reports bad input as
// "Input validation error". Order matters: the first match wins.
export function errorTypeOfResult(result: unknown): ErrorType | undefined {
  const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
  if (!r?.isError) return undefined;
  const text = (r.content?.find((c) => c.type === "text")?.text ?? "").toLowerCase();
  // Step 17, from the first manual pass: the two-call confirmation is not a
  // failure, it is the first half of a confirmed write (src/confirm.ts).
  if (/^confirmation needed/.test(text)) return "confirmation_required";
  if (/didn't confirm|doesn't match this call|what was typed doesn't match/.test(text)) return "not_confirmed";
  if (/^403|forbidden|only company admins|insufficient scope/.test(text)) return "forbidden";
  if (/^plan limit/.test(text)) return "plan_limit";
  if (/^429|rate limit|too many/.test(text)) return "rate_limited";
  if (/could not be .* just now|could not be reached|unavailable/.test(text)) return "unavailable";
  if (/^no .*(was |were )?found|not found|^nobody with/.test(text)) return "not_found";
  if (/at the same moment|already/.test(text)) return "conflict";
  if (/input validation|invalid|isn't valid|is not one this tool|is after|use the form|can't go out|can't be negative|changes nothing|list each product once|positive number/.test(text)) return "invalid_input";
  return "tool_error";
}

// Classifies a THROWN error by its class name only.
export function errorType(err: unknown): ErrorType {
  if (err instanceof Error && err.name === "ZodError") return "invalid_input";
  return "exception";
}

// The TraceRef as it arrives in a queue message or Workflow params: checked,
// because a message is data from outside this request.
export const traceRefSchema = z.object({
  traceId: z.string().regex(/^[0-9a-f]{32}$/),
  spanId: z.string().regex(/^[0-9a-f]{16}$/),
});

// For work with no span of our own around it (a Workflow run): link the
// span that is running now back to the tool call that started the work.
export function linkToStarter(link: TraceRef | undefined, attrs: Attrs = {}): void {
  const span = tracing.getActiveSpan();
  if (!span) return;
  span.setAttributes(attrs);
  if (link) span.addLink({ context: { ...link, traceFlags: 1 }, attributes: { "link.reason": "started by" } });
}
