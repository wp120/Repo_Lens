import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  resetWorkerHeartbeatForTest,
  runWorkerHeartbeatOnceForTest,
  startWorkerHeartbeat,
  stopWorkerHeartbeat,
} from "../services/workerHeartbeat.js";

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

test("worker heartbeat pings configured worker health endpoints", async () => {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  const port = await listen(server);
  const prevA = process.env.INGESTION_WORKER_URL;
  const prevB = process.env.EMBEDDING_WORKER_URL;
  process.env.INGESTION_WORKER_URL = `http://127.0.0.1:${port}`;
  process.env.EMBEDDING_WORKER_URL = `http://127.0.0.1:${port}`;
  resetWorkerHeartbeatForTest();
  try {
    await runWorkerHeartbeatOnceForTest();
    assert.deepEqual(hits, ["/health", "/health"]);
  } finally {
    process.env.INGESTION_WORKER_URL = prevA;
    process.env.EMBEDDING_WORKER_URL = prevB;
    resetWorkerHeartbeatForTest();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("worker heartbeat does nothing when URLs are missing", async () => {
  const prevA = process.env.INGESTION_WORKER_URL;
  const prevB = process.env.EMBEDDING_WORKER_URL;
  delete process.env.INGESTION_WORKER_URL;
  delete process.env.EMBEDDING_WORKER_URL;
  resetWorkerHeartbeatForTest();
  try {
    await runWorkerHeartbeatOnceForTest(); // should not throw
    startWorkerHeartbeat(); // should not throw or schedule
    stopWorkerHeartbeat();
  } finally {
    if (prevA === undefined) delete process.env.INGESTION_WORKER_URL; else process.env.INGESTION_WORKER_URL = prevA;
    if (prevB === undefined) delete process.env.EMBEDDING_WORKER_URL; else process.env.EMBEDDING_WORKER_URL = prevB;
    resetWorkerHeartbeatForTest();
  }
});

test("worker heartbeat failures do not throw", async () => {
  const prevA = process.env.INGESTION_WORKER_URL;
  const prevB = process.env.EMBEDDING_WORKER_URL;
  process.env.INGESTION_WORKER_URL = "http://127.0.0.1:1";
  process.env.EMBEDDING_WORKER_URL = "http://127.0.0.1:1";
  resetWorkerHeartbeatForTest();
  try {
    await runWorkerHeartbeatOnceForTest(); // should not throw
  } finally {
    process.env.INGESTION_WORKER_URL = prevA;
    process.env.EMBEDDING_WORKER_URL = prevB;
    resetWorkerHeartbeatForTest();
  }
});
