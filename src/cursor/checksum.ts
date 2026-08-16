import { createHash } from "node:crypto"

/** Jyh cipher: 6-byte ms timestamp XOR 滚动混淆后 base64url, 再拼 machineId. */
export function checksumFromToken(token: string, machineId?: string): string {
  const mid = machineId || sha256Hex(`${token}machineId`)
  const ts = Math.floor(Date.now() / 1e6)
  const bytes = new Uint8Array([
    (ts >> 40) & 255,
    (ts >> 32) & 255,
    (ts >> 24) & 255,
    (ts >> 16) & 255,
    (ts >> 8) & 255,
    ts & 255,
  ])
  let t = 165
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = ((bytes[i] ^ t) + (i % 256)) & 255
    t = bytes[i]
  }
  const encoded = Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
  return `${encoded}${mid}`
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}
