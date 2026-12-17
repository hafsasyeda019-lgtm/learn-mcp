// Stockroom Inventory: an AI-native inventory and purchasing app for small
// distributors and retailers. Staff run the stockroom by asking Claude or
// ChatGPT, and the right screen appears in the chat (NOTES.md has the design).
//
// What it is built from (each piece was taught in an earlier step):
// - A stateless remote MCP server on Cloudflare Workers (createMcpHandler,
//   built once at module level), Streamable HTTP at /mcp.
// - Better Auth + D1 for sign-in, companies and roles (staff = member,
//   manager = admin or owner), with OAuth for Claude and ChatGPT.
// - ONE tenant context per request (tenant.ts): the company from the verified
//   token, the role read fresh from D1 on every call. No tool takes a company
//   or user ID.
// - Neon through Hyperdrive (caching off) as the connector role, with
//   row-level security set per transaction by forTenant() (db.ts).
// - Four MCP Apps screens (widgets.ts): stock table, reorder form,
//   purchase-order card and the KPI dashboard.
// - Security: per-tool scopes plus role checks, sealed confirmations before
//   destructive actions (confirm.ts), quoted untrusted text, a per-user call
//   limit, and one audit line and one trace span per tool call.
// - The two extras (NOTES.md says why): the PurchaseOrderWorkflow for
//   approval and delivery (po-workflow.ts) and the stock-count import queue
//   (imports.ts).
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo, type McpRequestContext, type RegisteredTool } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { registerWidgets, WIDGETS, widgetMeta } from "./widgets";
import { getAuth, MCP_RESOURCE } from "./auth";
import { INVENTORY_SCOPES, SCOPE_READ, scopesFor, scopesFromClaim } from "./scopes";
import { confirmationField, confirmCodec, confirmFirst } from "./confirm";
import { DATA_NOTE, quote } from "./untrusted";
import { auditEntry, outcomeOf, writeAudit } from "./audit";
import { errorType, errorTypeOfResult, withSpan } from "./telemetry";
import { envelopeFor, resolveTenant, userKey, type TenantContext } from "./tenant";
import { forTenant, type Tx } from "./db";
import { ACCEPT_INVITATION_PAGE, servePage } from "./pages";
import { companySchema, getSettings, inviteMember, listMyCompanies, MemberError, removeMember, settingsSchema, updateSettings } from "./company";
import {
  CSV_COLUMNS,
  getImportStatus,
  handleImportBatch,
  IMPORT_ROLE,
  importStatus,
  MAX_CSV_CHARS,
  MAX_ROWS,
  prepareImport,
  recordImport,
  refuseImport,
  statusText,
  type ImportMessage,
} from "./imports";
import {
  addProduct,
  addSupplier,
  approvePo,
  createPurchaseOrder,
  dashboardData,
  endPo,
  findPo,
  getPurchaseOrder,
  inventoryDashboard,
  InventoryInputError,
  listProducts,
  listPurchaseOrders,
  listSuppliers,
  markSent,
  MAX_PO_LINES,
  MOVEMENT_KINDS,
  movementResult,
  parsePoRef,
  poDetail,
  poRef,
  poSummary,
  PO_STATUSES,
  productRow,
  receivePo,
  recordMovement,
  reorderSuggestion,
  reorderSuggestions,
  supplierRow,
  updateProduct,
  type PoDetail,
  type PoSummary,
  type ProductRow,
} from "./inventory";
import { dashboardForStaff, poDetailForStaff, poSummaryForStaff, PRICES_HIDDEN_NOTE, productForStaff, reorderForStaff } from "./prices";
import { APPROVAL_EVENT, APPROVER_ROLE, DELIVERY_EVENT, type ApprovalPayload, type PoParams } from "./po-workflow";

// registerAppTool (MCP Apps) has no scopeChallenge option yet, so we register
// the tool, then add its scope check with the SDK's update().
const registerScopedAppTool: typeof registerAppTool = ((server: Pick<McpServer, "registerTool">, name: string, config: unknown, cb: unknown) => {
  // any: we only pass the four arguments through to the overloaded original.
  const tool = (registerAppTool as (...args: any[]) => RegisteredTool)(server, name, config, cb);
  tool.update({ scopeChallenge: scopesFor(name) });
  return tool;
}) as typeof registerAppTool;

const SERVER_INFO = { name: "learn-mcp-step-21", version: "0.21.0" };

// ---- Shared input pieces. Tight schemas: required fields, enums, limits.

const skuField = z
  .string()
  .trim()
  .min(2)
  .max(32)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/, "A SKU has letters, digits and dashes only, e.g. A4-500.")
  .describe("The product's SKU, e.g. A4-500, as list_products shows it.");
const poRefField = z.string().trim().min(1).max(20).describe("The purchase order's reference, e.g. PO-12 (or just 12).");
const supplierField = z.string().trim().min(1).max(120).describe("The supplier's exact name, as list_suppliers shows it.");
const itemsField = z
  .array(z.object({ sku: skuField, quantity: z.number().int().min(1).max(100_000).describe("How many, 1 to 100000.") }))
  .min(1)
  .max(MAX_PO_LINES)
  .describe(`The products to order, 1 to ${MAX_PO_LINES} lines, each SKU once.`);

// ---- Helpers for results.

// A clear, recoverable error: the model reads the text and can act on it.
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

// Neon can fail (a network blip, a sleeping branch waking up). Say so plainly.
const DATABASE_ERROR = "The stockroom database could not be reached just now. Nothing was changed. Try the same call again in a moment.";

// Every manager-only tool says the same thing to staff.
const managersOnly = (what: string) => toolError(`403 Forbidden: only managers can ${what}, and you are staff. Ask a manager of your company.`);

const roleName = (role: TenantContext["role"]) => (role === "admin" ? "manager" : "staff");

function productLine(p: ProductRow): string {
  const flag = p.status === "ok" ? "" : p.status === "low" ? " LOW" : " OUT";
  return `- ${p.sku} ${quote(p.name)}: ${p.on_hand} ${p.unit} on hand (reorder at ${p.reorder_level}, order ${p.reorder_qty})${flag}${p.supplier ? `, from ${quote(p.supplier)}` : ""}`;
}

