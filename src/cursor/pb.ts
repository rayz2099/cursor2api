/** 手写 protobuf wire 编码, 对齐 reverse-cursor-agent concurrent_sessions PoC. */

export function varint(n: number): Buffer {
  const out: number[] = []
  let x = n >>> 0
  while (x > 0x7f) {
    out.push((x & 0x7f) | 0x80)
    x >>>= 7
  }
  out.push(x & 0x7f)
  return Buffer.from(out)
}

export function field(num: number, wt: number, data: Buffer): Buffer {
  const tag = varint((num << 3) | wt)
  if (wt === 2) return Buffer.concat([tag, varint(data.length), data])
  return Buffer.concat([tag, data])
}

export function pbString(num: number, s: string): Buffer {
  return field(num, 2, Buffer.from(s, "utf8"))
}

export function pbMsg(num: number, inner: Buffer): Buffer {
  return field(num, 2, inner)
}

export function pbVarint(num: number, v: number): Buffer {
  return field(num, 0, varint(v))
}

export function envelope(data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  return Buffer.concat([Buffer.from([0x00]), len, data])
}

export type PbField = { wt: number; value: number | Buffer }

export function parseFields(data: Buffer): Map<number, PbField[]> {
  const fields = new Map<number, PbField[]>()
  let pos = 0
  while (pos < data.length) {
    let n = 0
    let shift = 0
    while (pos < data.length) {
      const b = data[pos++]
      n |= (b & 0x7f) << shift
      if (!(b & 0x80)) break
      shift += 7
    }
    const fn = n >>> 3
    const wt = n & 7
    if (wt === 0) {
      let v = 0
      shift = 0
      while (pos < data.length) {
        const b = data[pos++]
        v |= (b & 0x7f) << shift
        if (!(b & 0x80)) break
        shift += 7
      }
      const arr = fields.get(fn) ?? []
      arr.push({ wt, value: v })
      fields.set(fn, arr)
    } else if (wt === 2) {
      let ln = 0
      shift = 0
      while (pos < data.length) {
        const b = data[pos++]
        ln |= (b & 0x7f) << shift
        if (!(b & 0x80)) break
        shift += 7
      }
      const val = data.subarray(pos, pos + ln)
      pos += ln
      const arr = fields.get(fn) ?? []
      arr.push({ wt, value: val })
      fields.set(fn, arr)
    } else {
      break
    }
  }
  return fields
}

export function decodeEnvelopes(buf: Buffer): {
  msgs: Array<{ flags: number; data: Buffer }>
  rest: Buffer
} {
  const msgs: Array<{ flags: number; data: Buffer }> = []
  let off = 0
  while (off + 5 <= buf.length) {
    const flags = buf[off]
    const length = buf.readUInt32BE(off + 1)
    if (off + 5 + length > buf.length) break
    msgs.push({ flags, data: buf.subarray(off + 5, off + 5 + length) })
    off += 5 + length
  }
  return { msgs, rest: buf.subarray(off) }
}

/** AgentClientMessage { run_request = 1 } */
export function buildClientRun(
  convId: string,
  prompt: string,
  model: string,
): Buffer {
  let run = pbMsg(1, Buffer.alloc(0)) // conversation_state
  // action.user_message_action.user_message.text
  run = Buffer.concat([
    run,
    pbMsg(2, pbMsg(1, pbMsg(1, pbString(1, prompt)))),
    pbMsg(3, pbString(1, model)), // model_details
    pbString(5, convId),
    pbMsg(9, pbString(1, model)), // requested_model
  ])
  return pbMsg(1, run)
}

export function buildKvGetResult(kvId: number): Buffer {
  const kcm = Buffer.concat([pbVarint(1, kvId), pbMsg(2, Buffer.alloc(0))])
  return pbMsg(3, kcm)
}

export function buildKvSetResult(kvId: number): Buffer {
  const kcm = Buffer.concat([pbVarint(1, kvId), pbMsg(3, Buffer.alloc(0))])
  return pbMsg(3, kcm)
}

/** ExecClientMessage 回 request_context (field 10). */
export function buildExecResponse(
  execId: number,
  execExecId: string,
  toolField: number,
  cwd: string,
): Buffer {
  let ecm = pbVarint(1, execId)
  if (execExecId) ecm = Buffer.concat([ecm, pbString(15, execExecId)])
  if (toolField === 10) {
    const env = Buffer.concat([
      pbString(1, `${process.platform} ${process.version}`),
      pbString(2, cwd),
      pbString(3, "bash"),
      pbString(11, cwd),
    ])
    const success = pbMsg(1, pbMsg(4, env))
    ecm = Buffer.concat([ecm, pbMsg(10, pbMsg(1, success))])
  } else {
    ecm = Buffer.concat([
      ecm,
      pbMsg(toolField, pbMsg(2, pbString(1, "tool unavailable"))),
    ])
  }
  return pbMsg(2, ecm)
}
