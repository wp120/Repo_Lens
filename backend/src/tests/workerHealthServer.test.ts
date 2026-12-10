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
