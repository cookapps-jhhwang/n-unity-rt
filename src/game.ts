// 게임 조작, 코드 반영. 목표 상태가 될 때까지 기다린 뒤 결과를 돌려준다
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentPort, type AgentState, askAgent, isCalm, queryAgent, tellAgent } from './agent.ts'
import { clearImportPending, codeDirs, importPending, pipelineReady, pipelineStarted, type Slot, slotDir, stopHelpers, type SyncResult, syncSlot, usesBurst } from './slot.ts'
import { REFUSED_LIMIT_MS } from './phase.ts'
import { isAlive, sleep } from './sys.ts'
import { cliError, resultOf, unity } from './unity.ts'
import { playHookFile } from './profile.ts'
import { canTalk, exec } from './pipeline.ts'
import { readIfExists } from './files.ts'

/**
 * [상태가 조건에 맞을 때까지 대기]
 * - 바쁘거나 코드를 다시 불러오는 동안은 계속 기다린다. 에디터가 꺼지면 바로 실패한다
 * - 오래 연결을 거부하면 멈춘 것이다. 계속 기다리면 잠금을 잡고 있어 다시 켜지도 못한다
 * - done 이 문자열을 던지면(throw) 그대로 실패한다
 * - 반환값: 조건에 맞은 상태
 */
async function waitState(slot: Slot, what: string, timeoutMs: number, done: (s: AgentState) => boolean): Promise<AgentState> {
  const start = Date.now()
  let seen: AgentState | undefined, refusedAt = 0
  while (Date.now() - start < timeoutMs) {
    const r = await askAgent(slot)
    refusedAt = r.kind === 'refused' ? refusedAt || Date.now() : 0
    if (refusedAt && Date.now() - refusedAt > REFUSED_LIMIT_MS) throw new Error(`${what} 중 Unity 가 응답하지 않음. 다시 켜기: unity-rt restart ${slot.name}`)
    if (r.kind === 'ok') { seen = r.state; if (done(r.state)) return r.state }
    else if (!await isAlive(slot.editorPid, slot.project)) throw new Error(`${what} 중 Unity 가 꺼짐. 로그: ${join(slotDir(slot.name), 'editor.log')}`)
    await sleep(150)
  }
  throw new Error(`${Math.round(timeoutMs / 1000)}초 동안 기다렸지만 아직 ${what} 중. 실패한 것은 아니며 계속 진행될 수 있음 (${seen ? describe(seen) : '에디터 응답 없음'})`)
}

const PLAY_STUCK_MS = 60_000

/**
 * [명령을 받을 수 있을 때까지 대기]
 * - 컴파일, 임포트, 코드 다시 불러오기가 끝난 상태. 잠깐 한가한 틈을 끝난 것으로 보지 않게 두 번 연속 확인한다
 * - 게임 중에는 임포트를 하지 않는다. 그때 오래 응답하지 않으면 무한 루프로 보고 실패한다. 계속 기다리면 다시 켜는 명령까지 막힌다
 */
export async function waitCalm(slot: Slot, timeoutMs = 600_000): Promise<AgentState> {
  let calm = 0
  return waitState(slot, '코드 반영', timeoutMs, s => {
    if (s.willPlay && s.tickAgeMs > PLAY_STUCK_MS) throw new Error(`게임이 ${Math.round(s.tickAgeMs / 1000)}초 동안 응답하지 않음. 다시 켜기: unity-rt restart ${slot.name}`)
    return (calm = isCalm(s) ? calm + 1 : 0) >= 2
  })
}

export function describe(s: AgentState): string {
  const mode = !s.isPlaying ? '정지' : s.isPaused ? '일시정지' : '실행 중'
  const speed = s.speed === 1 ? '' : s.speed === 0 ? ', 최대 배속' : `, ${s.speed}배속`
  const errors = s.errors > 0 ? `, 게임 오류 ${s.errors}번` : ''
  const stuck = s.tickAgeMs > 5000 ? `. ${Math.round(s.tickAgeMs / 1000)}초 동안 응답하지 않음. 계속되면: unity-rt restart ${s.slot}` : ''
  return `${mode}${speed}, 장면 ${s.scene || '(없음)'}, 프레임 ${s.frame}, ${s.width}x${s.height}${errors}${stuck}`
}

