// The sample data for two companies, so the cross-tenant tests and the demo
// have two different stockrooms to keep apart:
//   a  Al-Noor Distributors, a stationery wholesaler in Karachi
//   b  Bright Books Retail, a bookshop in Lahore
// Used by `npm run db:seed -- <company id> <a|b>` (scripts/seed.ts) and by
// the tests (test/helpers.ts), so both load exactly the same rows.
//
// It runs inside the caller's transaction, as the owner role, with the
// company already set. It only ever writes rows for that one company, and it
// refuses to run twice for a company that already has products.
import type { Tx } from "../src/db.ts";

export const SEED_SETS = ["a", "b"] as const;
export type SeedSet = (typeof SEED_SETS)[number];

interface SeedProduct {
  sku: string;
  name: string;
  unit: string;
  cost: number;
  level: number;
  qty: number;
  supplier: string;
  // Stock received at the start, then issued since: on hand = start - issued.
  start: number;
  issued: number;
}

const SETS: Record<SeedSet, { currency: string; limit: number; suppliers: { name: string; email: string; lead: number; terms: string }[]; products: SeedProduct[] }> = {
  a: {
    currency: "PKR",
    limit: 50_000,
    suppliers: [
      { name: "Paper House", email: "orders@paperhouse.example", lead: 5, terms: "Net 30. Free delivery over PKR 40,000." },
      { name: "Karachi Office Supply", email: "sales@kos.example", lead: 3, terms: "Cash on delivery." },
      { name: "Lahore Pens & Co", email: "trade@lahorepens.example", lead: 10, terms: "Net 15. Minimum order 10 boxes." },
    ],
    products: [
      { sku: "A4-500", name: "A4 Copy Paper (500 sheets)", unit: "ream", cost: 1150, level: 40, qty: 100, supplier: "Paper House", start: 120, issued: 95 },
      { sku: "A5-NB", name: "A5 Notebook", unit: "each", cost: 180, level: 50, qty: 200, supplier: "Paper House", start: 240, issued: 70 },
      { sku: "ENV-DL", name: "DL Envelopes (box of 100)", unit: "box", cost: 650, level: 10, qty: 30, supplier: "Paper House", start: 30, issued: 30 },
      { sku: "STAP-26", name: "Stapler 26/6", unit: "each", cost: 900, level: 8, qty: 20, supplier: "Karachi Office Supply", start: 25, issued: 9 },
      { sku: "STAP-PIN", name: "Staple Pins 26/6 (box)", unit: "box", cost: 120, level: 30, qty: 100, supplier: "Karachi Office Supply", start: 80, issued: 62 },
      { sku: "FILE-BX", name: "Box File", unit: "each", cost: 350, level: 20, qty: 50, supplier: "Karachi Office Supply", start: 60, issued: 21 },
      { sku: "PEN-BL", name: "Ballpoint Pen Blue (box of 50)", unit: "box", cost: 1400, level: 15, qty: 40, supplier: "Lahore Pens & Co", start: 50, issued: 41 },
      { sku: "MRK-WB", name: "Whiteboard Marker (pack of 4)", unit: "pack", cost: 480, level: 12, qty: 36, supplier: "Lahore Pens & Co", start: 40, issued: 18 },
    ],
  },
  b: {
    currency: "PKR",
    limit: 25_000,
    suppliers: [
      { name: "Sang-e-Meel Distributors", email: "orders@sangemeel.example", lead: 7, terms: "Net 45. Returns accepted within 90 days." },
      { name: "Readings Wholesale", email: "wholesale@readings.example", lead: 4, terms: "Net 30." },
    ],
    products: [
      { sku: "BK-URDU-01", name: "Urdu Reader Grade 1", unit: "copy", cost: 320, level: 25, qty: 80, supplier: "Sang-e-Meel Distributors", start: 100, issued: 82 },
      { sku: "BK-MATH-05", name: "Mathematics Grade 5", unit: "copy", cost: 450, level: 20, qty: 60, supplier: "Sang-e-Meel Distributors", start: 70, issued: 35 },
      { sku: "BK-ENG-DICT", name: "English Dictionary (Pocket)", unit: "copy", cost: 650, level: 10, qty: 30, supplier: "Readings Wholesale", start: 30, issued: 27 },
      { sku: "BK-NOVEL-12", name: "Novel: The Kite Runner", unit: "copy", cost: 1200, level: 5, qty: 15, supplier: "Readings Wholesale", start: 15, issued: 4 },
      { sku: "BK-ATLAS", name: "School Atlas", unit: "copy", cost: 900, level: 8, qty: 20, supplier: "Readings Wholesale", start: 20, issued: 20 },
      { sku: "CVR-PLST", name: "Plastic Book Covers (pack of 10)", unit: "pack", cost: 150, level: 30, qty: 100, supplier: "Readings Wholesale", start: 90, issued: 40 },
    ],
  },
};

export interface SeedResult {
  suppliers: number;
  products: number;
  purchaseOrders: number;
}

