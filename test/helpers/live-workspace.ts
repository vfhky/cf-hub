/** 实时工作台测试只播种账号/会话，不预置任何资源缓存。 */
import { inject } from 'vitest'
import { env, applyD1Migrations, createExecutionContext } from 'cloudflare:test'
import worker from '../../src/index'
import { exec } from '../../src/db/client'
import { seedSetup, clearMeta } from './seed'
import { issueSession } from '../../src/auth/session'
import { getEncKey, getSessionSecret } from '../../src/services/secrets'
import { encryptToken } from '../../src/crypto/token'

export interface LiveWorkspace {
  get(path: string, accept?: 'json'): Promise<Response>
  post(path: string, fields: Record<string, string>, confirmed?: boolean): Promise<Response>
}
export async function setupLiveWorkspace(): Promise<LiveWorkspace> {
  await applyD1Migrations(env.DB, inject('migrations'))
  for (const table of ['accounts', 'audit', 'sessions', 'sync_runs', 'sync_locks', 'operation_state', 'cache_versions']) {
    await exec(env.DB, `DELETE FROM ${table}`)
  }
  await clearMeta(env.DB)
  const passphrase = 'fixture-passphrase-for-live-workspace-suite'
  await seedSetup(env.DB, { username: 'fixture', password: 'fixture-password-for-live-workspace-suite', passphrase })
  ;(env as unknown as Record<string, unknown>).TOKEN_PASSPHRASE = passphrase
  const cookie = (await issueSession(env.DB, 'fixture', await getSessionSecret(env.DB))).cookie.split(';')[0]!
  const key = await getEncKey(env.DB, passphrase)
  for (const id of ['a', 'b']) {
    const sealed = await encryptToken(key, id, `fixture-token-${id}`)
    await exec(env.DB, 'INSERT INTO accounts (id, name, cf_account_id, token_cipher, nonce) VALUES (?, ?, ?, ?, ?)',
      id, `账号${id.toUpperCase()}（虚构）`, `cf-${id}`, sealed.cipher, sealed.nonce)
  }
  const origin = 'https://live.example.test'
  const get: LiveWorkspace['get'] = (path, accept) => worker.fetch(new Request(`${origin}${path}`, {
    headers: { cookie, ...(accept === 'json' ? { accept: 'application/json' } : {}) },
  }), env, createExecutionContext())
  return {
    get,
    async post(path, fields, confirmed = true) {
      const page = await get('/accounts')
      const token = /name="confirm_token" value="([^"]+)"/.exec(await page.text())?.[1] ?? ''
      const confirmation = /cfhub-confirm=([^;]+)/.exec(page.headers.get('set-cookie') ?? '')?.[1] ?? ''
      return worker.fetch(new Request(`${origin}${path}`, { method: 'POST',
        headers: { cookie: `${cookie}; cfhub-confirm=${confirmation}`, origin },
        body: new URLSearchParams({ ...(confirmed ? { confirm_token: token } : {}), ...fields }),
      }), env, createExecutionContext())
    },
  }
}
