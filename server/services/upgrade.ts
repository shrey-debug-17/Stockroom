import type { ObjectId } from "mongodb";
import { statusKind } from "../../shared/challanSheet";
import type { Actor } from "../common";
import type { Collections } from "../db";
import { applyChallan } from "./challans";
import { addEarlierReceipts } from "./stock";

/**
 * Stock is worked out from receipts and challans, which never change here. When the rules for
 * working it out change (how products are told apart, which challans count), each team's stock is
 * rebuilt once from those records. Rebuilding again gives the same result.
 *
 * 2: products are known by the invoice line's code and named from its description; "returnable"
 *    is no longer a trial.
 */
export const STOCK_VERSION = 2;

export async function rebuildStock(db: Collections, teamId: ObjectId): Promise<{ receipts: number; challans: number }> {
  await Promise.all([db.stockMoves.deleteMany({ teamId }), db.products.deleteMany({ teamId }), db.stock.deleteMany({ teamId })]);
  const { added } = await addEarlierReceipts(db, teamId);
  const challans = await db.challans.find({ teamId }).sort({ date: 1, _id: 1 }).toArray();
  for (const c of challans) {
    const actor: Actor = { userId: c.updated.userId, teamId, name: c.updated.name, role: "member" };
    const parsed = {
      number: c.number,
      date: c.date,
      company: c.company,
      status: c.status,
      statusKind: statusKind(c.status),
      salesPerson: c.salesPerson,
      lines: c.lines.map(({ key, model, qty, serials, rows, note }) => ({ key, model, qty, serials, rows, note })),
    };
    await db.transaction((session) => applyChallan(db, session, actor, c.updated, parsed, c.importId));
  }
  await db.teams.updateOne({ _id: teamId }, { $set: { stockVersion: STOCK_VERSION } });
  return { receipts: added, challans: challans.length };
}

/** Rebuilds stock for every team built with older rules. Run when the server starts. */
export async function upgradeStock(db: Collections): Promise<string[]> {
  const teams = await db.teams.find({ $or: [{ stockVersion: { $exists: false } }, { stockVersion: { $lt: STOCK_VERSION } }] }, { projection: { _id: 1 } }).toArray();
  const done: string[] = [];
  for (const t of teams) {
    const r = await rebuildStock(db, t._id);
    done.push(`${r.receipts} receipts, ${r.challans} challans`);
  }
  return done;
}
