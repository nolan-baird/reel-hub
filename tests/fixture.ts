import { once } from "node:events";
import type { Server } from "node:http";

export async function serve(server: Server, run: (base: string) => Promise<void>) {
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing bound TCP port");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

export function post(base: string, path: string, data: unknown, headers: Record<string, string> = {}) {
  return fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data),
  });
}
