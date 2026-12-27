import type { OverviewStats } from "../types/app";
import { apiRequest } from "./apiClient";

export const overviewService = {
  getStats(): Promise<OverviewStats> {
    return apiRequest<OverviewStats>("/api/repositories/stats");
  },
};
