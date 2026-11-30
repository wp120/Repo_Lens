import { prisma as defaultPrisma } from "../database/prisma.js";

export type WebhookDeliveryStatus =
  "pending" | "processing" | "processed" | "failed";

export interface WebhookDeliveryRecord {
  deliveryId: string;
  event: string;
  action: string | null;
  status: WebhookDeliveryStatus;
  attempts: number;
  error: string | null;
  updatedAt: Date;
}

export interface WebhookDeliveryStore {
  claim(input: {
    deliveryId: string;
    event: string;
    action?: string;
  }): Promise<{ claimed: boolean; record: WebhookDeliveryRecord }>;
  find(deliveryId: string): Promise<WebhookDeliveryRecord | null>;
  markProcessing(deliveryId: string, staleBefore: Date): Promise<boolean>;
  markProcessed(deliveryId: string): Promise<void>;
  markFailed(deliveryId: string, error: string): Promise<void>;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}

function toRecord(row: {
  deliveryId: string;
  event: string;
  action: string | null;
  status: string;
  attempts: number;
  error: string | null;
  updatedAt: Date;
}): WebhookDeliveryRecord {
  return {
    ...row,
    status: row.status as WebhookDeliveryStatus,
  };
}

export const prismaWebhookDeliveryStore: WebhookDeliveryStore = {
  async claim({ deliveryId, event, action }) {
    try {
      const row = await defaultPrisma.githubWebhookDelivery.create({
        data: { deliveryId, event, action: action ?? null },
      });
      return { claimed: true, record: toRecord(row) };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const row = await defaultPrisma.githubWebhookDelivery.findUnique({
        where: { deliveryId },
      });
      if (!row) throw error;
      return { claimed: false, record: toRecord(row) };
    }
  },

  async find(deliveryId) {
    const row = await defaultPrisma.githubWebhookDelivery.findUnique({
      where: { deliveryId },
    });
    return row ? toRecord(row) : null;
  },

  async markProcessing(deliveryId, staleBefore) {
    const result = await defaultPrisma.githubWebhookDelivery.updateMany({
      where: {
        deliveryId,
        OR: [
          { status: { in: ["pending", "failed"] } },
          { status: "processing", updatedAt: { lt: staleBefore } },
        ],
      },
      data: { status: "processing", error: null, attempts: { increment: 1 } },
    });
    return result.count === 1;
  },

  async markProcessed(deliveryId) {
    await defaultPrisma.githubWebhookDelivery.update({
      where: { deliveryId },
      data: { status: "processed", error: null, processedAt: new Date() },
    });
  },

  async markFailed(deliveryId, error) {
    await defaultPrisma.githubWebhookDelivery.update({
      where: { deliveryId },
      data: { status: "failed", error: error.slice(0, 4000) },
    });
  },
};
