// The queues' names, in one place. cloudflare.config.ts creates the bindings
// and consumers from them, and the consumer uses isImportDlq to tell a
// dead-letter batch from a normal one. No imports except the Worker names,
// so the config file can load it.
//
// Every name starts with the environment's Worker name (src/worker-names.ts),
// so staging and production each have their OWN queues: a queue has only one
// consumer, and a staging test must never take a production message.
import { PRODUCTION_WORKER } from "./worker-names.ts";

export function queueNames(worker: string) {
  return {
    IMPORT_QUEUE: `${worker}-stock-imports`,
    IMPORT_DLQ: `${worker}-stock-imports-dlq`,
  };
}

// Production's names, used by the tests (which build their own batches).
export const { IMPORT_QUEUE, IMPORT_DLQ } = queueNames(PRODUCTION_WORKER);

export const isImportDlq = (queue: string) => queue.endsWith("-stock-imports-dlq");
