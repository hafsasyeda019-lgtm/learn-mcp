// Step 12: the queues' names, in one place. cloudflare.config.ts creates the
// bindings and consumers from them, and the consumer (imports.ts) uses them to
// tell a dead-letter batch from a normal one. No imports here, so the
// config file can load it.
//
// The step number keeps later steps (which copy this code) from consuming this
// step's messages: a queue has only one consumer.
export const IMPORT_QUEUE = "learn-mcp-step-15-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-15-order-imports-dlq";

// Step 15: the events queue (one message per event to deliver to webhooks)
// and its dead-letter queue. See src/event-delivery.ts.
export const EVENTS_QUEUE = "learn-mcp-step-15-events";
export const EVENTS_DLQ = "learn-mcp-step-15-events-dlq";