/**
 * [공식 CLI 명령을 쓸 수 있는지]
 * - 컴파일 오류가 있는 채로 켠 에디터에는 CLI 서버가 없다. CLI 의 연결 오류 대신 컴파일 오류를 알린다
 * - 공식 CLI 를 부르는 명령은 모두 먼저 부른다. 사본의 서버가 없으면 명령이 사용자 에디터로 간다 (pipelineStarted)
 * - 반환값: 지금 상태
 */
export async function requireCli(slot: Slot): Promise<AgentState> {
  const s = await waitCalm(slot)
  if (s.compileFailed && !await pipelineReady(slot)) throw new Error(`컴파일 오류를 고치고 unity-rt sync 를 실행해야 쓸 수 있음\n${s.compileErrors.join('\n')}`)
  for (let i = 0; i < 40 && !pipelineStarted(slot); i++) await sleep(250)
  if (!pipelineStarted(slot)) throw new Error(`Unity 명령 서버가 시작되지 않음. 다시 켜기: unity-rt restart ${slot.name}`)
  return s
}

// ---------------- 조작 ----------------

async function tell(slot: Slot, action: string, query?: Record<string, string>): Promise<void> {
  const r = await tellAgent(slot, action, query)
  if (!r.ok) throw new Error(r.error ?? `${action} 실패`)
}

/**
 * [게임 시작]
 * - 실행 중이 되고 첫 프레임이 돌 때까지 기다린다
 * - resume: 일시정지된 게임이면 계속하게 한다. 이어서 조건을 기다릴 때는 등록한 뒤에 계속해야 하므로 false (untilMet)
 * - 컴파일 오류가 있거나, 시작했다가 바로 정지하면 이유와 함께 실패한다
 * - fast: 코드를 다시 불러오지 않고 시작한다. 안 되는 상황이면 보통 방식으로 시작한다 (반환값의 fast 가 false)
 */
export async function play(slot: Slot, scene: string | undefined, timeoutMs: number, fast: boolean, resume: boolean): Promise<AgentState> {
  const before = await waitCalm(slot)
  if (before.isPlaying && !scene) return before.isPaused && resume ? pause(slot, false) : before
  if (before.compileFailed) throw new Error(`컴파일 오류가 있어 시작할 수 없음\n${before.compileErrors.join('\n')}`)
  await tell(slot, 'play', { ...scene && { scene }, ...fast && { fast: '1' } })
  let entered = false, idle = 0
  return waitState(slot, '게임 시작', timeoutMs, s => {
    if (s.isPlaying) { entered = true; return s.tickAgeMs < 1000 && s.activity === 'EnteredPlayMode' && (s.isPaused || s.frame > 1) }
    if (s.commandError) throw new Error(s.commandError)
    idle = s.willPlay || s.tickAgeMs > 1000 ? 0 : idle + 1
    // 150ms 간격으로 3초 넘게 Play 로 넘어갈 기미가 없음
    if (entered || idle > 20) throw new Error(`게임이 ${entered ? '시작하자마자 정지됨' : '시작되지 않음'}. 확인: unity-rt logs ${slot.name} --level error`)
    return false
  })
}

// 훅을 건 Unity 와 코드 묶음. 코드를 다시 불러오면(instance 가 바뀌면) 걸어 둔 것이 사라져 다시 건다
const HOOK_MARK = 'hook-armed'

/**
 * [시작 훅 걸기]
 * - 프로젝트의 on-play.cs(profile.ts)를 사본 Unity 에 건다. 게임이 실행 중인 동안 0.5초쯤마다 불리고, true 를 돌려주면 그 판에서는 그만 부른다.
 *   게임을 다시 시작하면 처음부터 다시 부른다
 * - 훅의 본문은 bool 을 돌려주는 C# 문장들이다. 유저 데이터처럼 늦게 준비되는 것은 준비될 때까지 false 를 돌려주며 기다린다
 * - 명령으로 시작하든 화면의 버튼으로 시작하든 걸리게 양쪽에서 부른다. 같은 코드 묶음에는 한 번만 건다 (Unity 안에서도 한 번 더 확인한다)
 * - 훅이 틀려도 게임 시작을 실패로 만들지 않는다. 이유만 알린다
 */