// Days ago, as a timestamp the database understands.
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

export async function seedCompany(tx: Tx, orgId: string, set: SeedSet, userId = "seed"): Promise<SeedResult> {
  const data = SETS[set];
  const [{ n }] = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [orgId]);
  if (n > 0) throw new Error("This company already has products, so it was not seeded again.");

  await tx.query(
    `INSERT INTO company_settings (org_id, currency, po_approval_limit) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency, po_approval_limit = EXCLUDED.po_approval_limit`,
    [orgId, data.currency, data.limit],
  );

  const supplierIds = new Map<string, number>();
  for (const s of data.suppliers) {
    const [row] = await tx.query<{ supplier_id: number }>(
      `INSERT INTO suppliers (org_id, name, email, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5) RETURNING supplier_id`,
      [orgId, s.name, s.email, s.lead, s.terms],
    );
    supplierIds.set(s.name, row.supplier_id);
  }

  const productIds = new Map<string, { id: number; cost: number }>();
  for (const p of data.products) {
    const [row] = await tx.query<{ product_id: number }>(
      `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_level, reorder_qty, supplier_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING product_id`,
      [orgId, p.sku, p.name, p.unit, p.cost, p.level, p.qty, supplierIds.get(p.supplier)],
    );
    productIds.set(p.sku, { id: row.product_id, cost: p.cost });
    await tx.query(
      `INSERT INTO stock_movements (org_id, product_id, kind, qty_change, reason, created_by, created_at)
       VALUES ($1, $2, 'received', $3, 'Opening stock', $4, $5)`,
      [orgId, row.product_id, p.start, userId, daysAgo(60)],
    );
    if (p.issued > 0) {
      await tx.query(
        `INSERT INTO stock_movements (org_id, product_id, kind, qty_change, reason, created_by, created_at)
         VALUES ($1, $2, 'issued', $3, 'Sales since opening', $4, $5)`,
        [orgId, row.product_id, -p.issued, userId, daysAgo(10)],
      );
    }
  }

  // Three purchase orders in different states, so every screen has something
  // to show: one received last month, one sent and now late, one waiting for
  // a manager. They are made directly here, without a Workflow run.
  const first = data.products[0];
  const second = data.products[1];
  const firstSupplier = supplierIds.get(first.supplier)!;
  const orders = [
    { status: "received", lines: [[first.sku, first.qty]] as const, created: 40, sent: 39, expected: 34, received: 33, note: null },
    { status: "sent", lines: [[second.sku, second.qty]] as const, created: 12, sent: 11, expected: 4, received: null, note: "Urgent before the school term." },
    { status: "pending_approval", lines: [[first.sku, first.qty * 2], [second.sku, second.qty]] as const, created: 1, sent: null, expected: null, received: null, note: null },
  ];
  let number = 0;
  for (const o of orders) {
    number++;
    const poId = crypto.randomUUID();
    const supplierId = supplierIds.get(data.products.find((p) => p.sku === o.lines[0][0])!.supplier) ?? firstSupplier;
    await tx.query(
      `INSERT INTO purchase_orders (org_id, po_id, po_number, supplier_id, status, note, created_by, approved_by, created_at, approved_at, sent_at, expected_by, received_at, received_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz::date, $13, $14)`,
      [
        orgId, poId, number, supplierId, o.status, o.note, userId,
        o.sent === null ? null : userId,
        daysAgo(o.created),
        o.sent === null ? null : daysAgo(o.sent),
        o.sent === null ? null : daysAgo(o.sent),
        o.expected === null ? null : daysAgo(o.expected),
        o.received === null ? null : daysAgo(o.received),
        o.received === null ? null : userId,
      ],
    );
    let line = 0;
    for (const [sku, quantity] of o.lines) {
      const product = productIds.get(sku)!;
      line++;
      await tx.query(
        `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)`,
        [orgId, poId, line, product.id, quantity, product.cost],
      );
    }
    await tx.query(`INSERT INTO purchase_order_history (org_id, po_id, event, by_user, at) VALUES ($1, $2, 'created', $3, $4)`, [orgId, poId, userId, daysAgo(o.created)]);
    if (o.sent !== null) {
      await tx.query(`INSERT INTO purchase_order_history (org_id, po_id, event, by_user, at) VALUES ($1, $2, 'approved', $3, $4)`, [orgId, poId, userId, daysAgo(o.sent)]);
      await tx.query(`INSERT INTO purchase_order_history (org_id, po_id, event, by_user, at) VALUES ($1, $2, 'sent', $3, $4)`, [orgId, poId, userId, daysAgo(o.sent)]);
    }
    if (o.received !== null) {
      await tx.query(`INSERT INTO purchase_order_history (org_id, po_id, event, by_user, at) VALUES ($1, $2, 'received', $3, $4)`, [orgId, poId, userId, daysAgo(o.received)]);
    }
  }
  return { suppliers: data.suppliers.length, products: data.products.length, purchaseOrders: orders.length };
}
