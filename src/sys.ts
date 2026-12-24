// 프로세스 실행, 프로세스와 포트 조회
// 모두 비동기다. 뷰어 서버가 이 함수들을 쓰므로 동기로 바꾸면 화면, 상태, 버튼이 함께 멈춘다
import { spawn } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { createServer } from 'node:net'
import { freemem, totalmem } from 'node:os'
import { basename, join } from 'node:path'
import { ROOT, RT_HOME, WINDOWS } from './files.ts'
import { listening, type Process, processes } from './windows.ts'

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

// Git Bash 에서는 셸이 다른 프로그램으로 바뀔 때(exec) Windows 의 부모 관계가 끊긴다. bin/unity-rt 가 찾은 맨 위 셸부터 본다
// 여기서 켜는 프로그램에는 넘기지 않는다. 그 셸은 곧 끝난다
const PARENT = Number(process.env.UNITY_RT_PARENT ?? process.ppid)
delete process.env.UNITY_RT_PARENT

// AI 앱이 띄운 셸에는 로캘이 없는 경우가 많다. UTF-8 로캘이 없으면 ps 와 Unity CLI 가 한글 경로를 읽지 못한다 (실측)
export const UTF8_ENV: NodeJS.ProcessEnv = WINDOWS ? process.env : { ...process.env, LC_ALL: 'en_US.UTF-8' }
// OS 의 명령을 실행하는 환경. PATH 에 Homebrew 의 GNU 도구가 먼저 있어도 macOS 의 것을 쓴다
// cp -c 는 macOS 에만 있고 rsync 는 출력 형식이 다르다. macOS 의 rsync 는 안에서 PATH 의 rsync 를 또 실행해, 경로를 다 적어도 소용없다 (실측)
const OS_ENV: NodeJS.ProcessEnv = WINDOWS ? process.env : { ...UTF8_ENV, PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH}` }

export type RunResult = { ok: boolean, code: number | null, stdout: string, stderr: string, missing: boolean, denied: boolean, error?: string }

/**
 * [명령 실행]
 * - 실패해도 throw 하지 않는다. 판단은 부른 쪽에서 한다
 * - missing: 실행 파일이 없음, denied: 실행이 막힘 (AI 앱의 샌드박스)
 * - windowsHide: 뒤에서 도는 화면 서버가 실행해도 콘솔 창이 뜨지 않게 한다
 */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number, env?: NodeJS.ProcessEnv, cwd?: string } = {}): Promise<RunResult> {
  return new Promise(res => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: opts.env ?? OS_ENV, timeout: opts.timeoutMs, cwd: opts.cwd, windowsHide: true })
    const out: Buffer[] = [], err: Buffer[] = []
    child.stdout.on('data', d => out.push(d))
    child.stderr.on('data', d => err.push(d))
    const done = (code: number | null, error?: NodeJS.ErrnoException) => res({
      ok: code === 0, code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(),
      missing: error?.code === 'ENOENT', denied: error?.code === 'EPERM' || error?.code === 'EACCES', error: error?.message,
    })
    child.on('error', e => done(null, e))
    child.on('close', code => done(code))
  })
}

/**
 * [뒤에서 실행]
 * - 이 프로세스가 끝나도 계속 돈다. 출력은 log 파일에 덧붙인다
 * - 작업 폴더를 RT_HOME 으로 둔다. Windows 에서는 켜진 프로그램의 작업 폴더를 옮기거나 지울 수 없어, 사용자의 프로젝트 폴더를 물려받으면 안 된다
 * - Windows 의 AI 앱은 멈춘 명령을 자식까지 찾아 끈다. 중간 프로세스(detach.ts)가 켜고 바로 끝나면 자식으로 보이지 않는다
 * - 반환값: pid
 */
export async function startDetached(cmd: string, args: string[], { env, log }: { env?: NodeJS.ProcessEnv, log?: string } = {}): Promise<number> {
  mkdirSync(RT_HOME, { recursive: true })
  if (WINDOWS) {
    const r = await run(process.execPath, [join(ROOT, 'src', 'detach.ts'), log ?? '', cmd, ...args], { env, cwd: RT_HOME })
    if (!r.ok) throw new Error(`실행하지 못함: ${cmd}\n${(r.stderr || r.error || '').trim()}`)
    return Number(r.stdout)
  }
  const out = log ? openSync(log, 'a') : 'ignore'
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], env, cwd: RT_HOME })
    child.once('error', fail)
    child.once('spawn', () => { child.unref(); ok(child.pid!) })
  })
}

// ps 의 시작 시각은 시간대에 따라 다르게 나온다
const PS_ENV = { ...OS_ENV, TZ: 'UTC' }

async function ps(args: string[]): Promise<string> {
  const r = await run('ps', args, { env: PS_ENV })
  if (r.missing || r.denied) throw new Error('프로세스 목록(ps)을 읽을 수 없음. 샌드박스 안이면 샌드박스 밖에서 실행하도록 승인받아 다시 실행')
  if (r.error) throw new Error(`프로세스 목록(ps) 실행 실패: ${r.error}`)
  return r.stdout
}

// pid 를 주면 macOS 에서는 그것만 준다
async function table(pid?: number): Promise<Array<{ pid: number, ppid: number, command: string }>> {
  if (WINDOWS) return processes()
  return (await ps([...pid ? ['-p', String(pid)] : ['-A'], '-o', 'pid=,ppid=,command='])).split('\n').flatMap(line => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }] : []
  })
}

// Windows 의 경로는 대소문자와 구분자가 달라도 같은 곳이다. Unity 는 자식에게 '/' 로 바꿔 넘긴다
const plain = (text: string) => WINDOWS ? text.replaceAll('\\', '/').toLowerCase() : text

/**
 * [우리가 띄운 프로세스인지]
 * - pid 는 재사용되므로 명령줄에 marker(사본 경로, 뷰어 인자)가 있어야 우리 프로세스로 본다
 */
export async function isAlive(pid: number | undefined, marker: string): Promise<boolean> {
  if (!pid) return false
  return (await table(pid)).some(p => p.pid === pid && plain(p.command).includes(plain(marker)))
}

// ---------------- 프로세스 식별 (pid + 시작 시각) ----------------

export type ProcessId = { pid: number, started: number }

type Info = { ppid: number, started: number, name: string }

async function processInfo(pid: number): Promise<Info | undefined> {
  if (WINDOWS) return windowsInfo((await processes()).find(p => p.pid === pid))
  // lstart 는 "Mon Dec 21 10:19:48 2026" 처럼 공백 4개를 포함한 고정 형식
  const m = (await ps(['-p', String(pid), '-o', 'ppid=,lstart=,comm='])).match(/^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/m)
  return m ? { ppid: Number(m[1]), started: Date.parse(`${m[2]} UTC`), name: basename(m[3].trim()) } : undefined
}

// npm 으로 설치한 옛 Claude Code 는 node 로 돈다. macOS 에서는 이름이 claude 로 바뀌지만 Windows 에서는 node 그대로다
function windowsInfo(p: Process | undefined): Info | undefined {
  if (!p) return undefined
  const name = p.exe.toLowerCase().replace(/\.exe$/, '')
  return { ppid: p.ppid, started: p.started, name: name === 'node' && plain(p.command).includes('/@anthropic-ai/claude-code/') ? 'claude' : name }
}

export async function isSameProcess(p: ProcessId): Promise<boolean> {
  return (await processInfo(p.pid))?.started === p.started
}

// AI 세션 프로세스의 실행 파일 이름. 데스크톱 앱도 세션마다 이 이름의 프로세스를 띄운다
const SESSION_EXECUTABLES = new Set(['claude', 'codex'])

/**
 * [이 명령을 실행한 AI 세션 프로세스]
 * - 부모를 따라 올라가며 실행 파일 이름이 claude, codex 인 첫 프로세스를 찾는다
 * - 반환값: 세션 밖(사용자 터미널, 뷰어의 다시 켜기)에서 실행했으면 undefined
 */
export async function findSession(): Promise<(ProcessId & { name: string }) | undefined> {
  // Windows 에서는 하나를 볼 때도 전체를 읽는다. 한 번만 읽는다
  const all = WINDOWS ? await processes() : []
  const infoOf = async (pid: number) => WINDOWS ? windowsInfo(all.find(p => p.pid === pid)) : processInfo(pid)
  // 앱(Phalanx)이 정해 준 세션. 앱은 대화마다 AI 프로세스를 따로 띄우고 버튼으로도 명령을 실행한다.
  // 정해 주지 않으면 대화마다 다른 세션이 돼 서로의 게임을 쓰지 못하고 사본을 새로 만든다
  const given = Number(process.env.UNITY_RT_SESSION_PID)
  if (given > 0) {
    const info = await infoOf(given)
    if (info) return { pid: given, started: info.started, name: 'app' }
  }
  let pid = PARENT
  for (let depth = 0; depth < 20 && pid > 1; depth++) {
    const info = await infoOf(pid)
    if (!info) break
    if (SESSION_EXECUTABLES.has(info.name)) return { pid, started: info.started, name: info.name }
    pid = info.ppid
  }
  // Git Bash 의 프로그램(timeout, env, xargs 등)을 거쳐 실행하면 Windows 에서는 부모가 이미 끝나 있어 위로 올라갈 수 없다 (실측).
  // 세션이 자식에게 주는 환경 변수의 pid 를 쓴다. 그 pid 가 지금도 세션 프로그램일 때만 믿는다
  const hinted = Number(process.env.CLAUDE_PID)
  if (WINDOWS && hinted > 0) {
    const info = await infoOf(hinted)
    if (info && SESSION_EXECUTABLES.has(info.name)) return { pid: hinted, started: info.started, name: info.name }
  }
  return undefined
}

export async function currentProcess(): Promise<ProcessId> {
  const info = await processInfo(process.pid)
  if (!info) throw new Error(`자기 프로세스(${process.pid}) 정보를 읽지 못함`)
  return { pid: process.pid, started: info.started }
}

/**
 * [프로젝트에서 실행된 프로세스 묶음]
 * - root 와 그 자손, 그리고 실행 파일이 project 안에 있거나 -projectPath 가 project 인 프로세스
 * - 부모(에디터)가 먼저 끝나 고아가 된 자식(패키지가 띄운 프로세스, 임포트 워커)도 잡는다
 * - root 도 명령줄에 project 가 있을 때만 넣는다. 에디터가 끝난 뒤 pid 가 재사용됐으면 관계없는 프로그램이다
 */
export async function processGroup(root: number | undefined, project: string): Promise<number[]> {
  const children = new Map<number, number[]>()
  const group = new Set<number>()
  const here = plain(project), opened = plain(`-projectPath ${project}`)
  for (const { pid, ppid, command } of await table()) {
    const cmd = plain(command)
    children.set(ppid, [...children.get(ppid) ?? [], pid])
    if (cmd.startsWith(`${here}/`) || cmd.includes(`${opened} `) || cmd.endsWith(opened) || (pid === root && cmd.includes(here))) group.add(pid)
  }
  const queue = [...group]
  for (let i = 0; i < queue.length; i++)
    for (const c of children.get(queue[i]) ?? []) if (!group.has(c)) { group.add(c); queue.push(c) }
  return [...group]
}

/**
 * [바로 아래 자식 프로세스]
 * - 명령줄이 command 와 맞는 것만
 */
export async function childrenOf(parent: number, command: RegExp): Promise<number[]> {
  return (await table()).filter(p => p.ppid === parent && command.test(p.command)).map(p => p.pid)
}

/**
 * [명령줄로 프로세스 찾기]
 * - 명령줄이 start 로 시작하고 part 를 포함하는 프로세스
 */
export async function findProcesses(start: string, part: string): Promise<number[]> {
  return (await table()).filter(p => p.command.startsWith(start) && p.command.includes(part)).map(p => p.pid)
}

/**
 * [프로세스 종료 신호]
 * - 이미 끝난 프로세스면 넘어간다
 */
export function terminate(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  try { process.kill(pid, signal) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e }
}

// ---------------- 포트 ----------------

/**
 * [빈 포트 하나 받기]
 * - OS 가 고른 임시 포트. Unity 에디터가 자동으로 고르는 범위(7800-7849)와 겹치지 않는다
 */
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => res(port))
    })
  })
}

export type ListenSocket = { pid: number, addr: string, port: number }

/**
 * [LISTEN 소켓 목록]
 * - addr: 127.0.0.1, *, [::1] 처럼 lsof 가 보여 주는 주소
 */
export async function listenSockets(): Promise<ListenSocket[]> {
  if (WINDOWS) return listening()
  const r = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'])
  if (r.missing || r.denied) throw new Error('열린 포트 목록(lsof)을 읽을 수 없음')
  const out: ListenSocket[] = []
  let pid = 0
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) {
      const i = line.lastIndexOf(':')
      out.push({ pid, addr: line.slice(1, i), port: Number(line.slice(i + 1)) })
    }
  }
  return out
}

// 여유 메모리 비율(%). OS 가 압축하거나 비울 수 있는 것까지 센 값이다
export async function freeMemory(): Promise<number> {
  if (WINDOWS) return Math.round(freemem() / totalmem() * 100)
  return Number((await run('sysctl', ['-n', 'kern.memorystatus_level'])).stdout)
}
