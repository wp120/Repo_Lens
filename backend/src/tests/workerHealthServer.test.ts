import assert from "node:assert/strict";
import test from "node:test";
import { closeHttpServer, startWorkerHealthServer } from "../workerHealthServer.js";

test("worker health server responds on /health", async () => {
  const prevPort = process.env.PORT;
  process.env.PORT = "0";
  const server = startWorkerHealthServer({ serviceName: "test-worker" });
  await new Promise<void>((resolve) => server.on("listening", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json() as { ok: boolean; service: string; status: string };
    assert.equal(body.ok, true);
    assert.equal(body.service, "test-worker");
    assert.equal(body.status, "ready");
  } finally {
    process.env.PORT = prevPort;
    await closeHttpServer(server);
  }
});

test("worker health server prefers a worker-specific port env over PORT", async () => {
  const prevPort = process.env.PORT;
  const prevWorkerPort = process.env.TEST_WORKER_PORT;
  process.env.PORT = "9999";
  process.env.TEST_WORKER_PORT = "0";
  const server = startWorkerHealthServer({
    serviceName: "test-worker",
    portEnvName: "TEST_WORKER_PORT",
  });
  await new Promise<void>((resolve) => server.on("listening", () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    assert.notEqual(address.port, 9999);
    const res = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(res.status, 200);
  } finally {
    process.env.PORT = prevPort;
    if (prevWorkerPort === undefined) delete process.env.TEST_WORKER_PORT;
    else process.env.TEST_WORKER_PORT = prevWorkerPort;
    await closeHttpServer(server);
  }
});
