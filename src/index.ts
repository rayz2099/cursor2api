import { loadCfg } from "./config"
import { ApiServer } from "./server"

const cfg = loadCfg()
const server = new ApiServer(cfg)

Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  fetch: server.fetch,
})

console.log(`cursor2api listening on http://${cfg.host}:${cfg.port}`)