export async function armPlayHook(slot: Slot, state: AgentState, log: (s: string) => void): Promise<void> {
  const file = playHookFile(slot.source)
  if (!file) return
  // 이번에 켠 사본의 명령 서버가 떠 있을 때만 건다. 없는 채로 공식 CLI 로 넘어가면 떠 있는 다른 에디터(사용자의 원본)에서 훅이 돌 수 있다
  if (!pipelineStarted(slot)) return
  const body = readFileSync(file, 'utf8'), version = String(statSync(file).mtimeMs)
  const mark = join(slotDir(slot.name), HOOK_MARK), id = `${state.pid}:${state.instance}:${version}`
  if (readIfExists(mark) === id) return
  // 표식은 하나고 값이 훅의 판이다. 훅을 고쳐 다시 걸면 값이 달라져 먼저 건 것이 스스로 빠진다. 둘이 같이 돌면 서로 값을 덮는다
  const code = `var key = "unity-rt.on-play"; var version = ${JSON.stringify(version)};
if ((System.AppDomain.CurrentDomain.GetData(key) as string) == version) return "already";
System.AppDomain.CurrentDomain.SetData(key, version);
System.Func<bool> hook = () => {
${body}
};
int count = 0; bool done = false, was = false;
UnityEditor.EditorApplication.CallbackFunction tick = null;
tick = () => {
  if ((System.AppDomain.CurrentDomain.GetData(key) as string) != version) { UnityEditor.EditorApplication.update -= tick; return; }
  if (!UnityEditor.EditorApplication.isPlaying) { was = false; return; }
  if (!was) { was = true; done = false; count = 0; }
  if (done || count++ % 30 != 0) return;
  try { done = hook(); } catch (System.Exception e) { done = true; UnityEngine.Debug.LogWarning("[unity-rt] 시작 훅에서 예외. 이번 판에서는 그만 부름: " + e); }
};
UnityEditor.EditorApplication.update += tick;
return "armed";`
  const wrapped = join(slotDir(slot.name), 'on-play.wrapped.cs')
  writeFileSync(wrapped, code)
  try {
    if (await evalCode(slot, { file: wrapped }, 30) === 'armed') log(`[rt] 시작 훅을 걸었음: ${file}`)
    writeFileSync(mark, id)
  } catch (e) {
    const message = (e as Error).message
    // 훅 코드가 틀린 것이면 표시해 두고 다시 컴파일하지 않는다(훅을 고치면 id 가 달라져 다시 건다).
    // 연결이 끊겼거나 늦은 것이면 표시하지 않아 다음에 다시 건다. 표시해 버리면 그 판은 훅 없이 돈다
    if (/COMPILATION_ERROR|error CS\d+/.test(message)) writeFileSync(mark, id)
    log(`[rt] 시작 훅을 걸지 못함. 훅 없이 진행함 (${file})\n${message.split('\n').slice(0, 6).join('\n')}`)
  }
}

export async function stop(slot: Slot): Promise<AgentState> {
  await waitState(slot, '응답 대기', 60_000, () => true)
  await tell(slot, 'stop')
  return waitState(slot, '게임 정지', 120_000, s => !s.isPlaying && !s.willPlay && s.tickAgeMs < 1000)
}

export async function pause(slot: Slot, paused: boolean): Promise<AgentState> {
  const before = await waitState(slot, '응답 대기', 60_000, () => true)
  if (!before.isPlaying) throw new Error('실행 중이 아님')
  await tell(slot, paused ? 'pause' : 'resume')
  return waitState(slot, paused ? '일시정지' : '재개', 60_000, s => s.isPaused === paused)
}

export async function step(slot: Slot, count: number): Promise<AgentState> {
  let s = await waitState(slot, '응답 대기', 60_000, () => true)
  if (!s.isPlaying) throw new Error('실행 중이 아님')
  if (!s.isPaused) s = await pause(slot, true)
  await tell(slot, 'step', { count: String(count) })
  return waitState(slot, '다음 프레임', 60_000, n => {
    if (!n.isPaused || !n.isPlaying) throw new Error(`진행하는 동안 ${n.isPlaying ? '일시정지가 풀림' : '게임이 정지됨'} (${describe(n)})`)
    return n.frame >= s.frame + count
  })
}

export async function mute(slot: Slot, muted: boolean): Promise<AgentState> {
  await waitState(slot, '응답 대기', 60_000, () => true)
  await tell(slot, muted ? 'mute' : 'unmute')
  return waitState(slot, muted ? '소리 끄기' : '소리 켜기', 60_000, s => s.muted === muted)
}

