import { loadConfig } from "./config.js";
import { createHub } from "./server.js";

const config = loadConfig();
const server = createHub(config);
server.listen(config.port, config.host, () => console.log(`Reel Hub listening on ${config.host}:${config.port}`));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close());
