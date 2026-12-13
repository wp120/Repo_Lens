import type { RequestHandler } from "express";
import { prisma } from "../database/prisma.js";
import { checkDemoLease } from "../services/demoAccounts.js";

export const requireAuth: RequestHandler = async (request, response, next) => {
  const userId = request.session.userId;
  if (!userId) {
    response.status(401).json({ error: "Authentication required." });
    return;
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        isDemo: true,
        demoLeaseId: true,
        demoLeaseExpiresAt: true,
      },
    });
    if (!user) {
      request.session.destroy((error) => {
        if (error) next(error);
        else response.status(401).json({ error: "Authentication required." });
      });
      return;
    }

    const leaseStatus = await checkDemoLease(
      user,
      request.session.demoLeaseId,
    );
    if (leaseStatus === "invalid") {
      request.session.destroy((error) => {
        if (error) {
          next(error);
          return;
        }
        response.status(401).json({
          error: "Your demo session has ended. Start a new demo to continue.",
          code: "DEMO_SESSION_EXPIRED",
        });
      });
      return;
    }

    response.locals.isDemo = user.isDemo;
    next();
  } catch (error) {
    next(error);
  }
};