/**
 * [배속]
 * - 1 보통, 0 컴퓨터가 낼 수 있는 만큼. 한 프레임에 지나는 게임 시간은 그대로다 (agent/RtAgent.cs SetSpeed)
 */
export async function setSpeed(slot: Slot, speed: number): Promise<AgentState> {
  const before = await waitState(slot, '응답 대기', 60_000, () => true)
  if (!before.isPlaying) throw new Error('실행 중이 아님')
  await tell(slot, 'speed', { value: String(speed) })
  return waitState(slot, '배속 변경', 60_000, s => s.speed === speed)
}

// ---------------- 입력 ----------------

// 누를 수 있는 것. at 은 screenshot 그림의 왼쪽 위 기준 좌표, blocked 는 지금 누를 수 없는 이유
export type Target = { at: string, name: string, parent: string | null, text: string, blocked: string | null }

export async function listTargets(slot: Slot): Promise<Target[]> {
  if (!(await waitCalm(slot, 60_000)).isPlaying) throw new Error('실행 중이 아님')
  return (await queryAgent<{ targets: Target[] }>(slot, 'GET', 'ui')).targets
}

/**
 * [화면 누르기, 끌기]
 * - 이름, 글자, 좌표를 받는다. 이름과 글자는 나타나서 누를 수 있을 때까지 timeoutMs 동안 기다린다
 * - button: 0 누르지 않고 마우스만 옮김, 1 왼쪽, 2 오른쪽
 * - until: actUntil 이 등록한 조건. 누르기 전에 참이 되면 누르지 않는다
 * - 반환값: 누른 것. 누르지 않았으면 undefined
 */
export async function press(slot: Slot, from: string, to: string | undefined, button: number, holdMs: number, timeoutMs: number, until?: string): Promise<string | undefined> {
  return input(slot, 'press', { from, ...to && { to }, button: String(button), ...until && { until } }, holdMs, timeoutMs)
}

// notches: 휠을 굴릴 칸 수. 양수가 위로
export async function scroll(slot: Slot, on: string, notches: number, timeoutMs: number, until?: string): Promise<string | undefined> {
  return input(slot, 'scroll', { from: on, notches: String(notches), ...until && { until } }, 0, timeoutMs)
}

export async function pressKeys(slot: Slot, keys: string, holdMs: number, until?: string): Promise<string | undefined> {
  return input(slot, 'key', { keys, ...until && { until } }, holdMs, 0)
}

async function input(slot: Slot, route: string, query: Record<string, string>, holdMs: number, timeoutMs: number): Promise<string | undefined> {
  await waitCalm(slot, 60_000)
  const r = await queryAgent<{ pressed: string | null, stopped: string | null }>(slot, 'POST', route, { ...query, hold: String(holdMs), timeout: String(timeoutMs) }, holdMs + timeoutMs * 2 + 20_000)
  return r.pressed === null ? undefined : r.pressed + (r.stopped ? ` (누른 뒤 ${r.stopped})` : '')
}

// ---------------- 게임 오류 ----------------

export type GameError = { message: string, where: string | null, count: number }

/**
 * [아직 알리지 않은 게임 오류]
 * - 종류마다 한 번만 준다. 코드를 다시 불러오는 중이라 답하지 못하면 없는 것으로 보고 다음 명령이 알린다
 */
export async function newErrors(slot: Slot): Promise<GameError[]> {
  return queryAgent<{ errors: GameError[] }>(slot, 'POST', 'errors', {}, 2500).then(r => r.errors, () => [])
}

// ---------------- eval, 조건 대기, 화면 저장 ----------------

/**
 * [C# 실행]
 * - 찾지 못한 이름은 using 을 자동으로 더한다 (한 네임스페이스에만 있을 때)
 */
export async function evalCode(slot: Slot, source: { code: string } | { file: string }, timeoutSec: number): Promise<unknown> {
  const input = 'code' in source ? ['--code', source.code] : ['--file', source.file]
  // 공식 CLI 를 거치지 않고 사본의 명령 서버에 직접 보낸다 (pipeline.ts). 옛 서버면 CLI 로 간다
  if (canTalk(slot.project, slot.editorPid)) return exec(slot.project, ['script', 'eval', ...input, '--auto-import', 'true', '--timeout', String(timeoutSec)], (timeoutSec + 15) * 1000)
  const r = await unity(['command', '--project-path', slot.project, '--result-only', '--format', 'json', 'script', 'eval', '--',
    ...input, '--auto-import', 'true', '--timeout', String(timeoutSec)], (timeoutSec + 15) * 1000)
  if (!r.ok) throw new Error(cliError(r))
  return resultOf(r.stdout)
}

