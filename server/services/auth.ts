import { intakeView } from "./intake";
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { ObjectId } from "mongodb";
import type { Actor } from "../common";
import { conflict, invalid } from "../common";
import { isDuplicateKey, type Collections, type UserDoc } from "../db";
import { ensureSample } from "./receiving";

export const SESSION_DAYS = 30;

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, 32, SCRYPT, (error, key) => (error ? reject(error) : resolve(key))),
  );
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${(await derive(password, salt)).toString("base64")}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [, salt, key] = stored.split("$");
  return timingSafeEqual(await derive(password, Buffer.from(salt!, "base64")), Buffer.from(key!, "base64"));
}

// Compared against when the email is unknown, so timing does not reveal who has an account.
const decoy = hashPassword(randomBytes(16).toString("hex"));

const tokenId = (token: string) => createHash("sha256").update(token).digest("hex");

/** No 0/O or 1/I/L: the code gets read out loud across a warehouse. */
function newInviteCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join("");
}

async function startSession(db: Collections, userId: ObjectId): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.sessions.insertOne({ _id: tokenId(token), userId, expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000) });
  return token;
}

const toActor = (u: UserDoc): Actor => ({ userId: u._id, teamId: u.teamId, name: u.name, role: u.role });

export async function register(
  db: Collections,
  input: { name: string; email: string; password: string; teamName: string; inviteCode: string; signupCode: string },
  requiredCode: string | null,
  ip: string,
): Promise<string> {
  // Per address, so someone guessing codes can't lock everyone else out of signing up.
  const guesses = `signup|${ip}`;
  refuseIfLocked(guesses, "Too many wrong codes. Wait 15 minutes, then try again.");
  const code = input.inviteCode.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const joining = code ? await db.teams.findOne({ inviteCode: code }) : null;
  if (code && !joining) {
    countFailure(guesses);
    throw invalid("That invite code doesn't match a team. Check it with the person who sent it.");
  }
  if (!joining && requiredCode && !sameText(input.signupCode, requiredCode)) {
    countFailure(guesses);
    throw invalid("That setup code isn't right. It was chosen by whoever set up this Stockroom.");
  }

  const user: UserDoc = {
    _id: new ObjectId(),
    teamId: joining?._id ?? new ObjectId(),
    role: joining ? "member" : "owner",
    name: input.name,
    email: input.email,
    passwordHash: await hashPassword(input.password),
    createdAt: new Date(),
  };
  if (!joining) {
    if (await db.users.findOne({ email: input.email }, { projection: { _id: 1 } })) throw emailTaken();
    await db.teams.insertOne({
      _id: user.teamId,
      name: input.teamName || `${input.name}'s team`,
      inviteCode: newInviteCode(),
      createdAt: new Date(),
    });
  }
  try {
    await db.users.insertOne(user);
  } catch (error) {
    if (!joining) await db.teams.deleteOne({ _id: user.teamId });
    throw isDuplicateKey(error) ? emailTaken() : error;
  }
  await ensureSample(db, user.teamId);
  return startSession(db, user._id);
}

const emailTaken = () => conflict("An account with this email already exists. Sign in instead.");

/** Slows down guessing. Kept in memory, so it is per server process. */
const failures = new Map<string, { count: number; until: number }>();
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;

function refuseIfLocked(key: string, message: string): void {
  const past = failures.get(key);
  if (past && past.until > Date.now() && past.count >= MAX_FAILURES) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message });
}

function countFailure(key: string): void {
  const now = Date.now();
  if (failures.size > 10_000) for (const [k, f] of failures) if (f.until < now) failures.delete(k);
  const past = failures.get(key);
  failures.set(key, { count: past && past.until > now ? past.count + 1 : 1, until: now + WINDOW_MS });
}

function sameText(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export async function login(db: Collections, input: { email: string; password: string }, ip: string): Promise<string> {
  const key = `${input.email}|${ip}`;
  refuseIfLocked(key, "Too many wrong passwords. Wait 15 minutes, then try again.");
  const user = await db.users.findOne({ email: input.email });
  const ok = await passwordMatches(input.password, user?.passwordHash ?? (await decoy));
  if (!user || !ok) {
    countFailure(key);
    throw new TRPCError({ code: "UNAUTHORIZED", message: "That email and password don't match." });
  }
  failures.delete(key);
  await ensureSample(db, user.teamId);
  return startSession(db, user._id);
}

export async function actorFromToken(db: Collections, token: string | undefined): Promise<Actor | null> {
  if (!token) return null;
  const session = await db.sessions.findOne({ _id: tokenId(token), expiresAt: { $gt: new Date() } });
  const user = session && (await db.users.findOne({ _id: session.userId }));
  return user ? toActor(user) : null;
}

export async function logout(db: Collections, token: string | undefined): Promise<void> {
  if (token) await db.sessions.deleteOne({ _id: tokenId(token) });
}

export async function account(db: Collections, actor: Actor) {
  const [team, user, members] = await Promise.all([
    db.teams.findOne({ _id: actor.teamId }),
    db.users.findOne({ _id: actor.userId }),
    db.users.find({ teamId: actor.teamId }).sort({ createdAt: 1 }).toArray(),
  ]);
  return {
    name: actor.name,
    email: user?.email ?? "",
    role: actor.role,
    teamName: team?.name ?? "",
    inviteCode: actor.role === "owner" ? (team?.inviteCode ?? null) : null,
    emailIntake: intakeView(team),
    members: members.map((m) => ({ id: m._id.toHexString(), name: m.name, role: m.role })),
  };
}

export async function replaceInviteCode(db: Collections, actor: Actor): Promise<void> {
  if (actor.role !== "owner") throw new TRPCError({ code: "FORBIDDEN", message: "Only the team owner can change the invite code." });
  await db.teams.updateOne({ _id: actor.teamId }, { $set: { inviteCode: newInviteCode() } });
}
