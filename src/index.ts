import { loadConfig } from "./config.js";
import { createHub } from "./server.js";

const config = loadConfig();
const server = createHub(config);
server.listen(config.port, "0.0.0.0", () => console.log(`Reel Hub listening on port ${config.port}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close());
