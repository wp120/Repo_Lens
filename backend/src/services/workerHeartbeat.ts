import "../config/loadEnv.js";

type WorkerName = "ingestion" | "embedding";

interface WorkerHeartbeatTarget {
  name: WorkerName;
  url: string;
}

let heartbeatTimer: NodeJS.Timeout | undefined;
let heartbeatInFlight = false;

function readTarget(name: WorkerName, envName: string): WorkerHeartbeatTarget | null {
  const raw = process.env[envName];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  return { name, url: raw.trim().replace(/\/+$/, "") };
}

function getTargets(): WorkerHeartbeatTarget[] {
  return [
    readTarget("ingestion", "INGESTION_WORKER_URL"),
    readTarget("embedding", "EMBEDDING_WORKER_URL"),
  ].filter((target): target is WorkerHeartbeatTarget => target !== null);
}

function getIntervalMs(): number {
  const raw = process.env.WORKER_HEARTBEAT_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return 600_000;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    console.warn("[worker-heartbeat] invalid WORKER_HEARTBEAT_INTERVAL_MS; using default 600000", { value: raw });
    return 600_000;
  }
  return value;
}

async function pingTarget(target: WorkerHeartbeatTarget): Promise<void> {
  const endpoint = `${target.url}/health`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(endpoint, {
      method: "GET",
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      console.warn("[worker-heartbeat] ping failed", {
        worker: target.name,
        status: response.status,
        body: body.slice(0, 200),
      });
      return;
    }
    console.info("[worker-heartbeat] ping ok", {
      worker: target.name,
      status: response.status,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[worker-heartbeat] ping error", {
      worker: target.name,
      error: message,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function runHeartbeatOnce(): Promise<void> {
  if (heartbeatInFlight) {
    console.info("[worker-heartbeat] skipped; previous heartbeat still running");
    return;
  }

  const targets = getTargets();
  if (targets.length === 0) {
    console.info("[worker-heartbeat] disabled; no worker URLs configured");
    return;
  }

  heartbeatInFlight = true;
  try {
    await Promise.all(targets.map((target) => pingTarget(target)));
  } finally {
    heartbeatInFlight = false;
  }
}

export function startWorkerHeartbeat(): void {
  if (heartbeatTimer) return;

  const targets = getTargets();
  if (targets.length === 0) {
    console.info("[worker-heartbeat] disabled; no worker URLs configured");
    return;
  }

  const intervalMs = getIntervalMs();
  console.info("[worker-heartbeat] enabled", {
    intervalMs,
    workers: targets.map((target) => target.name),
  });

  void runHeartbeatOnce();
  heartbeatTimer = setInterval(() => {
    void runHeartbeatOnce();
  }, intervalMs);
  heartbeatTimer.unref?.();
}

export function stopWorkerHeartbeat(): void {
  if (!heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = undefined;
}

export async function runWorkerHeartbeatOnceForTest(): Promise<void> {
  await runHeartbeatOnce();
}

export function resetWorkerHeartbeatForTest(): void {
  stopWorkerHeartbeat();
  heartbeatInFlight = false;
}
