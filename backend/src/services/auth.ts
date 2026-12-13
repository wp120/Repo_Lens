import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request } from "express";
import type { User } from "../generated/prisma/client.js";
import { demoAccountConfig } from "../config/demoAccounts.js";
import { prisma } from "../database/prisma.js";

const bcryptRounds = 12;

export interface PublicUser {
  id: string;
  email: string;
  createdAt: string;
  isDemo: boolean;
}

export interface SessionUserRecord {
  id: string;
  email: string;
  createdAt: Date;
  isDemo: boolean;
  demoLeaseId: string | null;
  demoLeaseExpiresAt: Date | null;
}

export class DemoAccountRestrictedError extends Error {
  constructor() {
    super("Demo accounts can't sign in directly. Use Try Demo instead.");
    this.name = "DemoAccountRestrictedError";
  }
}

export async function registerUser(
  email: string,
  password: string,
  request: Request,
): Promise<PublicUser> {
  const passwordHash = await bcrypt.hash(password, bcryptRounds);
  const user = await prisma.user.create({
    data: { email, passwordHash },
    select: { id: true, email: true, isDemo: true, createdAt: true },
  });

  await establishSession(request, user.id);
  return toPublicUser(user);
}

export async function loginUser(
  email: string,
  password: string,
  request: Request,
): Promise<PublicUser | null> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      isDemo: true,
      createdAt: true,
    },
  });

  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return null;
  }

  if (demoAccountConfig.restrictDemoAccounts && user.isDemo) {
    throw new DemoAccountRestrictedError();
  }

  await establishSession(request, user.id);
  return toPublicUser(user);
}

export async function findSessionUser(
  userId: string,
): Promise<SessionUserRecord | null> {
  return prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      createdAt: true,
      isDemo: true,
      demoLeaseId: true,
      demoLeaseExpiresAt: true,
    },
  });
}

export function establishSession(
  request: Request,
  userId: string,
  options: { demoLeaseId?: string } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    request.session.regenerate((regenerateError) => {
      if (regenerateError) {
        reject(regenerateError);
        return;
      }
      request.session.userId = userId;
      request.session.csrfToken = randomBytes(32).toString("hex");
      if (options.demoLeaseId) {
        request.session.demoLeaseId = options.demoLeaseId;
      }
      request.session.save((saveError) => {
        if (saveError) reject(saveError);
        else resolve();
      });
    });
  });
}

export function toPublicUser(
  user: Pick<User, "id" | "email" | "createdAt" | "isDemo">,
): PublicUser {
  return {
    id: user.id,
    email: user.email,
    createdAt: user.createdAt.toISOString(),
    isDemo: user.isDemo,
  };
}
