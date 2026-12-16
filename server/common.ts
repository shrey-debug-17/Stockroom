import { TRPCError } from "@trpc/server";
import { ObjectId } from "mongodb";
import type { Stamp } from "./db";

/** The signed-in person. Every service call takes one, and every query filters on its teamId. */
export interface Actor {
  userId: ObjectId;
  teamId: ObjectId;
  name: string;
  role: "owner" | "member";
}

export const stamp = (actor: Actor): Stamp => ({ userId: actor.userId, name: actor.name, at: new Date() });

export const stampView = (s: Stamp) => ({ name: s.name, at: s.at.toISOString() });
export type StampView = ReturnType<typeof stampView>;

const fail = (code: TRPCError["code"]) => (message: string) => new TRPCError({ code, message });
export const notFound = fail("NOT_FOUND");
export const conflict = fail("CONFLICT");
export const invalid = fail("BAD_REQUEST");
