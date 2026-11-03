// Process-local continuation state. Expiry and eviction are deliberate: unknown IDs
// must fail rather than silently continuing with an incomplete conversation.
export function createResponseStore({ maxEntries = 1000, maxBytes = 64 * 1024 * 1024, ttlMs = 3_600_000, now = Date.now } = {}) {
  for (const value of [maxEntries, maxBytes, ttlMs]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("invalid response store limits")
  }
  const entries = new Map()
  let bytes = 0
  const remove = (id) => {
    const entry = entries.get(id)
    if (entry) bytes -= entry.bytes
    entries.delete(id)
  }
  const prune = () => {
    for (const [id, entry] of entries) if (entry.expires <= now()) remove(id)
  }
  return {
    get size() { prune(); return entries.size },
    get(id) { prune(); const entry = entries.get(id); return entry && JSON.parse(entry.json) },
    set(id, value) {
      prune()
      const json = JSON.stringify(value)
      const size = Buffer.byteLength(json)
      if (size > maxBytes) return false
      remove(id)
      while (entries.size >= maxEntries || bytes + size > maxBytes) remove(entries.keys().next().value)
      entries.set(id, { json, bytes: size, expires: now() + ttlMs })
      bytes += size
      return true
    },
  }
}
