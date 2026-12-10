import http from "node:http";

export interface WorkerHealthServerOptions {
  serviceName: string;
  getStatus?: () => Record<string, unknown>;
}

export function startWorkerHealthServer(
  options: WorkerHealthServerOptions,
): http.Server {
  const port = Number(process.env.PORT ?? 3000);
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      const body = JSON.stringify({
        ok: true,
        service: options.serviceName,
        status: "ready",
        ...(options.getStatus ? options.getStatus() : {}),
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(body);
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`[${options.serviceName}] health server listening on 0.0.0.0:${port}`);
  });

  return server;
}

export async function closeHttpServer(server: http.Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
