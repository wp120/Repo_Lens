import { createHash, randomUUID } from "node:crypto";
export function logProcessMemory(stage: string, details: Record<string, unknown> = {}): void {
  const m = process.memoryUsage();
  console.info("[memory]", {
    stage,
    pid: process.pid,
    rssMb: Math.round(m.rss / 1024 / 1024),
    heapUsedMb: Math.round(m.heapUsed / 1024 / 1024),
    heapTotalMb: Math.round(m.heapTotal / 1024 / 1024),
    externalMb: Math.round(m.external / 1024 / 1024),
    arrayBuffersMb: Math.round((m.arrayBuffers ?? 0) / 1024 / 1024),
    ...details,
  });
}
