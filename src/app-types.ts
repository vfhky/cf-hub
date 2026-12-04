/** 入口与模块共用的环境契约；不反向依赖入口实现。 */
import type { Config, ConfigEnv } from './config'
import type { SessionPayload } from './auth/session'

export interface Env extends ConfigEnv {
  DB: D1Database
  RATE_LIMIT: KVNamespace
}
export type Variables = { config: Config; session: SessionPayload; confirmationToken: string }
export type AppEnv = { Bindings: Env; Variables: Variables }
