// Stock-count imports through Cloudflare Queues (an extra).
//
// 1. The CSV checks on their own (no Neon).
// 2. The whole path through /mcp: import_stock_count (after the manager
//    confirms) queues the rows, the local queue delivers them to this
//    Worker's queue() handler, and get_import_status reports rows done and
//    rows failed with reasons.
// 3. The consumer called directly with hand-made batches (createMessageBatch):
//    - the same message delivered twice counts nothing twice (at least once);
//    - a manager demoted mid-import: the remaining batches are refused;
//    - a message naming another company's import writes nowhere;
//    - the dead-letter consumer marks a stuck message's rows failed;
//    - an unreachable database retries the message instead of losing it.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { checkRow, DEAD_LETTER_REASON, handleImportBatch, IMPORT_DLQ, IMPORT_QUEUE, MAX_ROWS, parseCsv, prepareImport, recordImport, type ImportMessage } from "../src/imports";
import { addMember, authDb, callToolAs, callToolOnceAs, connectUser, seedCompany, sharedTenant, sqlAs, type Connected } from "./helpers";

const HEADER = "sku,counted_quantity";

let manager: Connected;
let other: Connected; // a manager of another company

const stockOf = async (orgId: string, sku: string): Promise<number> =>
  (await sqlAs<{ n: number }>("owner", `SELECT s.on_hand AS n FROM stock_on_hand s JOIN products p USING (org_id, product_id) WHERE p.org_id = $1 AND p.sku = $2`, [orgId, sku]))[0].n;

// Records an import for `c` and returns the queue messages for its CSV.
async function newImport(c: Connected, csv: string): Promise<ImportMessage[]> {
  const prepared = prepareImport(csv);
  if (!prepared.ok) throw new Error(prepared.error);
  const importId = crypto.randomUUID();
  await forTenant(env, sharedTenant(c), (tx) => recordImport(tx, sharedTenant(c), importId, prepared.rows.length));
  return prepared.messages.map((rows) => ({ v: 1, importId, envelope: { orgId: c.orgId, userId: c.userId, requestId: crypto.randomUUID() }, rows }));
}

async function deliver(queue: string, messages: ImportMessage[]) {
  const batch = createMessageBatch(queue, messages.map((body, i) => ({ id: `m-${i}-${crypto.randomUUID()}`, timestamp: new Date(), body, attempts: 1 })));
  const ctx = createExecutionContext();
  const outcomes = await handleImportBatch(batch as MessageBatch<unknown>, env);
  await getQueueResult(batch, ctx);
  return Object.values(outcomes);
}

const statusOf = async (c: Connected, importId: string) => (await callToolAs(c.token, "get_import_status", { import_id: importId })).structuredContent;

beforeAll(async () => {
  manager = await connectUser({ name: "Import Manager" });
  other = await connectUser({ name: "Other Company" });
  await seedCompany(manager.orgId, "a");
  await seedCompany(other.orgId, "a"); // the same SKUs, on purpose
});

describe("the CSV checks", () => {
  it("reads quoted fields, commas and line ends", () => {
    expect(parseCsv('sku,counted_quantity\r\n"A4-500",3\n"X,Y",""""\n\n')).toEqual([["sku", "counted_quantity"], ["A4-500", "3"], ["X,Y", '"']]);
  });

  it("refuses a wrong header, an empty file and too many rows", () => {
    expect(prepareImport("product,qty\nA4-500,1")).toMatchObject({ ok: false });
    expect(prepareImport(HEADER)).toMatchObject({ ok: false });
    const big = [HEADER, ...Array.from({ length: MAX_ROWS + 1 }, () => "A4-500,1")].join("\n");
    expect(prepareImport(big)).toMatchObject({ ok: false });
  });

  it("splits rows into messages of 50, numbered as in the file", () => {
    const prepared = prepareImport([HEADER, ...Array.from({ length: 120 }, (_, i) => `SKU-${i},1`)].join("\n"));
    if (!prepared.ok) throw new Error(prepared.error);
    expect(prepared.messages.map((m) => m.length)).toEqual([50, 50, 20]);
    expect(prepared.rows[0].row).toBe(2); // the header is row 1
  });

  it("checks each row's values", () => {
    expect(checkRow(["a4-500", " 12 "])).toEqual({ ok: true, sku: "A4-500", counted: 12 });
    expect(checkRow(["A4-500", "-1"])).toMatchObject({ ok: false });
    expect(checkRow(["A4-500", "1.5"])).toMatchObject({ ok: false });
    expect(checkRow(["", "1"])).toMatchObject({ ok: false });
    expect(checkRow(["A4-500"])).toMatchObject({ ok: false });
  });
});

