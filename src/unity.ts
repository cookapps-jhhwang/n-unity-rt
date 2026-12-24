// Unity 설치, 공식 Unity CLI 호출
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { WINDOWS } from './files.ts'
import { canTalk, exec } from './pipeline.ts'
import { run, type RunResult, UTF8_ENV } from './sys.ts'

// 공식 CLI 는 끝나기 전에 사용 통계를 보낸다. 명령마다 1초씩 늦어지므로 rt 가 부르는 것에서는 보내지 않게 한다 (실측: 1.04초 -> 0.04초)
export const CLI_ENV: NodeJS.ProcessEnv = { ...UTF8_ENV, DO_NOT_TRACK: '1' }

/**
 * [프로젝트의 Unity 버전]
 * - ProjectSettings/ProjectVersion.txt 의 m_EditorVersion 을 읽는다
 * - Unity 6 보다 이전이면 실패한다. 런타임 조작에 쓰는 pipeline 패키지가 Unity 6 부터 된다
 */
export function projectEditorVersion(projectPath: string): string {
  const file = join(projectPath, 'ProjectSettings', 'ProjectVersion.txt')
  if (!existsSync(file)) throw new Error(`Unity 프로젝트 폴더가 아님: ${projectPath} (ProjectSettings/ProjectVersion.txt 없음)`)
  const m = readFileSync(file, 'utf8').match(/m_EditorVersion:\s*(\S+)/)
  if (!m) throw new Error(`${file} 에 m_EditorVersion 없음`)
  if (Number(m[1].split('.')[0]) < 6000) throw new Error(`이 프로젝트는 Unity ${m[1]}. unity-rt 는 Unity 6 이상만 지원`)
  return m[1]
}

/**
 * [Unity 에디터 설치 경로]
 * - 반환값: macOS 는 Unity.app, Windows 는 Unity.exe 가 있는 폴더. 설치돼 있지 않으면 설치 명령을 담아 실패
 */
export async function editorAppPath(version: string): Promise<string> {
  const found = hubEditor(version)
  if (found) return found
  // Unity Hub 가 아는 자리에 없으면 공식 CLI 에 묻는다. CLI 가 없으면 Hub 에서 설치하라고 알린다
  if (!await hasCli()) throw new Error(`이 프로젝트의 Unity ${version} 을 찾지 못함. Unity Hub 에서 ${version} 을 설치한 뒤 다시 실행`)
  const r = await unity(['editors', '--installed', '--format', 'json'])
  if (!r.ok) throw new Error(`설치된 Unity 목록을 읽지 못함: ${(r.stderr || r.stdout).trim()}`)
  // CLI 버전에 따라 목록이 data 바로 아래에 오기도, data.items 에 오기도 한다 (1.0.0-beta.9 에서 실측)
  const data = JSON.parse(r.stdout).data as Array<{ version: string, location: string }> | { items: Array<{ version: string, location: string }> }
  const hit = (Array.isArray(data) ? data : data.items).find(e => e.version === version)
  if (!hit) throw new Error(`이 프로젝트의 Unity ${version} 이 설치돼 있지 않음. Unity Hub 에서 설치하거나: unity install ${version}`)
  return WINDOWS ? dirname(hit.location) : hit.location
}

/**
 * [Unity Hub 로 설치한 에디터 찾기]
 * - 공식 CLI 없이 찾는다. Hub 의 기본 설치 폴더, 사용자가 바꾼 설치 폴더, Hub 에 직접 등록한 에디터 순서로 본다
 * - 반환값: editorAppPath 와 같다 (macOS 는 Unity.app, Windows 는 Unity.exe 가 있는 폴더). 없으면 undefined
 */
export function hubEditor(version: string): string | undefined {
  const hub = WINDOWS ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'UnityHub') : join(homedir(), 'Library', 'Application Support', 'UnityHub')
  const inside = (root: string) => WINDOWS ? join(root, version, 'Editor') : join(root, version, 'Unity.app')
  const json = (name: string): unknown => { try { return JSON.parse(readFileSync(join(hub, name), 'utf8')) } catch { return undefined } }
  const roots = WINDOWS ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Unity', 'Hub', 'Editor')] : ['/Applications/Unity/Hub/Editor']
  const moved = json('secondaryInstallPath.json')
  if (typeof moved === 'string' && moved) roots.push(moved)
  const candidates = roots.map(inside)
  // 직접 등록한 에디터. 파일 꼴이 Hub 버전마다 달라, 버전과 위치가 같이 든 항목을 찾아 쓴다
  for (const name of ['editors-v2.json', 'editors.json']) {
    const data = json(name) as { data?: unknown } | undefined
    const items = Array.isArray(data?.data) ? data.data : data && typeof data === 'object' ? Object.values(data.data ?? data) : []
    for (const item of items as Array<{ version?: string, location?: string | string[] }>) {
      if (item?.version !== version) continue
      // 등록된 위치는 실행 파일까지다 (Windows 는 Unity.exe)
      for (const at of [item.location].flat()) if (typeof at === 'string') candidates.push(WINDOWS && /\.exe$/i.test(at) ? dirname(at) : at)
    }
  }
  return candidates.find(f => existsSync(WINDOWS ? join(f, 'Unity.exe') : f))
}

