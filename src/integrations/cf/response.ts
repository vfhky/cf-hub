import { CfError, cfErrorFromResponse, classifyError } from './errors'

export interface CfEnvelope {
  result: unknown
  result_info?: Record<string, unknown>
}

/** HTTP 成功不代表业务成功；错误不携带响应体或底层异常。 */
export function parseCfEnvelope(body: string, status = 200): CfEnvelope {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    throw new CfError('other', status)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || (value as { success?: unknown }).success !== true || !('result' in value)) {
    throw new CfError(classifyError(status, body), status)
  }
  const info = (value as { result_info?: unknown }).result_info
  if (info !== undefined && (typeof info !== 'object' || info === null || Array.isArray(info))) throw new CfError('other', status)
  return value as CfEnvelope
}

/** 只有完整 envelope 与资源形状均有效才向调用方返回结果。 */
export async function readCfResult<T>(response: Response, parse: (value: unknown) => T): Promise<T> {
  if (!response.ok) throw await cfErrorFromResponse(response)
  try {
    return parse(parseCfEnvelope(await response.text(), response.status).result)
  } catch (error) {
    if (error instanceof CfError) throw error
    throw new CfError('other', response.status)
  }
}