describe("the whole path through /mcp", () => {
  it("asks first, then counts each product, and reports failed rows with reasons", async () => {
    const csv = [HEADER, "A4-500,31", "STAP-26,16", "NOPE-1,4", "PEN-BL,lots"].join("\n");
    const first = await callToolOnceAs(manager.token, "import_stock_count", { csv, file_name: "december-count.csv" });
    expect(first.content[0].text).toMatch(/^Confirmation needed/);
    expect(first.content[0].text).toContain("REPLACE");

    const started = await callToolAs(manager.token, "import_stock_count", { csv, file_name: "december-count.csv" });
    expect(started.isError).toBeFalsy();
    const importId = started.structuredContent.import_id;
    let status: any;
    for (let i = 0; i < 30; i++) {
      status = await statusOf(manager, importId);
      if (status.state !== "running") break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(status).toMatchObject({ state: "finished", total_rows: 4, rows_done: 2, rows_failed: 2, file_name: "december-count.csv" });
    expect(status.products_changed).toBe(1); // STAP-26 was already 16
    expect(status.failures.map((f: any) => f.row)).toEqual([4, 5]);
    expect(status.failures[0].reason).toContain("No product");
    expect(await stockOf(manager.orgId, "A4-500")).toBe(31);
    expect(await stockOf(other.orgId, "A4-500")).toBe(25); // the other company's same SKU is untouched
  });

  it("staff can't import", async () => {
    const s = await connectUser({ name: "Import Clerk" });
    await addMember(manager.orgId, s.userId, "member");
    const email = (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(s.userId).first<{ email: string }>())!.email;
    const clerk = await connectUser({ existingEmail: email, companyName: "Import Manager's company" });
    const reply = await callToolAs(clerk.token, "import_stock_count", { csv: `${HEADER}\nA4-500,1` });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("403");
  });

  it("another user can't see the import", async () => {
    const mine = await newImport(manager, `${HEADER}\nA4-500,31`);
    const reply = await callToolAs(other.token, "get_import_status", { import_id: mine[0].importId });
    expect(reply.isError).toBe(true);
  });
});

describe("the consumer", () => {
  it("delivered twice, a message counts nothing twice", async () => {
    const [message] = await newImport(manager, `${HEADER}\nMRK-WB,10\nFILE-BX,30`);
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual(["written"]);
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual(["written"]);
    const s = await statusOf(manager, message.importId);
    expect(s).toMatchObject({ rows_done: 2, rows_failed: 0, state: "finished" });
    expect(await stockOf(manager.orgId, "MRK-WB")).toBe(10);
    const [{ n }] = await sqlAs<{ n: number }>("owner", `SELECT count(*)::int AS n FROM stock_movements WHERE org_id = $1 AND source_ref LIKE $2`, [manager.orgId, `import:${message.importId}:%`]);
    expect(n).toBe(2);
  });

  it("a manager demoted mid-import: the remaining rows are refused, with a reason", async () => {
    const second = await connectUser({ name: "Second Manager" });
    await addMember(manager.orgId, second.userId, "admin");
    const email = (await authDb().prepare(`SELECT email FROM "user" WHERE id = ?`).bind(second.userId).first<{ email: string }>())!.email;
    const m2 = await connectUser({ existingEmail: email, companyName: "Import Manager's company" });
    // 60 rows make two messages. One real count, then rows that fail their
    // check at once, so the test stays quick over a slow link to Neon.
    const rows = ["A5-NB,100", ...Array.from({ length: 59 }, () => "A5-NB,not-a-number")];
    const messages = await newImport(m2, [HEADER, ...rows].join("\n"));
    expect(messages).toHaveLength(2);
    expect(await deliver(IMPORT_QUEUE, [messages[0]])).toEqual(["written"]);
    await authDb().prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`).bind(manager.orgId, m2.userId).run();
    expect(await deliver(IMPORT_QUEUE, [messages[1]])).toEqual(["refused"]);
    expect((await statusOf(m2, messages[0].importId)).state).toBe("refused");
    const [row] = await sqlAs<{ status: string; refused_reason: string }>("owner", `SELECT status, refused_reason FROM stock_imports WHERE org_id = $1 AND import_id = $2`, [manager.orgId, messages[0].importId]);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toContain("no longer a manager");
  }, 180_000);

  it("a message naming another company's import, with this company's envelope, writes nowhere", async () => {
    const [theirs] = await newImport(other, `${HEADER}\nA4-500,1`);
    const forged: ImportMessage = { ...theirs, envelope: { ...theirs.envelope, orgId: manager.orgId, userId: manager.userId } };
    expect(await deliver(IMPORT_QUEUE, [forged])).toEqual(["ignored"]);
    expect(await stockOf(other.orgId, "A4-500")).toBe(25);
  });

  it("the dead-letter consumer marks a stuck message's rows failed, so the import finishes", async () => {
    const [message] = await newImport(manager, `${HEADER}\nA4-500,1\nA5-NB,1`);
    expect(await deliver(IMPORT_DLQ, [message])).toEqual(["written"]);
    const s = await statusOf(manager, message.importId);
    expect(s).toMatchObject({ state: "finished", rows_failed: 2 });
    expect(s.failures[0].reason).toBe(DEAD_LETTER_REASON);
  });

  it("an unreachable database retries the message instead of losing it", async () => {
    const [message] = await newImport(manager, `${HEADER}\nA4-500,2`);
    const broken = { ...env, HYPERDRIVE: { connectionString: "postgres://nobody:wrong@127.0.0.1:1/none" } as Hyperdrive };
    const batch = createMessageBatch(IMPORT_QUEUE, [{ id: "m-retry", timestamp: new Date(), body: message, attempts: 1 }]);
    const ctx = createExecutionContext();
    const outcomes = await handleImportBatch(batch as MessageBatch<unknown>, broken);
    const result = await getQueueResult(batch, ctx);
    expect(outcomes["m-retry"]).toBe("retry");
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["m-retry"]);
  });
});