let cli: Promise<boolean> | undefined
// 공식 Unity CLI 가 깔려 있는지. 없어도 켜기, 값 조회, 로그는 된다 (pipeline.ts)
export function hasCli(): Promise<boolean> {
  return cli ??= run('unity', ['--version'], { timeoutMs: 15_000, env: CLI_ENV }).then(r => !r.missing && !r.denied)
}

export function editorBinary(app: string): string {
  return WINDOWS ? join(app, 'Unity.exe') : join(app, 'Contents', 'MacOS', 'Unity')
}

/**
 * [Unity 설치에 들어 있는 C# 컴파일러]
 * - 버전마다 위치가 다르다. macOS 는 6000.2 까지 Contents 바로 아래에, 6000.3 부터 Contents/Resources/Scripting 에 있다. Windows 는 모두 Data 아래다 (6000.3, 6000.6 설치 파일로 확인).
 *   그 안에서는 6000.4 까지 DotNetSdkRoslyn, 6000.6 은 DotNetSdk/sdk/<버전>/Roslyn/bincore
 */
export function compilerPaths(app: string): { scripting: string, dotnet: string, csc: string } {
  const contents = join(app, WINDOWS ? 'Data' : 'Contents'), moved = join(contents, 'Resources', 'Scripting')
  const scripting = existsSync(moved) ? moved : contents
  const sdk = join(scripting, 'DotNetSdk', 'sdk')
  const csc = [
    join(scripting, 'DotNetSdkRoslyn', 'csc.dll'),
    ...(existsSync(sdk) ? readdirSync(sdk).map(v => join(sdk, v, 'Roslyn', 'bincore', 'csc.dll')) : []),
  ].find(f => existsSync(f))
  const dotnet = ['NetCoreRuntime', 'DotNetSdk'].map(d => join(scripting, d, WINDOWS ? 'dotnet.exe' : 'dotnet')).find(f => existsSync(f))
  if (!csc || !dotnet) throw new Error(`이 Unity 설치에서 C# 컴파일러를 찾지 못함: ${scripting}`)
  return { scripting, dotnet, csc }
}

/**
 * [Unity CLI 실행]
 * - CLI 가 없으면 바로 실패한다. 그 밖의 실패는 결과로 돌려준다
 */
export async function unity(args: string[], timeoutMs = 60_000): Promise<RunResult> {
  const r = await run('unity', ['--no-banner', '--non-interactive', ...args], { timeoutMs, env: CLI_ENV })
  if (r.missing) throw new Error('이 일에는 공식 Unity CLI(unity 명령)가 필요한데 없음. 설치 방법: https://docs.unity.com/en-us/unity-cli/use-unity-cli\n  이미 설치했으면 unity 가 있는 폴더가 PATH 에 있는지 확인')
  return r
}

/**
 * [슬롯 에디터에 명령 실행, JSON 결과]
 */
export async function command<T>(project: string, args: string[], timeoutMs = 60_000): Promise<T> {
  // 공식 CLI 를 거치지 않고 사본의 명령 서버에 직접 보낸다 (pipeline.ts). 옛 서버면 CLI 로 간다
  if (canTalk(project)) return exec<T>(project, args, timeoutMs)
  const r = await unity(['command', '--project-path', project, '--result-only', '--format', 'json', ...args], timeoutMs)
  if (!r.ok) throw new Error(cliError(r))
  return resultOf(r.stdout) as T
}

/**
 * [명령 결과 꺼내기]
 * - 옛 Unity CLI(1.0.0-beta.9 에서 실측)는 --result-only 를 몰라 { success, command, data: { result } } 봉투째 준다. 그러면 result 만 꺼낸다
 */
export function resultOf(stdout: string): unknown {
  const v = JSON.parse(stdout) as { success?: boolean, command?: string, data?: { result?: unknown } } | null
  const wrapped = !!v && typeof v === 'object' && typeof v.command === 'string' && v.command.startsWith('command') && typeof v.success === 'boolean' && !!v.data && typeof v.data === 'object'
  return wrapped ? v!.data!.result : v
}

/**
 * [CLI 실패 문구]
 * - 실패 응답의 JSON 에서 errors[].message 만 뽑는다. JSON 이 아니면 출력 그대로
 */
export function cliError(r: RunResult): string {
  const text = (r.stdout.includes('"errors"') ? r.stdout : r.stderr || r.stdout).trim()
  try {
    const errors = (JSON.parse(text) as { errors?: Array<{ message: string }> }).errors
    if (errors?.length) return errors.map(e => e.message).join('\n')
  } catch { /* JSON 이 아닌 출력 */ }
  return text || `Unity CLI 실패 (exit ${r.code})`
}
