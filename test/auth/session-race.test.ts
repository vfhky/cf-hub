import { beforeEach, describe, expect, inject, it } from 'vitest'
import { applyD1Migrations, env } from 'cloudflare:test'
import { Hono } from 'hono'
import {
  issueSession, maybeRefresh, revokeSession, signSession, verifySession,
  SESSION_COOKIE_NAME, type SessionPayload,
} from '../../src/auth/session'
import { authMiddleware } from '../../src/auth/middleware'
import type { Env, Variables } from '../../src/index'
import { exec, query } from '../../src/db/client'
import { gate, interceptD1Reads } from '../helpers/d1-interleave'

const SECRET = 'session-race-test-secret-not-production'
const migrations = inject('migrations')

beforeEach(async () => {
  await applyD1Migrations(env.DB, migrations)
  await exec(env.DB, 'DELETE FROM sessions')
})

async function session(seconds = 3600) {
  const { jti } = await issueSession(env.DB, 'admin', SECRET)
  const now = Math.floor(Date.now() / 1000)
  const payload: SessionPayload = { sub: 'admin', iat: now, exp: now + seconds, jti, ver: 1 }
  await exec(env.DB, 'UPDATE sessions SET expires_at = ? WHERE jti = ?',
    new Date(payload.exp * 1000).toISOString(), jti)
  const cookie = `${SESSION_COOKIE_NAME}=${await signSession(payload, SECRET)}`
  return { payload, cookie }
}

function pauseSessionRead(readNumber = 1) {
  const reached = gate()
  const proceed = gate()
  let reads = 0
  const db = interceptD1Reads(env.DB, async sql => {
    if (!sql.includes('FROM sessions WHERE jti = ?') || ++reads !== readNumber) return
    reached.open()
    await proceed.promise
  })
  return { db, reached, proceed }
}

function protectedApp(db: D1Database, onProtected: () => void) {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>()
  app.use('*', authMiddleware({ db, sessionSecret: SECRET }))
  app.get('/protected', c => { onProtected(); return c.text('protected') })
  return app
}

const activeRows = () => query(env.DB, 'SELECT jti FROM sessions WHERE revoked = 0')

describe('会话竞争：真实 D1 条件更新', () => {
  it('续期读取后先提交吊销，不能产生有效后继', async () => {
    const { payload } = await session()
    const paused = pauseSessionRead()
    const pending = maybeRefresh(paused.db, payload, SECRET)
    await paused.reached.promise
    await revokeSession(env.DB, payload.jti)
    paused.proceed.open()
    const result = await pending
    expect(await activeRows()).toHaveLength(0)
    expect(result).toEqual({ status: 'invalid' })
  })

  it('两个续期都读到有效旧行，最多一个有效后继', async () => {
    const { payload, cookie } = await session()
    const a = pauseSessionRead()
    const b = pauseSessionRead()
    const first = maybeRefresh(a.db, payload, SECRET)
    const second = maybeRefresh(b.db, payload, SECRET)
    await Promise.all([a.reached.promise, b.reached.promise])
    a.proceed.open()
    const firstResult = await first
    b.proceed.open()
    const secondResult = await second
    expect(await activeRows()).toHaveLength(1)
    const results = [firstResult, secondResult]
    expect(results.filter(result => result.status === 'refreshed')).toHaveLength(1)
    expect(results.filter(result => result.status === 'invalid')).toHaveLength(1)
    expect(await verifySession(env.DB, cookie, SECRET)).toBeNull()
    if (firstResult.status !== 'refreshed') throw new Error('首个续期未成功')
    const nextCookie = `${SESSION_COOKIE_NAME}=${await signSession(firstResult.payload, SECRET)}`
    expect((await verifySession(env.DB, nextCookie, SECRET))?.jti).toBe(firstResult.payload.jti)
  })

  it.each([
    { seconds: 3600, readNumber: 2 },
    { seconds: 8 * 3600, readNumber: 1 },
  ])('鉴权期间吊销（剩余 $seconds 秒），拒绝下游且不签 Cookie', async ({ seconds, readNumber }) => {
    const { payload, cookie } = await session(seconds)
    const paused = pauseSessionRead(readNumber)
    let protectedCalls = 0
    const app = protectedApp(paused.db, () => { protectedCalls++ })
    const pending = app.request('https://x/protected', { headers: { cookie } })
    await paused.reached.promise
    await revokeSession(env.DB, payload.jti)
    paused.proceed.open()
    const response = await pending
    expect(protectedCalls).toBe(0)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/login')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await activeRows()).toHaveLength(0)
  })

  it('两个受保护请求同时续期，败者不执行下游或签 Cookie', async () => {
    const { cookie } = await session()
    const a = pauseSessionRead(2)
    const b = pauseSessionRead(2)
    let protectedCalls = 0
    const appA = protectedApp(a.db, () => { protectedCalls++ })
    const appB = protectedApp(b.db, () => { protectedCalls++ })
    const first = appA.request('https://x/protected', { headers: { cookie } })
    const second = appB.request('https://x/protected', { headers: { cookie } })
    await Promise.all([a.reached.promise, b.reached.promise])
    a.proceed.open()
    const firstResponse = await first
    b.proceed.open()
    const secondResponse = await second
    expect(protectedCalls).toBe(1)
    expect(firstResponse.status).toBe(200)
    const nextCookie = firstResponse.headers.get('set-cookie')!
    expect(await verifySession(env.DB, nextCookie, SECRET)).not.toBeNull()
    expect(secondResponse.status).toBe(302)
    expect(secondResponse.headers.get('location')).toBe('/login')
    expect(secondResponse.headers.get('set-cookie')).toBeNull()
    expect(await activeRows()).toHaveLength(1)
  })
})
