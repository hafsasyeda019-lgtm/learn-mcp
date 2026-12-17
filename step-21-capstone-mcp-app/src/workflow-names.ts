// The purchase-order Workflow's name, in one place. cloudflare.config.ts
// declares the Workflow and its binding with it. No imports here, so the
// config file can load it (like queue-names.ts).
//
// The name starts with the environment's Worker name, so staging and
// production each have their own Workflow and never share runs.
export const purchaseOrderWorkflow = (worker: string) => `${worker}-purchase-orders`;

// The class name the Worker exports (src/index.ts) and the binding points at.
export const PURCHASE_ORDER_CLASS = "PurchaseOrderWorkflow";
