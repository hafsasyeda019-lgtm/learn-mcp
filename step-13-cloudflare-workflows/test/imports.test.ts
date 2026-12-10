// Step 12: bulk order imports through Cloudflare Queues.
//
// Four kinds of test:
// 1. The CSV checks on their own (no Neon): the reader, the header and size
//    limits, and each row's values.
// 2. The whole path through /mcp: bulk_import_orders queues the rows, the
//    local queue delivers them to this Worker's queue() handler, and
//    get_import_status reports rows done and rows failed with reasons.
// 3. The consumer called directly with hand-made batches (createMessageBatch),
//    so each test controls exactly what is delivered and when:
//    - the same message delivered twice writes nothing new (at least once);
//    - a user removed or demoted mid-import: the remaining batches are refused;
//    - a message naming another company's import writes nowhere;
//    - the dead-letter consumer marks a stuck message's rows failed;
//    - an unreachable database retries the message instead of losing it.
// 4. Who may see what: only the user's own imports.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { forTenant } from "../src/db";
import {
  checkRow,
  DEAD_LETTER_REASON,
  handleImportBatch,
  IMPORT_DLQ,
  IMPORT_QUEUE,
  MAX_ROWS,
  parseCsv,
  prepareImport,
  recordImport,
  type ImportMessage,
  type RawRow,
} from "../src/imports";
import type { TenantContext } from "../src/tenant";
import { addMember, authDb, callToolAs, connectUser, makeEnterprise, seedCompany, sharedTenant, sqlAs, type Connected } from "./helpers";

const HEADER = "order_date,customer,product,quantity";

// ---- Helpers.

// The tenant context an import is recorded under (shared or enterprise tier).
const tenantOf = (c: Pick<Connected, "orgId" | "userId">, enterprise = false): TenantContext =>
  enterprise ? { ...sharedTenant(c), tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" } : sharedTenant(c);

// Records an import the way bulk_import_orders does, and builds its messages.
async function newImport(c: Pick<Connected, "orgId" | "userId">, csvRows: string[], enterprise = false) {
  const prepared = prepareImport([HEADER, ...csvRows].join("\n"));
  if (!prepared.ok) throw new Error(prepared.error);
  const importId = crypto.randomUUID();
  await forTenant(env, tenantOf(c, enterprise), (tx) => recordImport(tx, tenantOf(c, enterprise), importId, prepared.rows.length));
  const envelope = { orgId: c.orgId, userId: c.userId, requestId: crypto.randomUUID() };
  const messages: ImportMessage[] = prepared.messages.map((rows) => ({ v: 1, importId, envelope, rows }));
  return { importId, messages };
}

// Delivers messages to the Worker's queue() handler, as Cloudflare would,
// and returns what was acknowledged and what was sent back for a retry.
async function deliver(bodies: unknown[], queue = IMPORT_QUEUE) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: crypto.randomUUID(), timestamp: new Date(), body, attempts: 1 })),
  );
  const ctx = createExecutionContext();
  await worker.queue!(batch as MessageBatch<unknown>, env, ctx);
  return getQueueResult(batch, ctx);
}

// The import's rows as the owner sees them (no row-level security in the way).
const rowsOf = (orgId: string, importId: string, enterprise = false) =>
  sqlAs<{ row_number: number; status: string; order_ref: string | null; reason: string | null }>(
    "owner",
    `SELECT row_number, status, order_ref, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_number`,
    [orgId, importId],
    undefined,
    enterprise,
  );