// speed 는 기다리는 동안만 쓴다. pause 면 참이 된 그 프레임에서 멈춘다
export type WaitOptions = { pause?: boolean, speed?: number, timeoutMs: number }
// 참이 된 프레임 번호와, 기다리기 시작했거나 누른 때부터 지난 게임 시간(초). playing 이 false 면 게임을 시작하지 않은 상태에서 참이 됐다
export type Met = { playing: boolean, frame: number, seconds: number }

type Watch = { id: string, instance: string, before: AgentState }

/**
 * [조건 등록]
 * - 에디터 안에서 등록할 때 한 번, 그 뒤 매 프레임 검사한다. 묻지 않은 채 10초가 지나면 에디터가 지운다
 */
async function watch(slot: Slot, condition: string, pauseWhenMet: boolean, mustChange: boolean): Promise<Watch> {
  const before = await requireCli(slot)
  if (pauseWhenMet && !before.isPlaying) throw new Error('실행 중이 아님')
  const [instance, id] = (await evalCode(slot, { code: `return UnityRt.Agent.Watch(() => (${condition}), ${pauseWhenMet}, ${mustChange});` }, 30) as string).split('/')
  if (!id) throw new Error('누르기 전부터 참인 식이라 눌러서 바뀌는지 알 수 없음. 누르지 않음')
  return { id, instance, before }
}

// 아직 참이 아니거나 에디터가 바빠 답하지 못하면 undefined
async function metYet(slot: Slot, { id }: Watch): Promise<Met | undefined> {
  const r = await fetch(`http://127.0.0.1:${agentPort(slot)}/watch?id=${id}`, { signal: AbortSignal.timeout(5000) }).then(x => x.json(), () => ({})) as Partial<Met> & { met?: boolean, error?: string }
  if (r.error) throw new Error(r.error)
  return r.met ? { playing: r.playing!, frame: r.frame!, seconds: r.seconds! } : undefined
}

/**
 * [참이 될 때까지 대기]
 * - 일시정지 상태에서 기다리기 시작했으면 이어서 진행한다. 등록한 뒤에 진행하므로 그사이 조건이 맞는 순간을 놓치지 않는다
 * - 게임이 정지되면 에이전트가 대기를 오류로 끝낸다
 */
async function untilMet(slot: Slot, w: Watch, { speed, timeoutMs }: WaitOptions): Promise<Met> {
  const start = Date.now()
  let ready = false
  while (Date.now() - start < timeoutMs) {
    const reply = await askAgent(slot)
    if (reply.kind === 'ok') {
      if (reply.state.instance !== w.instance) throw new Error('기다리는 동안 코드를 다시 불러와 조건이 사라짐 (컴파일 또는 게임 시작). 게임을 시작한 뒤 다시 실행')
      const met = await metYet(slot, w)
      if (met) return met
      if (!ready) {
        ready = true
        if (speed !== undefined) await tell(slot, 'watch-speed', { id: w.id, value: String(speed) })
        if (w.before.isPlaying && w.before.isPaused) await tell(slot, 'resume')
      }
    } else if (!await isAlive(slot.editorPid, slot.project)) throw new Error('기다리는 동안 Unity 가 꺼짐')
    await sleep(100)
  }
  await tellAgent(slot, 'unwatch', { id: w.id })
  const s = await waitState(slot, '응답 대기', 10_000, () => true)
  throw new Error(`${Math.round(timeoutMs / 1000)}초 안에 조건이 참이 되지 않음 (${describe(s)})`)
}

export async function waitCondition(slot: Slot, condition: string, options: WaitOptions): Promise<Met> {
  return untilMet(slot, await watch(slot, condition, options.pause ?? false, false), options)
}

/**
 * [누른 결과로 조건이 참이 될 때까지 대기]
 * - 누르기 전에 등록해, 누르자마자 지나가는 순간도 잡는다
 * - 여러 개를 누르는 도중에 참이 되면 나머지는 누르지 않는다. act 는 누르지 않았으면 false 를 준다
 */
