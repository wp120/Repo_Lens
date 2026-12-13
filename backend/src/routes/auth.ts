import { Router } from "express";
import {
  getCurrentUser,
  login,
  logout,
  register,
  startDemo,
} from "../controllers/auth.js";
import {
  demoRateLimiter,
  loginRateLimiter,
  registrationRateLimiter,
} from "../config/authRateLimiter.js";
import { getCsrfToken, requireCsrf } from "../middleware/csrf.js";

export const authRouter = Router();

authRouter.get("/csrf", getCsrfToken);
authRouter.get("/me", getCurrentUser);
authRouter.post("/register", registrationRateLimiter, requireCsrf, register);
authRouter.post("/login", loginRateLimiter, requireCsrf, login);
authRouter.post("/demo", demoRateLimiter, requireCsrf, startDemo);
authRouter.post("/logout", requireCsrf, logout);