const orderCount = async (orgId: string, enterprise = false) =>
  (await sqlAs<{ n: number }>("owner", `SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [orgId], undefined, enterprise))[0].n;
const importState = async (orgId: string, importId: string) =>
  (await sqlAs<{ status: string; refused_reason: string | null }>("owner", `SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2`, [orgId, importId]))[0];

const good = (n: number) => Array.from({ length: n }, (_, i) => `2026-11-${String((i % 28) + 1).padStart(2, "0")},Saddar Stationers,Stapler,${i + 1}`);

// ---- 1. The CSV checks.

describe("the CSV checks", () => {
  it("reads quoted fields, commas and quotes inside them, and CRLF line ends", () => {
    expect(parseCsv(`a,b\r\n"Acme, Inc.","He said ""hi"""\r\n\r\n`)).toEqual([["a", "b"], ["Acme, Inc.", 'He said "hi"']]);
  });

  it("needs the exact header, at least one row and at most the row limit", () => {
    expect(prepareImport("date,customer,product,qty\n2026-11-01,X,Y,1")).toMatchObject({ ok: false });
    expect(prepareImport(HEADER)).toMatchObject({ ok: false, error: expect.stringContaining("no rows") });
    const tooMany = [HEADER, ...good(MAX_ROWS + 1)].join("\n");
    expect(prepareImport(tooMany)).toMatchObject({ ok: false, error: expect.stringContaining(String(MAX_ROWS)) });
  });

  it("numbers rows as in a spreadsheet (header = 1) and cuts them into messages of 50", () => {
    const prepared = prepareImport([HEADER, ...good(120)].join("\n"));
    if (!prepared.ok) throw new Error(prepared.error);
    expect(prepared.rows[0].row).toBe(2);
    expect(prepared.messages.map((m) => m.length)).toEqual([50, 50, 20]);
    expect(prepared.messages[2].at(-1)?.row).toBe(121);
  });

  it("gives each bad row a reason the user can act on", () => {
    expect(checkRow(["2026-11-31", "A", "B", "1"])).toMatchObject({ ok: false, reason: expect.stringContaining("real date") });
    expect(checkRow(["2026-11-30", "A", "B", "0"])).toMatchObject({ ok: false, reason: expect.stringContaining("quantity") });
    expect(checkRow(["2026-11-30", "A", "B", "2.5"])).toMatchObject({ ok: false });
    expect(checkRow(["2026-11-30", "", "B", "1"])).toMatchObject({ ok: false, reason: expect.stringContaining("customer") });
    expect(checkRow(["2026-11-30", "A", "B"])).toMatchObject({ ok: false, reason: expect.stringContaining("comma") });
    expect(checkRow([" 2026-11-30 ", " A ", " B ", " 3 "])).toEqual({ ok: true, orderDate: "2026-11-30", customer: "A", product: "B", quantity: 3 });
  });
});

// ---- 2 to 4: against the step-13-dev Neon branch.

let admin: Connected; // company A (shared tier): its owner, so an admin
let other: Connected; // company B (enterprise tier): a different company

beforeAll(async () => {
  admin = await connectUser({ name: "Importer A" });
  other = await connectUser({ name: "Importer B" });
  await seedCompany(admin.orgId);
  await makeEnterprise(other.orgId);
  await seedCompany(other.orgId, true);
});

describe("bulk_import_orders and get_import_status, end to end", () => {
  it("queues the rows, returns at once, then reports done and failed rows with reasons", async () => {
    const before = await orderCount(admin.orgId);
    const csv = [
      HEADER,
      "2026-11-03,Saddar Stationers,Stapler,2", // row 2: good
      "2026-11-04,orders@alnoor.example,A5 Notebook,5", // row 3: good (customer by email)
      "2026-02-30,Saddar Stationers,Stapler,1", // row 4: not a real date
      "2026-11-05,Nobody Ltd,Stapler,1", // row 5: unknown customer
      '2026-11-06,"Saddar Stationers",Gel Pen (Blue),12', // row 6: good (quoted)
      "2026-11-07,Saddar Stationers,Stapler", // row 7: a missing value
    ].join("\n");
    const started = await callToolAs(admin.token, "bulk_import_orders", { csv, file_name: "history.csv" });
    expect(started.isError).toBeFalsy();
    expect(started.structuredContent).toMatchObject({ total_rows: 6, batches: 1, state: "queued" });
    const importId = started.structuredContent.import_id;

    // The local queue delivers to this Worker's queue() handler after its
    // batch timeout; poll the way the model would.
    let status: any;
    for (let i = 0; i < 40; i++) {
      status = (await callToolAs(admin.token, "get_import_status", { import_id: importId })).structuredContent;
      if (status.state !== "running") break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(status).toMatchObject({ state: "finished", total_rows: 6, rows_done: 3, rows_failed: 3, rows_waiting: 0, file_name: "history.csv" });
    expect(status.failures.map((f: any) => f.row)).toEqual([4, 5, 7]);
    expect(status.failures[0].reason).toContain("real date");
    expect(status.failures[1].reason).toContain("No customer");
    expect(await orderCount(admin.orgId)).toBe(before + 3);

    // Without an ID: the latest import.
    const latest = await callToolAs(admin.token, "get_import_status", {});
    expect(latest.structuredContent.import_id).toBe(importId);
  });

  it("refuses a wrong header or an oversized file before anything is queued", async () => {
    const wrong = await callToolAs(admin.token, "bulk_import_orders", { csv: "date,who,what,how_many\n2026-11-01,A,B,1" });
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toContain(HEADER);
    const big = await callToolAs(admin.token, "bulk_import_orders", { csv: [HEADER, ...good(MAX_ROWS + 1)].join("\n") });
    expect(big.isError).toBe(true);
  });

  it("is for company admins only", async () => {
    const m = await connectUser({ name: "Plain member" });
    await addMember(admin.orgId, m.userId, "member");
    const email = (await authDb().prepare(`SELECT email FROM user WHERE id = ?`).bind(m.userId).first<{ email: string }>())!.email;
    const mInA = await connectUser({ existingEmail: email, companyName: "Importer A's company" });
    const reply = await callToolAs(mInA.token, "bulk_import_orders", { csv: [HEADER, ...good(1)].join("\n") });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("403");
  });
});

describe("the consumer: at-least-once delivery", () => {
  it("the same message delivered twice writes each order once", async () => {
    const before = await orderCount(admin.orgId);
    const { importId, messages } = await newImport(admin, [...good(3), "2026-11-09,Nobody Ltd,Stapler,1"]);

    const first = await deliver([messages[0]]);
    expect(first.explicitAcks).toHaveLength(1);
    const second = await deliver([messages[0]]); // a repeat delivery
    expect(second.explicitAcks).toHaveLength(1);
    expect(second.retryMessages).toEqual([]);

    expect(await orderCount(admin.orgId)).toBe(before + 3);
    const rows = await rowsOf(admin.orgId, importId);
    expect(rows.map((r) => r.status)).toEqual(["done", "done", "done", "failed"]);
  });

  it("two copies delivered in the SAME batch still write each order once", async () => {
    const before = await orderCount(admin.orgId);
    const { importId, messages } = await newImport(admin, good(2));
    const result = await deliver([messages[0], messages[0]]);
    expect(result.explicitAcks).toHaveLength(2);
    expect(await orderCount(admin.orgId)).toBe(before + 2);
    expect(await rowsOf(admin.orgId, importId)).toHaveLength(2);
  });

  it("acknowledges each message on its own: a bad body doesn't re-run the good one", async () => {
    const { importId, messages } = await newImport(admin, good(1));
    const result = await deliver([{ not: "ours" }, messages[0]]);
    expect(result.explicitAcks).toHaveLength(2);
    expect(result.retryMessages).toEqual([]);
    expect(await rowsOf(admin.orgId, importId)).toHaveLength(1);
  });
});

describe("the consumer: authority at run time", () => {
  // A second admin of company A, so they can be removed or demoted mid-import.
  async function secondAdmin(): Promise<Pick<Connected, "orgId" | "userId">> {
    const u = await connectUser({ name: "Second admin" });
    await addMember(admin.orgId, u.userId, "admin");
    return { orgId: admin.orgId, userId: u.userId };
  }

  it("a user removed mid-import: the remaining batches are refused, with a reason", async () => {
    const leaver = await secondAdmin();
    const { importId, messages } = await newImport(leaver, good(60)); // two messages: 50 + 10
    await deliver([messages[0]]);
    expect(await rowsOf(admin.orgId, importId)).toHaveLength(50);

    await authDb().prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(leaver.orgId, leaver.userId).run();
    const before = await orderCount(admin.orgId);
    const result = await deliver([messages[1]]);
    expect(result.explicitAcks).toHaveLength(1); // refused, not retried
    expect(await orderCount(admin.orgId)).toBe(before); // nothing written
    expect(await rowsOf(admin.orgId, importId)).toHaveLength(50);
    expect(await importState(admin.orgId, importId)).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("no longer a member") });
  });

  it("an admin demoted mid-import: the remaining batches are refused", async () => {
    const demoted = await secondAdmin();
    const { importId, messages } = await newImport(demoted, good(60));
    await deliver([messages[0]]);
    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(demoted.orgId, demoted.userId).run();
    const before = await orderCount(admin.orgId);
    await deliver([messages[1]]);
    expect(await orderCount(admin.orgId)).toBe(before);
    expect(await importState(admin.orgId, importId)).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("no longer a company admin") });
  });
});

describe("the consumer: tenant isolation", () => {
  it("a message whose envelope names company A but carries B's import writes nowhere", async () => {
    const { importId: bImport, messages } = await newImport(other, good(2), true);
    const forged: ImportMessage = { ...messages[0], envelope: { ...messages[0].envelope, orgId: admin.orgId, userId: admin.userId } };
    const [beforeA, beforeB] = [await orderCount(admin.orgId), await orderCount(other.orgId, true)];
    const result = await deliver([forged]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(await orderCount(admin.orgId)).toBe(beforeA);
    expect(await orderCount(other.orgId, true)).toBe(beforeB);
    expect(await rowsOf(other.orgId, bImport, true)).toHaveLength(0);
  });

  it("a user of A can't write into B by putting B's company in the envelope", async () => {
    const { messages } = await newImport(other, good(1), true);
    const forged: ImportMessage = { ...messages[0], envelope: { ...messages[0].envelope, userId: admin.userId } };
    const beforeB = await orderCount(other.orgId, true);
    await deliver([forged]);
    expect(await orderCount(other.orgId, true)).toBe(beforeB);
  });

  it("an enterprise company's import lands in its own database only", async () => {
    const [beforeA, beforeB] = [await orderCount(admin.orgId), await orderCount(other.orgId, true)];
    const { importId, messages } = await newImport(other, good(2), true);
    await deliver(messages);
    expect(await orderCount(other.orgId, true)).toBe(beforeB + 2);
    expect(await orderCount(admin.orgId)).toBe(beforeA);
    expect(await rowsOf(other.orgId, importId, true)).toHaveLength(2);
    // Nothing for B in the shared database.
    expect(await sqlAs("owner", `SELECT 1 FROM imports WHERE org_id = $1`, [other.orgId])).toHaveLength(0);
  });

  it("a customer of another company is 'not found', never written", async () => {
    // A name no company in the demo has: createOrder only looks in A.
    const { importId, messages } = await newImport(admin, ["2026-11-10,Only In B Ltd,Stapler,1"]);
    await deliver(messages);
    const [row] = await rowsOf(admin.orgId, importId);
    expect(row).toMatchObject({ status: "failed", reason: expect.stringContaining("No customer") });
  });

  it("get_import_status shows only the signed-in user's own imports", async () => {
    const { importId } = await newImport(admin, good(1));
    const fromB = await callToolAs(other.token, "get_import_status", { import_id: importId });
    expect(fromB.isError).toBe(true);
    expect(fromB.content[0].text).toContain("No import with that ID");
  });
});

describe("retries and the dead-letter queue", () => {
  it("an unreachable database retries the message instead of losing it", async () => {
    const { importId, messages } = await newImport(admin, good(1));
    const broken = { ...env, HYPERDRIVE: { ...env.HYPERDRIVE, connectionString: "postgresql://nobody:x@127.0.0.1:9/none" } } as typeof env;
    const batch = createMessageBatch(IMPORT_QUEUE, [{ id: "m-retry", timestamp: new Date(), body: messages[0], attempts: 1 }]);
    const ctx = createExecutionContext();
    const outcomes = await handleImportBatch(batch as MessageBatch<unknown>, broken);
    const result = await getQueueResult(batch, ctx);
    expect(outcomes["m-retry"]).toBe("retry");
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m-retry"]);
    expect(await rowsOf(admin.orgId, importId)).toHaveLength(0);
  });

  it("the dead-letter consumer marks a stuck message's rows failed, so the import finishes", async () => {
    const { importId, messages } = await newImport(admin, good(3));
    // Row 2 was written before the trouble began; rows 3 and 4 never were.
    const partial: ImportMessage = { ...messages[0], rows: messages[0].rows.slice(0, 1) as RawRow[] };
    await deliver([partial]);
    await deliver([messages[0]], IMPORT_DLQ);
    const rows = await rowsOf(admin.orgId, importId);
    expect(rows.map((r) => [r.row_number, r.status])).toEqual([[2, "done"], [3, "failed"], [4, "failed"]]);
    expect(rows[1].reason).toBe(DEAD_LETTER_REASON);
    const status = await callToolAs(admin.token, "get_import_status", { import_id: importId });
    expect(status.structuredContent).toMatchObject({ state: "finished", rows_done: 1, rows_failed: 2 });
  });
});