function poText(po: PoDetail): string {
  const lines = po.items.map((i) => `  ${i.line}. ${i.sku} ${quote(i.name)} x ${i.quantity}${i.unit_cost === null ? "" : ` at ${i.unit_cost} = ${i.amount}`}`).join("\n");
  const last = po.history.at(-1);
  return (
    `${po.po_ref} to ${quote(po.supplier)}: ${po.status.replace("_", " ")}${po.late ? " (LATE)" : ""}${po.total === null ? "" : `, total ${po.total}`}.` +
    (po.expected_by ? ` Due by ${po.expected_by}.` : "") +
    (po.end_reason ? ` ${po.end_reason}` : "") +
    `\n${lines}` +
    (po.note ? `\nNote: ${quote(po.note)}` : "") +
    (last ? `\nLatest: ${last.event} at ${last.at}${last.detail ? ` (${quote(last.detail)})` : ""}` : "") +
    (po.total === null ? `\n${PRICES_HIDDEN_NOTE}` : "") +
    `\n${DATA_NOTE}`
  );
}

// ---- The tenant context, put into ctx.authInfo by the /mcp gate below after
// it verified the token and looked up membership and role.
function tenantFrom(ctx: McpRequestContext): TenantContext {
  const tenant = ctx.authInfo?.extra?.tenant as TenantContext | undefined;
  if (!tenant) throw new Error("No verified tenant context on this request.");
  return tenant;
}

// Every tool call writes one audit line and is one trace span. Wrapping
// registerTool once, before any tool is registered, means a new tool can't
// be added without them.
function auditTools(server: McpServer, tenant: TenantContext): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  // any: registerTool is overloaded; we pass its arguments through unchanged.
  (server as any).registerTool = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) =>
    register(name, config, async (...a: unknown[]) => {
      const startedAt = Date.now();
      const attrs = { "mcp.tool": name, "stockroom.org": tenant.orgId, "stockroom.user": tenant.userId, "stockroom.request_id": tenant.requestId };
      return withSpan(`mcp.tool ${name}`, attrs, async (span) => {
        try {
          const result = await cb(...a);
          const outcome = outcomeOf(result);
          const failure = errorTypeOfResult(result);
          span.setAttribute("mcp.outcome", outcome);
          if (failure) {
            span.setAttribute("error.type", failure);
            span.setStatus({ code: "error" });
          }
          writeAudit(auditEntry(tenant, name, outcome, startedAt, failure));
          return result;
        } catch (err) {
          writeAudit(auditEntry(tenant, name, "threw", startedAt, errorType(err)));
          throw err;
        }
      });
    });
}

function buildServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx);
  // Seals "are you sure?" confirmations, bound to this company and user.
  const confirmations = confirmCodec(env.CONFIRM_STATE_KEY, tenant);
  const server = new McpServer(SERVER_INFO, { requestState: { verify: (state, c) => confirmations.verify(state, c) } });
  auditTools(server, tenant);
  const orgId = tenant.orgId;
  const isManager = tenant.role === APPROVER_ROLE;
  // Staff see quantities, never prices or stock value (prices.ts).
  const product = (p: ProductRow) => (isManager ? p : productForStaff(p));
  const order = (o: PoSummary) => (isManager ? o : poSummaryForStaff(o));
  // Every query runs in one transaction with this company set (db.ts).
  const run = <T>(fn: (tx: Tx) => Promise<T>) => forTenant(env, tenant, fn);

  // Runs a database call and turns the two kinds of failure into answers:
  // InventoryInputError -> the user can fix it; anything else -> try again.
  async function attempt<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: ReturnType<typeof toolError> }> {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      if (err instanceof InventoryInputError) return { ok: false, error: toolError(err.message) };
      return { ok: false, error: toolError(DATABASE_ERROR) };
    }
  }

  async function loadPo(ref: string) {
    const number = parsePoRef(ref);
    if (number === null) return { ok: false as const, error: toolError(`${JSON.stringify(ref)} is not a purchase order reference. Use the form PO-12.`) };
    const found = await attempt(() => run((tx) => getPurchaseOrder(tx, tenant, number)));
    if (!found.ok) return found;
    // Another company's order looks exactly like one that doesn't exist.
    if (!found.value) return { ok: false as const, error: toolError(`No purchase order ${poRef(number)} was found in your company. Check it with list_purchase_orders.`) };
    return { ok: true as const, po: found.value, number };
  }

  // What the PO card needs besides the order: which buttons this person may use.
  const cardOf = (po: PoDetail) => ({
    po: isManager ? po : poDetailForStaff(po),
    can_approve: isManager && po.status === "pending_approval",
    can_receive: po.status === "sent",
    can_cancel: isManager && ["pending_approval", "approved", "sent"].includes(po.status),
  });
  const poCardOutput = z.object({
    po: poDetail,
    can_approve: z.boolean().describe("The caller is a manager and the order waits for approval."),
    can_receive: z.boolean().describe("The order is sent, so its delivery can be confirmed."),
    can_cancel: z.boolean(),
  });

  // The screens (ui:// resources) the tools below point to.
  registerWidgets(server);

  // ======== Stock ========

  server.registerTool(
    "list_products",
    {
      scopeChallenge: scopesFor("list_products"),
      title: "List products as text",
      description:
        "Look up ONE product as plain text: its SKU, stock on hand, reorder level and quantity, supplier and status. " +
        "Use it only to find a SKU or answer a question about a single named product ('how many A4 reams do we have?', 'what's the SKU for the markers?'). " +
        "Do NOT use it for a list of several products: for 'what is running low?', 'what's out of stock?' or 'show me our stock' call show_stock (the stock table screen), " +
        "and for 'what should we order (from a supplier)?' call open_reorder_form (the reorder form screen).",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(60).optional().describe("Only products whose name or SKU contains this text, e.g. 'paper'."),
        status: z.enum(["all", "low", "out", "needs_reorder"]).default("all").describe("needs_reorder = low or out."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema: z.object({ products: z.array(productRow), total: z.number().int() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ search, status, limit }) => {
      const r = await attempt(() => run((tx) => listProducts(tx, orgId, { search, status }, limit)));
      if (!r.ok) return r.error;
      const { rows, total } = r.value;
      const text = rows.length
        ? `${total} product(s)${total > rows.length ? `, first ${rows.length} shown` : ""}:\n${rows.map(productLine).join("\n")}\n${DATA_NOTE}`
        : search || status !== "all"
          ? "No products match these filters."
          : "Your company has no products yet. A manager can add them with add_product.";
      return { content: [{ type: "text", text }], structuredContent: { products: rows.map(product), total } };
    },
  );

  registerScopedAppTool(
    server,
    "show_stock",
    {
      title: "Show the stock table",
      description:
        "Show the company's stock as an interactive TABLE (the stock table screen): every product's stock on hand, reorder level and status, most urgent first. " +
        "Use it when the user wants to see or check stock: 'show me our stock', 'what is running low?' (status needs_reorder), 'what's out of stock?' (status out), " +
        "'stock from Paper House' (supplier). To order what is low, use open_reorder_form; for an overview with numbers and open orders, use show_inventory_dashboard.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(60).optional().describe("Only products whose name or SKU contains this text."),
        status: z.enum(["all", "low", "out", "needs_reorder"]).default("all").describe("all, low, out, or needs_reorder (low or out)."),
        supplier: z.string().trim().min(1).max(120).optional().describe("Only products from suppliers whose name contains this text."),
      }),
      outputSchema: z.object({ products: z.array(productRow), total: z.number().int(), filter: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.stockTable.uri),
    },
    async ({ search, status, supplier }) => {
      const r = await attempt(() => run((tx) => listProducts(tx, orgId, { search, status, supplier }, 100)));
      if (!r.ok) return r.error;
      const { rows, total } = r.value;
      const filter = [status !== "all" ? status.replace("_", " ") : null, search ? `matching ${JSON.stringify(search)}` : null, supplier ? `from ${JSON.stringify(supplier)}` : null]
        .filter(Boolean)
        .join(", ");
      const low = rows.filter((p) => p.status !== "ok");
      const text = rows.length
        ? `Stock table: ${total} product(s)${filter ? ` (${filter})` : ""}. ${low.length} at or below the reorder level${low.length ? `: ${low.slice(0, 8).map((p) => `${p.sku} (${p.on_hand})`).join(", ")}` : ""}.`
        : "No products match. Try another filter.";
      return { content: [{ type: "text", text }], structuredContent: { products: rows.map(product), total, filter: filter || "all products" } };
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      scopeChallenge: scopesFor("record_stock_movement"),
      title: "Record stock in or out",
      description:
        "Record one change to a product's stock. kind: received (goods came in that are NOT a purchase order delivery; for those use confirm_delivery), " +
        "issued (goods went out: sold or used), adjusted (a correction such as damaged or found: quantity is the change, e.g. -3; managers only), " +
        "or counted (a shelf count: quantity is the number counted, which becomes the stock; managers only). " +
        "Use it for 'we sold 12 A5 notebooks' (issued 12) or 'counted 40 reams of A4' (counted 40). Stock can't go below zero.",
      inputSchema: z.object({
        sku: skuField,
        kind: z.enum(MOVEMENT_KINDS),
        quantity: z.number().int().min(-100_000).max(100_000).describe("received/issued: how many (positive). adjusted: the change (+ or -). counted: the number counted (0 or more)."),
        reason: z.string().trim().min(1).max(200).optional().describe("Why, in a few words, e.g. 'Sold to Al-Noor' or '3 boxes water damaged'."),
      }),
      outputSchema: z.object({ movement: movementResult }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ sku, kind, quantity, reason }) => {
      if ((kind === "adjusted" || kind === "counted") && !isManager) return managersOnly(`record ${kind === "adjusted" ? "an adjustment" : "a stock count"}`);
      if ((kind === "received" || kind === "issued") && quantity <= 0) return toolError(`For ${kind}, give how many as a positive number.`);
      if (kind === "counted" && quantity < 0) return toolError("A count can't be negative.");
      const r = await attempt(() => run((tx) => recordMovement(tx, tenant, { sku, kind, quantity, reason })));
      if (!r.ok) return r.error;
      const m = r.value!;
      const warn = m.status === "ok" ? "" : m.status === "low" ? " It is now at or below its reorder level: consider open_reorder_form." : " It is now OUT of stock.";
      return {
        content: [{ type: "text", text: `Recorded: ${m.sku} ${quote(m.name)} ${kind} ${m.change > 0 ? "+" : ""}${m.change}. Stock ${m.on_hand_before} -> ${m.on_hand}.${warn}` }],
        structuredContent: { movement: m },
      };
    },
  );

  // ======== Suppliers and products (managers change them) ========

  server.registerTool(
    "list_suppliers",
    {
      scopeChallenge: scopesFor("list_suppliers"),
      title: "List suppliers",
      description: "List the company's suppliers: name, email, lead time in days, payment terms and how many products each supplies. Use it to find a supplier's exact name or terms.",
      inputSchema: z.object({}),
      outputSchema: z.object({ suppliers: z.array(supplierRow) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const r = await attempt(() => run((tx) => listSuppliers(tx, orgId)));
      if (!r.ok) return r.error;
      const text = r.value.length
        ? `${r.value.length} supplier(s):\n${r.value.map((s) => `- ${quote(s.name)}: lead time ${s.lead_time_days} day(s), ${s.products} product(s), terms ${quote(s.terms)}`).join("\n")}\n${DATA_NOTE}`
        : "Your company has no suppliers yet. A manager can add them with add_supplier.";
      return { content: [{ type: "text", text }], structuredContent: { suppliers: r.value } };
    },
  );

  server.registerTool(
    "add_supplier",
    {
      scopeChallenge: scopesFor("add_supplier"),
      title: "Add a supplier (managers)",
      description: "Add a new supplier to the company: name, optional email, lead time in days and payment terms. Managers only.",
      inputSchema: z.object({
        name: supplierField,
        email: z.email().max(200).optional(),
        lead_time_days: z.number().int().min(0).max(120).default(7).describe("Days from placing an order to delivery."),
        terms: z.string().trim().max(300).optional().describe("Payment terms, e.g. 'Net 30'."),
      }),
      outputSchema: z.object({ supplier: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      if (!isManager) return managersOnly("add suppliers");
      const r = await attempt(() => run((tx) => addSupplier(tx, orgId, input)));
      if (!r.ok) return r.error;
      return { content: [{ type: "text", text: `Added the supplier ${quote(input.name)}.` }], structuredContent: { supplier: input.name } };
    },
  );

  server.registerTool(
    "add_product",
    {
      scopeChallenge: scopesFor("add_product"),
      title: "Add a product (managers)",
      description: "Add a new product to the catalog with its SKU, name, unit, unit cost, reorder rule and supplier. It starts with no stock. Managers only.",
      inputSchema: z.object({
        sku: skuField,
        name: z.string().trim().min(1).max(120),
        unit: z.string().trim().min(1).max(20).default("each").describe("e.g. each, box, ream, pack."),
        unit_cost: z.number().min(0).max(10_000_000).describe("What one unit costs from the supplier, in the company's currency."),
        reorder_level: z.number().int().min(0).max(100_000).describe("Reorder when stock falls to this or below."),
        reorder_qty: z.number().int().min(1).max(100_000).describe("How many to order each time."),
        supplier: supplierField.optional(),
      }),
      outputSchema: z.object({ sku: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      if (!isManager) return managersOnly("add products");
      const r = await attempt(() => run((tx) => addProduct(tx, orgId, input)));
      if (!r.ok) return r.error;
      return { content: [{ type: "text", text: `Added ${input.sku.toUpperCase()} ${quote(input.name)} with no stock yet. Record its first delivery with record_stock_movement (received).` }], structuredContent: { sku: input.sku.toUpperCase() } };
    },
  );

  server.registerTool(
    "update_product",
    {
      scopeChallenge: scopesFor("update_product"),
      title: "Change a product's cost or reorder rule (managers)",
      description: "Change a product's unit cost, reorder level, reorder quantity or supplier. Give only what changes. Managers only. Stock itself is changed with record_stock_movement.",
      inputSchema: z
        .object({
          sku: skuField,
          unit_cost: z.number().min(0).max(10_000_000).optional(),
          reorder_level: z.number().int().min(0).max(100_000).optional(),
          reorder_qty: z.number().int().min(1).max(100_000).optional(),
          supplier: supplierField.optional(),
        })
        .refine(({ sku: _s, ...c }) => Object.values(c).some((v) => v !== undefined), "Give at least one thing to change."),
      outputSchema: z.object({ product: productRow }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ sku, ...changes }) => {
      if (!isManager) return managersOnly("change products");
      const r = await attempt(() => run((tx) => updateProduct(tx, orgId, sku, changes)));
      if (!r.ok) return r.error;
      return { content: [{ type: "text", text: `Updated:\n${productLine(r.value)}` }], structuredContent: { product: r.value } };
    },
  );

  // ======== Purchase orders ========

  registerScopedAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Show the REORDER FORM screen: the products at or below their reorder level (and not already on order), grouped by supplier, with suggested quantities the user can change before creating the purchase order. " +
        "Use it for 'reorder what's low', 'what should we order?' or 'make an order for Paper House'. Pass supplier when the user named one. " +
        "The form's button calls create_purchase_order. To order specific products the user already listed, you may call create_purchase_order directly.",
      inputSchema: z.object({ supplier: supplierField.optional().describe("Open the form on this supplier, if the user named one.") }),
      outputSchema: z.object({ suggestions: z.array(reorderSuggestion), suppliers: z.array(z.string()), selected: z.string().nullable(), currency: z.string(), show_prices: z.boolean().describe("False for staff: prices are for managers only.") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.reorderForm.uri),
    },
    async ({ supplier }) => {
      const r = await attempt(async () => ({ ...(await run((tx) => reorderSuggestions(tx, orgId))), settings: (await getSettings(tenant, env.CACHE, run)).settings }));
      if (!r.ok) return r.error;
      const { suppliers, settings } = r.value;
      const suggestions = isManager ? r.value.suggestions : r.value.suggestions.map(reorderForStaff);
      const selected = supplier ? (suppliers.find((s) => s.toLowerCase() === supplier.toLowerCase()) ?? null) : (suggestions[0]?.supplier ?? null);
      const text = suggestions.length
        ? `Reorder form: ${suggestions.reduce((n, s) => n + s.items.length, 0)} product(s) need ordering from ${suggestions.length} supplier(s): ` +
          suggestions.map((s) => `${quote(s.supplier)} (${s.items.map((i) => `${i.sku} x ${i.suggested_qty}`).join(", ")})`).join("; ") +
          `. ${DATA_NOTE}`
        : "Nothing is at or below its reorder level (or it is already on order). The form is open for a manual order.";
      return { content: [{ type: "text", text }], structuredContent: { suggestions, suppliers, selected, currency: settings.currency, show_prices: isManager } };
    },
  );

  registerScopedAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Create a purchase order to one supplier for 1 or more products (SKU and quantity), with an optional note, and show it on the PURCHASE ORDER card. " +
        "Costs are the products' current unit costs. Orders at or below the company's approval limit are approved automatically; larger ones wait for a manager (approve_purchase_order). " +
        "Once approved, the order is recorded as placed with the supplier and the app waits for the delivery (confirm_delivery), adding reminders when it is late. " +
        "Only create it when the user asked for this order; check SKUs with list_products and the supplier with list_suppliers if unsure.",
      inputSchema: z.object({ supplier: supplierField, items: itemsField, note: z.string().trim().max(300).optional().describe("A short note for the order, e.g. 'urgent before term starts'.") }),
      outputSchema: poCardOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.poCard.uri),
    },
    async ({ supplier, items, note }) => {
      const created = await attempt(() => run((tx) => createPurchaseOrder(tx, tenant, { supplier, items, note })));
      if (!created.ok) return created.error;
      const { poId, poNumber } = created.value;
      // Start the order's Workflow run, named by the order's id, with the
      // tenant envelope from the verified token. If this fails, the order
      // stays pending_approval; cancelling it and making it again is safe.
      const params: PoParams = { poId, envelope: envelopeFor(tenant) };
      let workflowNote = "";
      try {
        await env.PURCHASE_ORDERS.create({ id: poId, params });
      } catch {
        workflowNote = " (Its approval run could not be started just now: cancel it with cancel_purchase_order and create it again.)";
      }
      const loaded = await loadPo(String(poNumber));
      if (!loaded.ok) return loaded.error;
      const card = cardOf(loaded.po);
      return {
        content: [{ type: "text", text: `Created ${poRef(poNumber)}.${workflowNote} Approval is decided in a few seconds; check with get_purchase_order.\n${poText(card.po)}` }],
        structuredContent: card,
      };
    },
  );

  registerScopedAppTool(
    server,
    "get_purchase_order",
    {
      title: "Show a purchase order",
      description:
        "Show one purchase order on the PURCHASE ORDER card: supplier, status, lines, total, due date, whether it is late, and its history (approvals, reminders, delivery). " +
        "The card has Approve and Reject buttons for managers when it waits for approval, and Confirm delivery when it is sent. Use it for 'show PO-12' or 'where is the Paper House order?'.",
      inputSchema: z.object({ po_ref: poRefField }),
      outputSchema: poCardOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.poCard.uri),
    },
    async ({ po_ref }) => {
      const loaded = await loadPo(po_ref);
      if (!loaded.ok) return loaded.error;
      const card = cardOf(loaded.po);
      return { content: [{ type: "text", text: poText(card.po) }], structuredContent: card };
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      scopeChallenge: scopesFor("list_purchase_orders"),
      title: "List purchase orders",
      description:
        "List the company's purchase orders as text, newest first. status: open (default: waiting for approval, approved or sent), late (sent and past the due date), all, or one exact status. " +
        "Use it to find an order's reference; to see one order, use get_purchase_order; for an overview, show_inventory_dashboard.",
      inputSchema: z.object({
        status: z.enum(["open", "late", "all", ...PO_STATUSES]).default("open"),
        supplier: z.string().trim().min(1).max(120).optional().describe("Only orders to suppliers whose name contains this text."),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema: z.object({ orders: z.array(poSummary) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status, supplier, limit }) => {
      const r = await attempt(() => run((tx) => listPurchaseOrders(tx, orgId, { status, supplier }, limit)));
      if (!r.ok) return r.error;
      const orders = r.value.map(order);
      const text = orders.length
        ? `${orders.length} order(s):\n${orders.map((o) => `- ${o.po_ref} ${quote(o.supplier)}: ${o.status.replace("_", " ")}${o.late ? " LATE" : ""}, ${o.lines} line(s)${o.total === null ? "" : `, total ${o.total}`}${o.expected_by ? `, due ${o.expected_by}` : ""}`).join("\n")}\n${DATA_NOTE}`
        : `No ${status === "all" ? "" : status.replace("_", " ") + " "}purchase orders.`;
      return { content: [{ type: "text", text }], structuredContent: { orders } };
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      scopeChallenge: scopesFor("approve_purchase_order"),
      title: "Approve or reject a purchase order (managers)",
      description:
        "Approve or reject a purchase order that is waiting for a manager. Managers only. Only when the user clearly decided, after seeing the order (get_purchase_order). " +
        "The decision goes to the order's approval run, which checks again that the approver is still a manager, then records the order as placed. Check the result with get_purchase_order a few seconds later.",
      inputSchema: z.object({
        po_ref: poRefField,
        decision: z.enum(["approve", "reject"]),
        reason: z.string().trim().max(200).optional().describe("Why, when rejecting."),
      }),
      outputSchema: z.object({ po_ref: z.string(), decision: z.enum(["approve", "reject"]), state: z.enum(["decision_sent", "decided"]).describe("decided: recorded now (an order with no approval run); decision_sent: its run records it in a few seconds.") }),
      // Moves the order on (not read-only), deletes nothing (not destructive),
      // and the same decision twice changes nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_ref, decision, reason }) => {
      // The role comes from D1 on every request, so a demoted manager is refused at once.
      if (!isManager) return managersOnly("approve purchase orders");
      const number = parsePoRef(po_ref);
      if (number === null) return toolError(`${JSON.stringify(po_ref)} is not a purchase order reference. Use the form PO-12.`);
      const found = await attempt(() => run((tx) => findPo(tx, orgId, { number })));
      if (!found.ok) return found.error;
      const po = found.value;
      if (!po) return toolError(`No purchase order ${poRef(number)} was found in your company. Check it with list_purchase_orders.`);
      if (po.status !== "pending_approval") return toolError(`${poRef(number)} is ${po.status.replace("_", " ")}, not waiting for approval, so there is nothing to decide.`);
      // Find the order's run. Orders loaded by the seed script (and any made
      // before the Workflow existed) have none: the manager's decision is then
      // recorded directly, in one transaction, with the role checked just now.
      let instance: WorkflowInstance | null = null;
      try {
        instance = await env.PURCHASE_ORDERS.get(po.po_id);
      } catch {
        instance = null;
      }
      if (!instance) {
        const decided = await attempt(() =>
          run(async (tx) => {
            if (decision === "reject") {
              return endPo(tx, orgId, po.po_id, "rejected", "rejected", tenant.userId, `Rejected by a manager${reason ? `: ${reason}` : "."}`);
            }
            if (!(await approvePo(tx, orgId, po.po_id, tenant.userId, false))) return false;
            await markSent(tx, orgId, po.po_id);
            return true;
          }),
        );
        if (!decided.ok) return decided.error;
        if (!decided.value) return toolError(`${poRef(number)} changed just now and is no longer waiting for approval. Check it with get_purchase_order.`);
        return {
          content: [{ type: "text", text: `${poRef(number)} is ${decision === "approve" ? "approved and recorded as placed with the supplier" : "rejected"}. (It has no delivery reminders: it was made before its approval run existed.)` }],
          structuredContent: { po_ref: poRef(number), decision, state: "decided" as const },
        };
      }
      try {
        const payload: ApprovalPayload = { approverId: tenant.userId, decision, reason };
        // The event goes to THIS order's run only.
        await instance.sendEvent({ type: APPROVAL_EVENT, payload });
      } catch {
        return toolError(`The decision could not be sent to ${poRef(number)}'s approval run just now. Nothing changed. Try again in a moment; if it keeps failing, cancel the order and create it again.`);
      }
      return {
        content: [{ type: "text", text: `${decision === "approve" ? "Approval" : "Rejection"} sent for ${poRef(number)}. It is recorded in a few seconds; confirm with get_purchase_order.` }],
        structuredContent: { po_ref: poRef(number), decision, state: "decision_sent" as const },
      };
    },
  );

  server.registerTool(
    "confirm_delivery",
    {
      scopeChallenge: scopesFor("confirm_delivery"),
      title: "Confirm a purchase order's delivery",
      description:
        "Confirm that a sent purchase order has arrived: every line's quantity is added to stock (as received) and the order is marked received, in one step. " +
        "Use it for 'the Paper House delivery came' or 'PO-12 arrived'. Only for orders that are sent; a second confirmation adds nothing.",
      inputSchema: z.object({ po_ref: poRefField }),
      outputSchema: z.object({ po_ref: z.string(), received: z.array(movementResult) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_ref }) => {
      const number = parsePoRef(po_ref);
      if (number === null) return toolError(`${JSON.stringify(po_ref)} is not a purchase order reference. Use the form PO-12.`);
      const r = await attempt(() => run((tx) => receivePo(tx, tenant, number)));
      if (!r.ok) return r.error;
      // Tell the run to stop waiting. If this is lost, its next reminder
      // step finds the order received and ends anyway. Orders made by the
      // seed script have no run, so a missing one is fine.
      try {
        await (await env.PURCHASE_ORDERS.get(r.value.poId)).sendEvent({ type: DELIVERY_EVENT, payload: { by: tenant.userId } });
      } catch {
        /* no run, or it has ended: nothing to tell */
      }
      const lines = r.value.received.map((m) => `- ${m.sku} +${m.change}: ${m.on_hand_before} -> ${m.on_hand}`).join("\n");
      return { content: [{ type: "text", text: `${poRef(number)} received. Stock added:\n${lines}` }], structuredContent: { po_ref: poRef(number), received: r.value.received } };
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      scopeChallenge: scopesFor("cancel_purchase_order"),
      title: "Cancel a purchase order (managers)",
      description:
        "Cancel a purchase order that has not been received: it ends for good and its approval and delivery run stops. Managers only, and only when the user asked to cancel it. " +
        "The user confirms first. Stock is not changed.",
      inputSchema: z.object({ po_ref: poRefField, reason: z.string().trim().min(1).max(200).describe("Why it is cancelled, in a few words."), confirmation: confirmationField }),
      outputSchema: z.object({ po_ref: z.string(), status: z.literal("cancelled") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_ref, reason, confirmation }, c) => {
      if (!isManager) return managersOnly("cancel purchase orders");
      const number = parsePoRef(po_ref);
      if (number === null) return toolError(`${JSON.stringify(po_ref)} is not a purchase order reference. Use the form PO-12.`);
      const found = await attempt(() => run((tx) => findPo(tx, orgId, { number })));
      if (!found.ok) return found.error;
      const po = found.value;
      if (!po) return toolError(`No purchase order ${poRef(number)} was found in your company. Check it with list_purchase_orders.`);
      if (!["pending_approval", "approved", "sent"].includes(po.status)) return toolError(`${poRef(number)} is already ${po.status}, so it can't be cancelled.`);
      const confirmed = await confirmFirst(confirmations, c, {
        tool: "cancel_purchase_order",
        args: { po_ref, reason, confirmation },
        summary: `${poRef(number)} (total ${po.total}) will be cancelled for good, and its approval and delivery tracking will stop.`,
        typeToConfirm: poRef(number),
      });
      if (!confirmed.ok) return confirmed.result;
      const ended = await attempt(() => run((tx) => endPo(tx, orgId, po.po_id, "cancelled", "cancelled", tenant.userId, `Cancelled by a manager: ${reason}`)));
      if (!ended.ok) return ended.error;
      if (!ended.value) return toolError(`${poRef(number)} changed while you were confirming and can no longer be cancelled. Check it with get_purchase_order.`);
      try {
        await (await env.PURCHASE_ORDERS.get(po.po_id)).terminate();
      } catch {
        /* the run has ended already, or never existed (seed data): the order is cancelled either way */
      }
      return { content: [{ type: "text", text: `${poRef(number)} is cancelled. Stock was not changed.` }], structuredContent: { po_ref: poRef(number), status: "cancelled" as const } };
    },
  );

  // ======== The KPI dashboard ========

  registerScopedAppTool(
    server,
    "show_inventory_dashboard",
    {
      title: "Show the inventory dashboard",
      description:
        "Show the KPI DASHBOARD screen: stock value, products low and out of stock, open purchase orders and their value, orders waiting for approval, late deliveries, " +
        "what needs reordering, the open orders and stock value by supplier. Use it for an overview: 'how is the stockroom doing?', 'weekly stock check', 'anything I should know?'. " +
        "For the stock list alone use show_stock; for one order, get_purchase_order.",
      inputSchema: z.object({}),
      outputSchema: dashboardData.extend({ currency: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.dashboard.uri),
    },
    async () => {
      const r = await attempt(async () => ({ data: await run((tx) => inventoryDashboard(tx, orgId)), settings: (await getSettings(tenant, env.CACHE, run)).settings }));
      if (!r.ok) return r.error;
      const { settings } = r.value;
      const data = isManager ? r.value.data : dashboardForStaff(r.value.data);
      const k = data.kpis;
      const text =
        (k.stock_value === null ? `${k.products} product(s). ` : `Stock value ${settings.currency} ${k.stock_value.toFixed(2)} across ${k.products} product(s). `) +
        `${k.low} low, ${k.out} out of stock. ` +
        `${k.open_orders} open purchase order(s)${k.open_order_value === null ? "" : ` worth ${k.open_order_value.toFixed(2)}`}: ${k.waiting_for_approval} waiting for approval, ${k.late_deliveries} late.` +
        (k.stock_value === null ? ` ${PRICES_HIDDEN_NOTE}` : "") +
        (data.needs_reorder.length ? `\nNeeds reordering: ${data.needs_reorder.map((p) => `${p.sku} (${p.on_hand})`).join(", ")}.` : "");
      return { content: [{ type: "text", text }], structuredContent: { ...data, currency: settings.currency } };
    },
  );

  // ======== Stock-count import (the Queues extra) ========

  server.registerTool(
    "import_stock_count",
    {
      scopeChallenge: scopesFor("import_stock_count"),
      title: "Import a stock count from CSV (managers)",
      description:
        `Import a stock count from CSV text: the header must be exactly "${CSV_COLUMNS.join(",")}", then one product per row (e.g. A4-500,37). ` +
        `Each count becomes the product's stock. Up to ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters. It runs in the background: this answers at once with an import_id; ` +
        "follow it with get_import_status, which lists any rows that failed and why. Managers only, and the user confirms first, because counts replace the stock. " +
        "Only import a file the user gave you, unchanged.",
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_CSV_CHARS).describe("The whole CSV text, header first."),
        file_name: z.string().trim().min(1).max(120).optional().describe("The file's name, if the user gave one."),
        confirmation: confirmationField,
      }),
      outputSchema: z.object({ import_id: z.string(), rows: z.number().int(), messages: z.number().int() }),
      // A count REPLACES each product's stock, so it is destructive.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv, file_name, confirmation }, c) => {
      if (tenant.role !== IMPORT_ROLE) return managersOnly("import stock counts");
      const prepared = prepareImport(csv);
      if (!prepared.ok) return toolError(prepared.error);
      const confirmed = await confirmFirst(confirmations, c, {
        tool: "import_stock_count",
        args: { csv, file_name, confirmation },
        summary: `${prepared.rows.length} counted quantit${prepared.rows.length === 1 ? "y" : "ies"}${file_name ? ` from ${JSON.stringify(file_name)}` : ""} will REPLACE those products' stock.`,
        typeToConfirm: "IMPORT",
      });
      if (!confirmed.ok) return confirmed.result;
      const importId = crypto.randomUUID();
      const saved = await attempt(() => run((tx) => recordImport(tx, tenant, importId, prepared.rows.length, file_name)));
      if (!saved.ok) return saved.error;
      const envelope = envelopeFor(tenant);
      try {
        await env.STOCK_IMPORTS.sendBatch(prepared.messages.map((rows) => ({ body: { v: 1, importId, envelope, rows } satisfies ImportMessage })));
      } catch {
        await run((tx) => refuseImport(tx, orgId, importId, "The rows could not be queued. Nothing was imported; start the import again.")).catch(() => {});
        return toolError("The import could not be queued just now. Nothing was imported. Try again in a moment.");
      }
      return {
        content: [{ type: "text", text: `Import ${importId} started: ${prepared.rows.length} row(s) in ${prepared.messages.length} batch(es). Check it with get_import_status in a few seconds.` }],
        structuredContent: { import_id: importId, rows: prepared.rows.length, messages: prepared.messages.length },
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      scopeChallenge: scopesFor("get_import_status"),
      title: "Check a stock-count import",
      description: "Check your stock-count import: rows counted, failed (with reasons and row numbers) and still waiting. Leave import_id out for your latest import.",
      inputSchema: z.object({ import_id: z.uuid().optional() }),
      outputSchema: importStatus,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      const r = await attempt(() => run((tx) => getImportStatus(tx, tenant, import_id)));
      if (!r.ok) return r.error;
      if (!r.value) return toolError(import_id ? "No import of yours with that import_id was found." : "You have no imports yet.");
      return { content: [{ type: "text", text: statusText(r.value) }], structuredContent: r.value };
    },
  );

  // ======== The company: settings and members ========

  server.registerTool(
    "list_my_companies",
    {
      scopeChallenge: scopesFor("list_my_companies"),
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role, and mark the one this connection speaks for. A connection always speaks for ONE company, " +
        "chosen when the user connected; to use another, disconnect and reconnect the server and choose it. No tool can switch it.",
      inputSchema: z.object({}),
      outputSchema: z.object({ companies: z.array(companySchema) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const companies = await listMyCompanies(env.AUTH_DB, tenant);
        const lines = companies.map((c) => `- ${quote(c.name)} (${roleName(c.role)})${c.current ? " <- this connection" : ""}`);
        return { content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}` }], structuredContent: { companies } };
      } catch {
        return toolError("Your companies could not be read just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      scopeChallenge: scopesFor("get_company_settings"),
      title: "Get company settings",
      description: "Get the company's settings: its currency, and the purchase-order approval limit (orders above it wait for a manager). Also says whether you are staff or a manager.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: settingsSchema, your_role: z.enum(["staff", "manager"]) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await getSettings(tenant, env.CACHE, run);
        return {
          content: [{ type: "text", text: `Currency ${settings.currency}. Purchase orders above ${settings.po_approval_limit} need a manager's approval. You are ${roleName(tenant.role)}.` }],
          structuredContent: { settings, your_role: roleName(tenant.role) },
        };
      } catch {
        return toolError("The company settings could not be read just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      scopeChallenge: scopesFor("update_company_settings"),
      title: "Update company settings (managers)",
      description: "Change the company's currency (3-letter code) or purchase-order approval limit. Managers only. The user confirms first.",
      inputSchema: settingsSchema
        .partial()
        .extend({ confirmation: confirmationField })
        .refine(({ confirmation: _c, ...v }) => Object.keys(v).length > 0, "Give at least one setting to change."),
      outputSchema: z.object({ settings: settingsSchema }),
      // Overwrites a value, so destructive; the same call twice gives the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation, ...changes }, c) => {
      if (!isManager) return managersOnly("change company settings");
      const confirmed = await confirmFirst(confirmations, c, {
        tool: "update_company_settings",
        args: { ...changes, confirmation },
        summary: `The company's settings will change to: ${Object.entries(changes).map(([k, v]) => `${k} = ${v}`).join(", ")}.`,
        typeToConfirm: "UPDATE",
      });
      if (!confirmed.ok) return confirmed.result;
      try {
        const settings = await updateSettings(tenant, env.CACHE, run, changes);
        return { content: [{ type: "text", text: `Saved. Currency ${settings.currency}, approval limit ${settings.po_approval_limit}.` }], structuredContent: { settings } };
      } catch {
        return toolError("The settings could not be saved just now. Nothing was changed. Try again in a moment.");
      }
    },
  );

  const memberSchema = z.object({ name: z.string(), email: z.string(), role: z.enum(["manager", "staff"]), joinedAt: z.string() });
  server.registerTool(
    "list_company_members",
    {
      scopeChallenge: scopesFor("list_company_members"),
      title: "List company members (managers)",
      description: "List everyone in the company with their role (manager or staff). Managers only.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(memberSchema) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      if (!isManager) return managersOnly("list members");
      try {
        const { results } = await env.AUTH_DB.prepare(
          `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 200`,
        )
          .bind(orgId)
          .all<{ name: string; email: string; role: string; joinedAt: string }>();
        const members = results.map((r) => ({ ...r, role: r.role.includes("admin") || r.role.includes("owner") ? ("manager" as const) : ("staff" as const) }));
        return { content: [{ type: "text", text: members.map((m) => `- ${quote(m.name)} <${m.email}>: ${m.role}`).join("\n") + `\n${DATA_NOTE}` }], structuredContent: { members } };
      } catch {
        return toolError("The members could not be read just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      scopeChallenge: scopesFor("invite_member"),
      title: "Invite a member (managers)",
      description:
        "Invite someone to the company by email, as staff (default) or manager. Returns a link for the manager to send them; they open it, sign in with that email and join. " +
        "The server sends no email itself. Managers only.",
      inputSchema: z.object({ email: z.email().max(200), role: z.enum(["staff", "manager"]).default("staff") }),
      outputSchema: z.object({ email: z.string(), role: z.enum(["staff", "manager"]), acceptUrl: z.string(), expiresAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (!isManager) return managersOnly("invite members");
      try {
        const { invitationId, expiresAt } = await inviteMember(env.AUTH_DB, tenant, email, role === "manager" ? "admin" : "member");
        const acceptUrl = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}${ACCEPT_INVITATION_PAGE}?id=${invitationId}`;
        return {
          content: [{ type: "text", text: `Invited ${email} as ${role}. Send them this link (valid until ${expiresAt.slice(0, 10)}): ${acceptUrl}` }],
          structuredContent: { email, role, acceptUrl, expiresAt },
        };
      } catch (err) {
        if (err instanceof MemberError) return toolError(`${err.message} No invitation was made.`);
        return toolError("The invitation could not be created just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      scopeChallenge: scopesFor("remove_member"),
      title: "Remove a member (managers)",
      description: "Remove someone from the company by email. They lose access on their very next call. You can't remove yourself or the last manager. Managers only; the user confirms first.",
      inputSchema: z.object({ email: z.email().max(200), confirmation: confirmationField }),
      outputSchema: z.object({ removed: z.object({ name: z.string(), email: z.string() }) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmation }, c) => {
      if (!isManager) return managersOnly("remove members");
      const confirmed = await confirmFirst(confirmations, c, {
        tool: "remove_member",
        args: { email, confirmation },
        summary: `${email} will be removed from your company and lose access on their very next call.`,
        typeToConfirm: email,
      });
      if (!confirmed.ok) return confirmed.result;
      try {
        const removed = await removeMember(env.AUTH_DB, tenant, email);
        return { content: [{ type: "text", text: `Removed ${quote(removed.name)} <${removed.email}>. Their next call will be refused.` }], structuredContent: { removed } };
      } catch (err) {
        if (err instanceof MemberError) return toolError(`${err.message} Nobody was removed.`);
        return toolError("The member could not be removed just now. Try again in a moment.");
      }
    },
  );

  return server;
}

// The Workflow class must be exported from the Worker's main module, so
// Cloudflare can find it (cloudflare.config.ts names it).
export { PurchaseOrderWorkflow } from "./po-workflow";

// Created once at module level: it calls buildServer for every request.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

// ---- The /mcp gate.
//
// requireMcpAuth checks the bearer token's signature, issuer, audience (it
// must be made for THIS /mcp URL) and expiry; with no valid token it answers
// 401 with a WWW-Authenticate header naming our protected-resource metadata,
// which is how Claude and ChatGPT discover where to sign in. Then tenant.ts
// looks the user up in D1: no longer in the company means 403.
export async function serveMcp(request: Request, tenant: TenantContext, token: string, expiresAt?: number, scopes: string[] = []): Promise<Response> {
  const authInfo: AuthInfo = { token, clientId: tenant.clientId, scopes, expiresAt, resource: new URL(MCP_RESOURCE()), extra: { tenant } };
  // Log fields start with the company; never log rows or the token.
  console.log(JSON.stringify({ org: tenant.orgId, user: tenant.userId, requestId: tenant.requestId, method: request.headers.get("Mcp-Method") }));
  return mcpHandler.fetch(request, { authInfo });
}

// Must match CALL_LIMIT in cloudflare.config.ts.
const CALLS_PER_MINUTE = 120;
function tooManyCalls(): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32029, message: `Too many calls: at most ${CALLS_PER_MINUTE} a minute per user. Wait a minute, then try again.` }, id: null },
    { status: 429, headers: { "Retry-After": "60" } },
  );
}

function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status: 403 });
}

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp() {
  protectedMcp ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const result = await resolveTenant(env.AUTH_DB, claims);
      if (!result.ok) return forbidden(result.reason);
      // A limit on EVERY call, per user in a company: stops one runaway app
      // or script from using up the free plan for every company.
      const { success } = await env.CALL_LIMIT.limit({ key: userKey(result.tenant) });
      if (!success) return tooManyCalls();
      const token = request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return serveMcp(request, result.tenant, token, typeof claims.exp === "number" ? claims.exp : undefined, scopesFromClaim(claims.scope));
    },
    // Every call needs at least inventory:read. The 401 names all three
    // scopes, so Claude and ChatGPT ask for them in one sign-in.
    { resource: MCP_RESOURCE(), requiredScopes: [SCOPE_READ], challengeScopes: [...INVENTORY_SCOPES] },
  );
  return protectedMcp;
}

// Browser-based MCP clients (such as MCP Inspector) call the discovery
// documents, registration, token endpoint and signing keys from another
// origin, so those answer CORS with "*". They use no cookies. The sign-in,
// company and consent routes are NOT in this list.
const PUBLIC_OAUTH_PATHS = ["/api/auth/oauth2/register", "/api/auth/oauth2/token", "/api/auth/oauth2/revoke", "/api/auth/jwks"];
const isPublicOAuthPath = (path: string) => path.startsWith("/.well-known/") || PUBLIC_OAUTH_PATHS.includes(path);
const PUBLIC_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};
function withHeaders(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
  return copy;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      // Browsers send a CORS preflight (OPTIONS) without a token; let the MCP
      // handler answer it. Everything else must pass the sign-in check.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      return getProtectedMcp()(request);
    }

    // Better Auth: sign-in, OAuth endpoints, signing keys and discovery documents.
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      if (isPublicOAuthPath(url.pathname)) {
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PUBLIC_CORS });
        return withHeaders(await getAuth().handler(request), PUBLIC_CORS);
      }
      return getAuth().handler(request);
    }

    // The sign-in, company and consent pages.
    const pageResponse = servePage(request);
    if (pageResponse) return pageResponse;

    return new Response("Stockroom Inventory MCP server. Connect an MCP client to /mcp.", { status: 404 });
  },

  // The CONSUMER of the stock-import queue and its dead-letter queue.
  async queue(batch, env, _ctx): Promise<void> {
    await handleImportBatch(batch, env);
  },
} satisfies ExportedHandler<Env>;
