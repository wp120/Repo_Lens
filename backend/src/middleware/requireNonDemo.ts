import type { RequestHandler } from "express";
import {
  DEMO_RESTRICTED_MESSAGE,
  demoAccountConfig,
} from "../config/demoAccounts.js";

/**
 * Blocks workspace-management actions for restricted demo accounts. Must run
 * after requireAuth, which sets response.locals.isDemo.
 */
export const requireNonDemo: RequestHandler = (_request, response, next) => {
  if (!demoAccountConfig.restrictDemoAccounts) {
    next();
    return;
  }

  if (response.locals.isDemo !== false) {
    response.status(403).json({
      error: DEMO_RESTRICTED_MESSAGE,
      code: "DEMO_RESTRICTED",
    });
    return;
  }

  next();
};
