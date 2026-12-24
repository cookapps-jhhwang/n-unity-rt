// 사본 Unity 의 명령 서버(pipeline 패키지)에 직접 말하기. 공식 Unity CLI 가 하는 일과 같다
// CLI 를 깔지 않은 컴퓨터(프로그래머가 아닌 사람의 PC)에서도 값 조회와 로그 보기가 되게 한다
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'

const PORT_FILE = 'Library/Pipeline/.unity-pipeline-port'

// 서버가 켜질 때 쓰고 주기적으로 고쳐 쓰는 파일. evalToken 이 요청마다 보내야 하는 인증 값이다
type Server = { pid: number, port: number, evalToken?: string, capabilities?: string[] }

function server(project: string): Server | undefined {
  try { return JSON.parse(readFileSync(join(project, PORT_FILE), 'utf8')) as Server } catch { return undefined }
}

/**
 * [직접 말할 수 있는 서버인지]
 * - 인증 값을 파일에 적어 주고 인자 목록(argv)을 받는 버전만 (pipeline 1.1.0 에서 실측). 아니면 부르는 쪽이 공식 CLI 로 간다
 */
export function canTalk(project: string, pid?: number): boolean {
  const s = server(project)
  // pid: 이번에 켠 사본 Unity. 다르면 지난번 실행이 남긴 파일이다. 그 포트에는 다른 프로그램이 떠 있을 수 있다
  if (pid !== undefined && s?.pid !== pid) return false
  return !!s?.evalToken && !!s.capabilities?.includes('exec.argv')
}

/**
 * [요청 하나 보내기]
 * - fetch 를 쓰지 않는다. 응답 머리글을 300초까지만 기다려, 그보다 긴 eval 이 틀린 이유로 실패한다 (실측)
 */
function send(port: number, path: string, token: string, body: unknown | undefined, timeoutMs: number): Promise<{ status: number, text: string }> {
  return new Promise((res, rej) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = request({
      host: '127.0.0.1', port, path, method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...data !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
    }, r => {
      const chunks: Buffer[] = []
      r.on('data', c => chunks.push(c))
      r.on('end', () => res({ status: r.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      r.on('error', rej)
    })
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs)
    req.on('error', rej)
    req.on('close', () => clearTimeout(timer))
    req.end(data)
  })
}

async function ask(project: string, path: string, body: unknown | undefined, timeoutMs: number): Promise<{ status: number, text: string }> {
  for (let attempt = 0; ; attempt++) {
    const s = server(project)
    if (!s?.evalToken) throw new Error('Unity 명령 서버가 아직 켜지지 않음')
    let r: { status: number, text: string }
    try { r = await send(s.port, path, s.evalToken, body, timeoutMs) } catch (e) {
      throw new Error((e as Error).name === 'TimeoutError' ? `Unity 가 ${Math.round(timeoutMs / 1000)}초 동안 답하지 않음` : 'Unity 명령 서버에 연결하지 못함 (코드를 다시 불러오는 중이거나 꺼짐)')
    }
    // 인증 값은 서버가 다시 뜨면 바뀔 수 있다. 파일을 다시 읽어 한 번 더 한다
    if (r.status === 401 && attempt === 0) continue
    return r
  }
}

/**
 * [명령 실행]
 * - argv: 공식 CLI 의 'unity command' 뒤에 쓰는 것과 같다 (['script', 'eval', '--code', ...])
 * - 실패하면 서버가 준 이유를 던진다. 컴파일 오류와 게임 코드의 예외가 여기로 온다
 * - 반환값: 명령의 결과
 */
export async function exec<T>(project: string, argv: string[], timeoutMs: number): Promise<T> {
  const { status, text } = await ask(project, '/api/exec', { argv }, timeoutMs)
  let reply: { success?: boolean, result?: T, error?: string, errorDetails?: string }
  try { reply = JSON.parse(text) } catch { throw new Error(`Unity 명령 서버가 알 수 없는 답을 줌 (HTTP ${status}): ${text.slice(0, 300)}`) }
  if (!reply.success) throw new Error([reply.error, reply.errorDetails].filter(Boolean).join('. ') || `명령 실패 (HTTP ${status})`)
  return reply.result as T
}

export async function ready(project: string): Promise<boolean> {
  try {
    const { status, text } = await ask(project, '/api/status', undefined, 15_000)
    return status === 200 && (JSON.parse(text) as { status?: string }).status === 'ready'
  } catch { return false }
}
