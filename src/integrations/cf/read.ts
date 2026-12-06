/** 只读调用的deadline包括响应解析；写入继续使用未包装的唯一CF出口。 */
import type { CfAccount, ModuleRouteDeps } from '../../modules/types'
import { CfError, cfErrorFromResponse } from './errors'

export type CfReadRequest = <T>(account: CfAccount, path: string, parse: (response: Response) => Promise<T>) => Promise<T>
export class CfReadTimeoutError extends Error {
  constructor() { super('CF读取超时'); this.name = 'CfReadTimeoutError' }
}

export function createCfReadRequest(request: ModuleRouteDeps['cfRequest'], timeoutMs: number): CfReadRequest {
  return async (account, path, parse) => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new CfReadTimeoutError())
        controller.abort()
      }, timeoutMs)
    })
    try {
      return await Promise.race([timeout, (async () => {
        const response = await request(account, path, { method: 'GET', signal: controller.signal })
        if (response instanceof CfError) throw response
        if (!response.ok) throw await cfErrorFromResponse(response)
        return parse(response)
      })()])
    } finally {
      clearTimeout(timer)
    }
  }
}
