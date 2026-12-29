import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Derive the random portion from this DSH thread's unique local id. The
// creation timestamp and id survive session restoration and process restarts.
export function threadId(session) {
  const created = session.header?.createdAt
  if (!Number.isSafeInteger(created) || created < 0 || created >= 2 ** 48) return session.id
  const bytes = createHash('sha256')
    .update('dsh-codex-mode/thread/v1\0' + session.id)
    .digest()
    .subarray(0, 16)
  bytes.writeUIntBE(created, 0, 6)
  bytes[6] = (bytes[6] & 15) | 112
  bytes[8] = (bytes[8] & 63) | 128
  return bytes.toString('hex').replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-')
}

// Own installation identifier. Never use the CLI's account or identity files.
export function installationId(home = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  const path = join(home, '.codex-mode-installation-id')
  const fresh = randomUUID()
  try {
    writeFileSync(path, fresh + '\n', { flag: 'wx', mode: 0o600 })
    return fresh
  } catch (e) {
    if (e.code === 'EEXIST') {
      try {
        const saved = readFileSync(path, 'utf8').trim()
        if (/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(saved)) return saved
      } catch {}
    }
    return fresh
  }
}