export async function actUntil(slot: Slot, acts: ((until: string) => Promise<boolean>)[], condition: string, options: WaitOptions): Promise<Met> {
  const w = await watch(slot, condition, options.pause ?? false, true)
  try {
    for (const act of acts) if (!await act(w.id)) break
  } catch (e) {
    await tellAgent(slot, 'unwatch', { id: w.id })
    throw e
  }
  return untilMet(slot, w, options)
}

/**
 * [게임 화면 PNG]
 * - 뷰어와 같은 방식으로 그린다. Overlay UI 를 포함하고, 게임 프레임을 진행시키지 않는다
 */
export async function shot(slot: Slot): Promise<Buffer> {
  await waitCalm(slot, 60_000)
  const r = await fetch(`http://127.0.0.1:${agentPort(slot)}/shot`, { signal: AbortSignal.timeout(100_000) })
  if (!r.ok) throw new Error(((await r.json()) as { error: string }).error)
  return Buffer.from(await r.arrayBuffer())
}

export async function resize(slot: Slot, width: number, height: number): Promise<AgentState> {
  await waitCalm(slot, 60_000)
  await tell(slot, 'size', { width: String(width), height: String(height) })
  return waitState(slot, '크기 변경', 30_000, s => width === 0 || (s.width === width && s.height === height))
}

// ---------------- 코드 반영 ----------------

/**
 * [켜진 에디터에 원본 변경 반영]
 * - 잠금 안에서 부른다. 이번에 시작한 컴파일의 결과를 기다린다. 이전 결과를 읽으면 옛 코드를 새 코드로 착각한다
 * - 끝난 것으로 보는 경우: 새 코드를 불러옴(instance 가 바뀜), 컴파일 실패, 바뀐 어셈블리가 없음
 */
export async function syncRunning(slot: Slot, keep: boolean): Promise<SyncResult> {
  const before = await waitCalm(slot)
  if (before.isPlaying) throw new Error(`실행 중에는 반영할 수 없음. 정지하고 반영한 뒤 다시 시작하려면: unity-rt sync ${slot.name} --play`)
  const unfinished = importPending(slot.name)
  const result = await syncSlot(slot, keep)
  const { touched } = result
  // 컴파일을 기다리는 동안 같이 찾는다. 큰 프로젝트에서 1초쯤 걸린다
  const burst = slot.burstOff && (unfinished || touched.some(p => /\.(cs|dll)$/.test(p) || p === 'Packages/manifest.json')) ? usesBurst(codeDirs(slot.project)) : undefined
  if (touched.length > 0 || unfinished) {
    if (unfinished || touched.some(p => /^Packages\/(manifest|packages-lock)\.json$|^Packages\/[^/]+\/package\.json$/.test(p))) {
      await tell(slot, 'resolve')
      const s = await waitCalm(slot)
      if (s.resolveError) throw new Error(`패키지 반영 실패\n${s.resolveError}`)
    }
    const start = Date.now()
    const { instance, refreshes } = await waitState(slot, '코드 반영', 60_000, () => true)
    await tell(slot, 'refresh')
    let calm = 0
    await waitState(slot, '코드 반영', 1_800_000, s => {
      if (s.commandError) throw new Error(s.commandError)
      const finished = s.instance !== instance || (s.refreshes > refreshes && !s.refreshCompiling)
        || (s.activity === 'compiled' && s.activityAgeMs < Date.now() - start && (s.compileFailed || s.activityAgeMs > 3500))
      return (calm = finished && isCalm(s) ? calm + 1 : 0) >= 2
    })
  }
  clearImportPending(slot.name)
  // 바뀐 것이 없어도 확인한다. 오류가 남은 채 다시 실행했을 때 성공으로 보이면 안 된다
  const after = await waitCalm(slot)
  // 오류가 있는 채로 켠 에디터는 오류를 고쳐야 CLI 서버가 뜬다. 다음 명령이 바로 되도록 기다린다
  if (before.compileFailed && !after.compileFailed) for (let i = 0; i < 60 && !await pipelineReady(slot); i++) await sleep(500)
  // 컴파일 오류로 끝나도 알린다. 오류만 고친 다음 반영에는 Burst 코드가 들어 있지 않아 알릴 기회가 없다
  result.needsBurst = await burst
  if (after.compileFailed) throw new CompileError(result, after.compileErrors.join('\n'))
  await stopHelpers(slot)
  return result
}

export class CompileError extends Error {
  result: SyncResult
  constructor(result: SyncResult, errors: string) {
    super(`컴파일 오류\n${errors}`)
    this.result = result
  }
}
