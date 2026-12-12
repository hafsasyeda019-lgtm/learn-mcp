// Step 12: the queues' names, in one place. cloudflare.config.ts creates the
// bindings and consumers from them, and the consumers use the helpers below
// to tell a dead-letter batch from a normal one. No imports here, so the
// config file can load it.
//
// The step number keeps later steps (which copy this code) from consuming this
// step's messages: a queue has only one consumer.
//
// Step 18: two environments, each with its OWN queues, so a staging test
// never takes (or sends) a production message. Every name starts with the
// environment's Worker name (src/worker-names.ts).
import { PRODUCTION_WORKER } from "./worker-names.ts";

export function queueNames(worker: string) {
  return {
    // Step 12: the order-import queue and its dead-letter queue.
    IMPORT_QUEUE: `${worker}-order-imports`,
    IMPORT_DLQ: `${worker}-order-imports-dlq`,
    // Step 15: the events queue (one message per event to deliver to
    // webhooks) and its dead-letter queue. See src/event-delivery.ts.
    EVENTS_QUEUE: `${worker}-events`,
    EVENTS_DLQ: `${worker}-events-dlq`,
  };
}

// Production's names, used by the tests (which build their own batches).
export const { IMPORT_QUEUE, IMPORT_DLQ, EVENTS_QUEUE, EVENTS_DLQ } = queueNames(PRODUCTION_WORKER);

// The consumers check a batch's queue by its ending, so the same code works in
// staging and production without knowing which one it runs in.
export const isImportDlq = (queue: string) => queue.endsWith("-order-imports-dlq");
export const isEventsDlq = (queue: string) => queue.endsWith("-events-dlq");
export const isEventsQueue = (queue: string) => queue.endsWith("-events") || isEventsDlq(queue);
