import type { NextFunction, Request, RequestHandler } from "express";
import {
  getSessionCookieOptions,
  sessionCookieName,
} from "../config/session.js";
import { demoAccountConfig } from "../config/demoAccounts.js";
import { Prisma } from "../generated/prisma/client.js";
import {
  DemoAccountRestrictedError,
  establishSession,
  findSessionUser,
  loginUser,
  registerUser,
  toPublicUser,
  type PublicUser,
} from "../services/auth.js";
import { credentialsSchema } from "../services/authValidation.js";
import {
  allocateDemoAccount,
  checkDemoLease,
  releaseDemoLease,
} from "../services/demoAccounts.js";

export const getCurrentUser: RequestHandler = async (
  request,
  response,
  next,
) => {
  const demo = { enabled: demoAccountConfig.restrictDemoAccounts };

  try {
    if (!request.session.userId) {
      response.status(200).json({ user: null, demo });
      return;
    }

    const sessionUser = await findSessionUser(request.session.userId);
    if (!sessionUser) {
      destroySession(request, next, () =>
        response.status(200).json({ user: null, demo }),
      );
      return;
    }

    const leaseStatus = await checkDemoLease(
      sessionUser,
      request.session.demoLeaseId,
    );
    if (leaseStatus === "invalid") {
      destroySession(request, next, () =>
        response
          .status(200)
          .json({ user: null, demo, sessionEnded: "demo_expired" }),
      );
      return;
    }

    response.json({ user: toPublicUser(sessionUser), demo });
  } catch (error) {
    next(error);
  }
};

export const register: RequestHandler = async (request, response, next) => {
  const parsed = credentialsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      error: "Check the email and password and try again.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const user = await registerUser(
      parsed.data.email,
      parsed.data.password,
      request,
    );
    response.status(201).json({ user });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      response
        .status(409)
        .json({ error: "An account with this email already exists." });
      return;
    }
    next(error);
  }
};

export const login: RequestHandler = async (request, response, next) => {
  const parsed = credentialsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      error: "Enter a valid email address and password.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const user = await loginUser(
      parsed.data.email,
      parsed.data.password,
      request,
    );
    if (!user) {
      response.status(401).json({ error: "Invalid email or password." });
      return;
    }
    response.json({ user });
  } catch (error) {
    if (error instanceof DemoAccountRestrictedError) {
      response.status(403).json({
        error: error.message,
        code: "DEMO_ACCOUNT_RESTRICTED",
      });
      return;
    }
    next(error);
  }
};

export const startDemo: RequestHandler = async (request, response, next) => {
  if (!demoAccountConfig.restrictDemoAccounts) {
    response
      .status(404)
      .json({ error: "Demo mode is not enabled.", code: "DEMO_DISABLED" });
    return;
  }

  try {
    const existing = await findReusableDemoSession(request);
    if (existing) {
      response.json({ user: existing });
      return;
    }

    const allocation = await allocateDemoAccount();
    if (!allocation) {
      response.setHeader("Retry-After", "60");
      response.status(503).json({
        error: "All demo accounts are in use. Try again in a few minutes.",
        code: "DEMO_UNAVAILABLE",
      });
      return;
    }

    try {
      await establishSession(request, allocation.userId, {
        demoLeaseId: allocation.leaseId,
      });
    } catch (error) {
      await releaseDemoLease(allocation.userId, allocation.leaseId).catch(
        () => undefined,
      );
      throw error;
    }

    const sessionUser = await findSessionUser(allocation.userId);
    if (!sessionUser) {
      await releaseDemoLease(allocation.userId, allocation.leaseId).catch(
        () => undefined,
      );
      response.status(503).json({
        error: "All demo accounts are in use. Try again in a few minutes.",
        code: "DEMO_UNAVAILABLE",
      });
      return;
    }

    response.json({ user: toPublicUser(sessionUser) });
  } catch (error) {
    next(error);
  }
};

export const logout: RequestHandler = async (request, response, next) => {
  const userId = request.session.userId;
  const leaseId = request.session.demoLeaseId;

  try {
    if (userId && leaseId) {
      // Best effort: a failed release must not prevent the session ending.
      await releaseDemoLease(userId, leaseId).catch(() => undefined);
    }

    request.session.destroy((error) => {
      if (error) {
        next(error);
        return;
      }
      response.clearCookie(sessionCookieName, getSessionCookieOptions());
      response.status(204).end();
    });
  } catch (error) {
    next(error);
  }
};

async function findReusableDemoSession(
  request: Request,
): Promise<PublicUser | null> {
  const userId = request.session.userId;
  const leaseId = request.session.demoLeaseId;
  if (!userId || !leaseId) return null;

  const sessionUser = await findSessionUser(userId);
  if (!sessionUser || !sessionUser.isDemo) return null;

  const leaseStatus = await checkDemoLease(sessionUser, leaseId);
  return leaseStatus === "ok" ? toPublicUser(sessionUser) : null;
}

function destroySession(
  request: Request,
  next: NextFunction,
  onDestroyed: () => void,
): void {
  request.session.destroy((error) => {
    if (error) next(error);
    else onDestroyed();
  });
}
