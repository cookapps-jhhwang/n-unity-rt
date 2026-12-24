// 웹 뷰어 서버: 화면 페이지, 상태, 게임 화면 스트림, 버튼
// - 에디터 상태는 이 서버만 조회해 저장해 두고, 페이지에는 저장한 값을 바로 준다
// - 여기서 부르는 함수는 모두 비동기여야 한다. 동기 실행이 하나라도 있으면 그동안 화면, 상태, 버튼이 함께 멈춘다
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { type AgentReply, type AgentState, agentPort, askAgent, type CommandReply, isCalm, tellAgent } from './agent.ts'
import { armPlayHook } from './game.ts'
import { profileSettings } from './profile.ts'
import { ROOT, RT_HOME, VERSION } from './files.ts'
import { copyExpired, isOpening, liveOwners, ownersGone, stopReason } from './life.ts'
import { readMemo } from './memo.ts'
import { decide, REFUSED_LIMIT_MS, type Verdict } from './phase.ts'
import { begin, type Entry, type Kind, readRecent, summarize } from './recent.ts'
import { isProtected, loadSlot, markUsed, setProtected, type Slot, slotDir, stopEditor, tryLockSlot, updateSlot, verifySlotPorts } from './slot.ts'
import { freePort, isAlive, sleep, startDetached, terminate } from './sys.ts'
import { discardCopy, editedRecently, emptyTrash, removeSlot } from './tidy.ts'

const RT = join(ROOT, 'bin', 'rt.ts')

// ---------------- 띄우기 (rt 명령 쪽) ----------------

function viewerMarker(name: string): string {
  return `rt.ts view ${name} --port`
}

// 슬롯 폴더 밖에 둔다. 화면 서버가 자기 슬롯 폴더를 지울 때, Windows 에서는 그 안의 파일을 연 채로 옮길 수 없다
export const viewerLog = (name: string) => join(RT_HOME, 'logs', `${name}.log`)

export type ViewerInfo = { pid: number, version: string, tabs: number, uptimeMs: number }

/**
 * [실행 중인 뷰어 확인]
 * - 응답의 슬롯 이름을 대조한다. 저장된 포트를 다른 프로그램이 쓰고 있을 수 있다
 * - 반환값: 없거나, 다른 프로그램이거나, 끝나는 중이면 undefined
 */
export async function viewerInfo(slot: Slot, timeoutMs = 2000): Promise<ViewerInfo | undefined> {
  if (!slot.viewerPort) return undefined
  try {
    const r = await fetch(`http://127.0.0.1:${slot.viewerPort}/rt/status`, { signal: AbortSignal.timeout(timeoutMs) })
    const s = await r.json() as ViewerInfo & { app: string, slot: string, closing: boolean }
    return s.app === 'unity-rt' && s.slot === slot.name && !s.closing ? s : undefined
  } catch { return undefined }
}

/**
 * [뷰어 서버를 백그라운드로 실행]
 * - 잠금 안에서 부른다. 이전 뷰어가 남아 있으면 끝낸 뒤 같은 포트로 띄운다
 * - 그 포트를 다른 프로그램이 쓰고 있으면 새 포트로 한 번 더 시도한다
 */
export async function spawnViewer(slot: Slot): Promise<Slot> {
  const marker = viewerMarker(slot.name)
  for (let i = 0; await isAlive(slot.viewerPid, marker); i++) {
    if (i === 0) terminate(slot.viewerPid!)
    if (i === 50) terminate(slot.viewerPid!, 'SIGKILL')
    await sleep(60)
  }
  const log = viewerLog(slot.name)
  mkdirSync(dirname(log), { recursive: true })
  for (const port of [slot.viewerPort ?? await freePort(), await freePort()]) {
    const pid = await startDetached(process.execPath, [RT, 'view', slot.name, '--port', String(port)], { log })
    for (let i = 0; i < 100 && exists(pid); i++) {
      const info = await viewerInfo({ ...slot, viewerPort: port }, 500)
      if (info?.pid === pid) return updateSlot(slot.name, { viewerPid: pid, viewerPort: port })
      await sleep(60)
    }
    if (exists(pid)) terminate(pid)
  }
  throw new Error(`화면 서버를 띄우지 못함. 로그: ${log}`)
}

export async function viewerAlive(slot: Slot): Promise<boolean> {
  return isAlive(slot.viewerPid, viewerMarker(slot.name))
}

/**
 * [뷰어 서버 종료]
 * - 열려 있는 페이지가 꺼진 이유를 받아 갈 시간을 준 뒤 끝낸다
 */
export async function stopViewer(slot: Slot): Promise<void> {
  if (!await viewerAlive(slot)) return
  await sleep(1200)
  terminate(slot.viewerPid!)
  for (let i = 0; i < 50 && await viewerAlive(slot); i++) await sleep(60)
}

// ---------------- 서버 ----------------

const ACTIONS: Record<string, { kind: Kind, text: string }> = {
  play: { kind: 'play', text: '게임 시작' }, stop: { kind: 'stop', text: '게임 정지' }, pause: { kind: 'pause', text: '일시정지' },
  resume: { kind: 'resume', text: '계속' }, step: { kind: 'step', text: '다음 프레임' },
  mute: { kind: 'mute', text: '소리 끄기' }, unmute: { kind: 'unmute', text: '소리 켜기' },
  protect: { kind: 'protect', text: '삭제 방지 켜기' }, unprotect: { kind: 'unprotect', text: '삭제 방지 끄기' },
}
// 페이지는 0.5초마다 상태를 묻는다. 가려진 탭은 브라우저가 1분에 한 번까지 늦춘다
const VISIBLE_MS = 5000, TAB_MS = 90_000
// 페이지에서 누른 시작, 정지가 이 시간 안에 반영되지 않으면 기다리지 않는다
const INTENT_MS = 180_000

const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`)

export async function serveViewer(name: string, port: number): Promise<void> {
  // 시작할 때 한 번만 읽는다. 서버와 페이지의 버전이 항상 같아야 한다
  const html = readFileSync(join(ROOT, 'viewer', 'index.html'), 'utf8').replaceAll('__VERSION__', VERSION)
  const startedAt = Date.now()
  let slot = loadSlot(name)
  let editorAlive = false, starterAlive = false
  let checked = '', checkedAt = 0
  let reply: AgentReply = { kind: 'refused' }
  let last: AgentState | undefined
  let refusedAt = 0
  let hadFrame = false
  let recent: Entry[] = [], recentStamp = 0, running = new Set<string>(), runningAt = 0
  let intent: { kind: 'play' | 'stop', at: number } | undefined
  let intentIdleAt = 0
  let notice: { at: number, title: string, detail: string } | undefined
  let verdict: Verdict = { phase: 'off', why: '' }
  let since = Date.now(), sinceKey = ''
  let closing = ''
  let waking = false
  const tabs = new Map<string, { at: number, visible: boolean }>()

  const watching = () => [...tabs.values()].some(t => t.visible && Date.now() - t.at < VISIBLE_MS)
  const openTabs = () => [...tabs.values()].filter(t => Date.now() - t.at < (t.visible ? VISIBLE_MS : TAB_MS)).length

  /**
   * [화면에서 누른 시작, 정지의 결과 확인]
   * - 시작을 눌렀는데 Unity 가 한가한 채로 시작하지 않으면 (게임 코드가 바로 정지시킨 경우 등) 실패로 알린다
   */
  function settleIntent(): void {
    if (!intent) return
    if (Date.now() - intent.at > INTENT_MS) { intent = undefined; return }
    if (reply.kind !== 'ok') { intentIdleAt = 0; return }
    const s = reply.state
    if (s.isPlaying === (intent.kind === 'play') || s.compileFailed) { intent = undefined; return }
    if (s.willPlay || s.isCompiling || s.tickAgeMs > 1000) { intentIdleAt = 0; return }
    intentIdleAt ||= Date.now()
    if (Date.now() - intentIdleAt < 3000) return
    if (intent.kind === 'play') notice = { at: Date.now(), title: '시작하지 못함', detail: '채팅에서 확인을 요청하세요' }
    intent = undefined
  }

  // 화면의 버튼으로 시작한 게임에도 시작 훅을 건다 (명령으로 시작하면 rt 가 건다)
  let arming = false, armedAt = 0
  function armHook(): void {
    // 걸지 못하면(코드를 다시 불러오는 중 등) 조금 뒤에 다시 한다. 볼 때마다 다시 하면 그동안 계속 컴파일한다
    if (arming || Date.now() - armedAt < 5000 || reply.kind !== 'ok' || !reply.state.isPlaying || !isCalm(reply.state)) return
    arming = true
    armedAt = Date.now()
    armPlayHook(slot, reply.state, log).catch(() => {}).finally(() => { arming = false })
  }

  function judge(): void {
    settleIntent()
    armHook()
    const kinds = new Set(recent.filter(e => running.has(e.id)).map(e => e.kind))
    verdict = decide({
      slot, editorAlive, starterAlive, reply, last,
      syncing: kinds.has('sync'),
      wantPlay: intent?.kind === 'play' || kinds.has('play'),
      wantStop: intent?.kind === 'stop' || kinds.has('stop'),
      refusedMs: refusedAt ? Date.now() - refusedAt : 0,
    })
    // 다시 켜기를 누른 뒤 켜는 rt 가 상태를 쓸 때까지 1초쯤 걸린다. 그동안 버튼이 다시 보이지 않게 한다
    if (waking && !editorAlive && (verdict.phase === 'off' || verdict.phase === 'failed')) verdict = { phase: 'starting' }
    const key = `${verdict.phase} ${verdict.phase === 'live' ? `${last?.isPlaying} ${last?.isPaused}` : ''}`
    if (key !== sinceKey) { sinceKey = key; since = verdict.phase === 'starting' && slot.starting ? slot.starting.at : Date.now() }
  }

  function take(r: AgentReply): void {
    reply = r
    if (r.kind === 'refused') refusedAt ||= Date.now()
    else refusedAt = 0
    if (r.kind === 'ok') { last = r.state; if (r.state.shownFrame >= 0) hadFrame = true }
  }

  async function poll(): Promise<void> {
    if (closing) return
    const fresh = loadSlot(name)
    if (fresh.editorPid !== slot.editorPid) { last = undefined; hadFrame = false; refusedAt = 0; reply = { kind: 'refused' } }
    slot = fresh
    // pid 확인은 매번, 우리 프로세스가 맞는지(ps)는 pid 가 바뀌었을 때와 10초마다
    const pids = `${slot.editorPid} ${slot.starting?.pid}`
    if (pids !== checked || Date.now() - checkedAt > 10_000) {
      [editorAlive, starterAlive] = await Promise.all([isAlive(slot.editorPid, slot.project), isOpening(slot)])
      checked = pids
      checkedAt = Date.now()
    } else {
      editorAlive &&= exists(slot.editorPid!)
      starterAlive &&= exists(slot.starting!.pid)
    }
    if (editorAlive) take(await askAgent(slot))
    const file = join(slotDir(name), 'recent.jsonl')
    const stamp = existsSync(file) ? statSync(file).mtimeMs : 0
    if (stamp !== recentStamp) { recent = readRecent(name); recentStamp = stamp; runningAt = 0 }
    // 끝 줄이 없는 작업은 rt 가 강제 종료된 것일 수 있다. pid 는 재사용되므로 명령줄까지 확인한다
    if (Date.now() - runningAt > 5000) {
      const open = recent.filter(e => e.end === undefined && exists(e.pid))
      const alive = await Promise.all(open.map(e => isAlive(e.pid, 'rt.ts')))
      running = new Set(open.filter((_, i) => alive[i]).map(e => e.id))
      runningAt = Date.now()
    }
    judge()
  }

  function status(): object {
    const s = last
    return {
      app: 'unity-rt', slot: name, pid: process.pid, version: VERSION, closing: !!closing, tabs: openTabs(), uptimeMs: Date.now() - startedAt,
      now: Date.now(), ...verdict, since,
      usualMs: slot.lastStartMs, screen: hadFrame, notice, protected: isProtected(name),
      memo: readMemo(slot),
      canWake: (verdict.phase === 'off' || verdict.phase === 'failed') && !editorAlive && !closing,
      game: s && { playing: s.isPlaying, paused: s.isPaused, frame: s.frame, cameras: s.cameras, speed: s.speed, errors: s.errors, muted: s.muted, screenError: s.screenError, deviceIdError: profileSettings(slot.source).deviceIdLogin === false ? null : s.deviceIdError, width: s.width, height: s.height },
      recent: summarize(recent, running, 12),
    }
  }

  // ---------------- 끄기 ----------------

  /**
   * [뷰어 끝내기]
   * - 잠시 이유를 알린 뒤 끝난다. 그동안 들어온 rt 는 closing 을 보고 새 뷰어를 띄운다
   * - last: 끝나기 전에 마쳐야 하는 일
   */
  async function close(why: string, last?: () => Promise<unknown>): Promise<void> {
    if (closing) return
    closing = why
    verdict = { phase: 'off', why }
    log(`종료: ${why}`)
    try { await last?.() } finally { setTimeout(() => process.exit(0), 3000) }
  }

  let goneAt: number | undefined
  let rounds = 0, tendedAt = Date.now()
  /**
   * [자동으로 끄고 지우기]
   * - 에디터를 먼저 끄고, 더 오래 쓰지 않으면 사본을 지운다. 남겨 둘 사본(copyLife)이면 이 서버만 끝난다
   * - 쓰던 세션이 살아 있으면 사본만 지우고 기다린다. 다시 쓰면 고친 파일까지 넣어 새로 만든다
   */
  async function tend(): Promise<void> {
    // 컴퓨터가 잠들었다 깨면 그동안을 쓰지 않은 시간으로 세지 않는다
    const slept = Date.now() - tendedAt > 30_000
    tendedAt = Date.now()
    if (slept && editorAlive) { markUsed(name); return }
    // 켜는 중인 rt 가 있으면 그 rt 가 책임진다. 세션이 끝난 뒤 다시 켰으면 유예 시간도 처음부터 센다
    if (starterAlive || closing) { goneAt = undefined; return }
    goneAt = await ownersGone(name) ? goneAt ?? Date.now() : undefined
    // 한 번 연결됐던 Unity 가 오래 연결을 거부하면 멈춘 것이다. 꺼야 다시 켤 수 있다
    const hung = () => editorAlive && last && refusedAt > 0 && Date.now() - refusedAt > REFUSED_LIMIT_MS
    const decideStop = async () => hung() ? { what: 'editor' as const, why: 'Unity 가 응답하지 않아 껐어요.' } : stopReason(name, editorAlive, watching(), goneAt)
    const due = await decideStop()
    // 사본을 이미 지웠거나 남겨 둘 것이면 쓰던 세션이 끝나기만 기다린다
    const nothing = due?.what === 'copy' && (!slot.created || !copyExpired(slot)) && (await liveOwners(name)).length > 0
    // 컴파일, Play 뒤에 패키지가 프로세스를 다시 띄울 수 있어 포트는 계속 확인한다
    const checkPorts = editorAlive && ++rounds % 4 === 0
    if ((!due || nothing) && !checkPorts) return
    // rt 명령이 잠금을 잡고 있으면 다음 주기에. 잠금 안에서 다시 판단해 그사이 들어온 사용을 놓치지 않는다
    const unlock = await tryLockSlot(name)
    if (!unlock) return
    try {
      const now = loadSlot(name)
      if (checkPorts) await verifySlotPorts(now)
      // 이 순서로 본다. 그 뒤에 세션이 끝나면 사본만 지우고 유예 시간을 센다
      const live = (await liveOwners(name)).length
      goneAt = await ownersGone(name) ? goneAt ?? Date.now() : undefined
      editorAlive = await isAlive(now.editorPid, now.project)
      const reason = due && await decideStop()
      if (!reason) return
      if (reason.what === 'editor') { log(reason.why); await stopEditor(name, reason.why); return }
      if (await editedRecently(now)) { markUsed(name); return }
      log(reason.why)
      const expired = copyExpired(now)
      if (live === 0) await close(now.stopped?.why ?? reason.why, expired ? () => removeSlot(name) : undefined)
      else if (now.created && expired) await discardCopy(name)
      await emptyTrash()
    } finally { unlock() }
  }

  async function forever(work: () => Promise<void>, interval: () => number): Promise<void> {
    while (true) {
      try { await work() } catch (e) {
        const message = (e as Error).message
        log(`오류: ${message}`)
        if (message.startsWith('슬롯 없음')) await close('사본을 지웠어요.')
      }
      await sleep(interval())
    }
  }

  // ---------------- HTTP ----------------

  const json = (res: ServerResponse, code: number, body: object) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  /**
   * [다른 웹 페이지의 요청 막기]
   * - 사용자가 연 다른 사이트도 127.0.0.1 로 요청을 보낼 수 있다. 우리 페이지와 rt 만 받는다
   */
  function trusted(req: IncomingMessage): boolean {
    const host = req.headers.host
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
    if (req.headers.origin && req.headers.origin !== `http://${host}`) return false
    // 페이지 자체는 주소 뒤에 ?... 가 붙어도 내준다. 페이지를 받는 것만으로는 아무 일도 못 한다
    return req.url === '/' || !!req.url?.startsWith('/?') || req.headers['sec-fetch-site'] !== 'cross-site'
  }

  async function act(action: string): Promise<CommandReply> {
    const { kind, text } = ACTIONS[action]
    // 로그인을 건너뛰는 코드가 빠졌을 수 있다. 그대로 시작하면 실제 서버에 붙는다
    if (kind === 'play' && slot.leftOut) return { ok: false, error: 'AI 가 넣은 임시 코드가 일부 빠졌어요. 채팅에서 이어서 시키세요' }
    markUsed(name)
    const end = begin(name, 'user', kind, text)
    if (kind === 'protect' || kind === 'unprotect') {
      await setProtected(name, kind === 'protect')
      end()
      recent = readRecent(name)
      return { ok: true }
    }
    const r = await tellAgent(slot, action)
    end(!r.ok)
    recent = readRecent(name)
    if (r.state) take({ kind: 'ok', state: r.state })
    if (r.ok && (kind === 'play' || kind === 'stop')) { intent = { kind, at: Date.now() }; intentIdleAt = 0 }
    judge()
    return r
  }

  function wake(): void {
    if (waking || editorAlive) return
    waking = true
    const out = openSync(viewerLog(name), 'a')
    spawn(process.execPath, [RT, 'wake', name], { stdio: ['ignore', out, out], windowsHide: true })
      .on('close', () => { waking = false })
      // 이 서버가 떠 있는 동안 Node 를 업데이트하면 실행 파일 경로가 없어진다
      .on('error', e => { waking = false; log(`다시 켜기 실패: ${e.message}`); notice = { at: Date.now(), title: '열지 못함', detail: '채팅에서 이어서 시키면 다시 열려요' } })
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!trusted(req)) { json(res, 403, { error: '이 화면에서 보낸 요청만 받음' }); return }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    } else if (req.method === 'GET' && url.pathname === '/rt/status') {
      const tab = url.searchParams.get('tab')
      if (tab) tabs.set(tab, { at: Date.now(), visible: url.searchParams.get('visible') === '1' })
      json(res, 200, status())
    } else if (req.method === 'GET' && url.pathname === '/rt/stream') relay(res, () => editorAlive ? agentPort(slot) : undefined)
    else if (req.method === 'POST' && url.pathname === '/rt/wake') { wake(); judge(); json(res, 200, { ok: true, status: status() }) }
    else if (req.method === 'POST' && Object.hasOwn(ACTIONS, url.pathname.replace('/rt/do/', ''))) {
      const r = await act(url.pathname.replace('/rt/do/', ''))
      json(res, 200, { ok: r.ok, error: r.error, status: status() })
    } else json(res, 404, { error: '없는 주소' })
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(e => {
      log(`요청 처리 오류 ${req.method} ${req.url}: ${(e as Error).message}`)
      if (!res.headersSent) json(res, 500, { error: (e as Error).message })
      else res.end()
    })
  })
  server.on('error', e => { log(`열지 못함: ${e.message}`); process.exit(1) })
  server.listen(port, '127.0.0.1', () => {
    log(`화면 ${VERSION}: http://127.0.0.1:${port}/`)
    void forever(poll, () => openTabs() > 0 ? 400 : 1500)
    void forever(tend, () => 2500)
  })
}

function exists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

/**
 * [스트림에서 JPEG 꺼내기]
 * - 반환값: 다 받은 JPEG 들, 아직 덜 받은 나머지
 */
export function splitFrames(data: Buffer): { frames: Buffer[], rest: Buffer } {
  const frames: Buffer[] = []
  for (;;) {
    const head = data.indexOf('\r\n\r\n')
    if (head < 0) return { frames, rest: data }
    const start = head + 4, end = start + Number(/Content-Length: (\d+)/.exec(data.toString('latin1', 0, head))![1])
    if (data.length < end + 2) return { frames, rest: data }
    frames.push(data.subarray(start, end))
    data = data.subarray(end + 2) // JPEG 뒤의 줄바꿈까지
  }
}

/**
 * [게임 화면 스트림 이어 주기]
 * - 브라우저 쪽 연결은 계속 열어 두고, 에디터 쪽이 끊기면 다시 붙인다. 코드를 다시 불러와도 페이지가 할 일이 없다
 * - 브라우저가 느리거나 멈춰도 에디터 쪽은 항상 끝까지 읽고, 밀린 프레임은 버려 최신 것만 보낸다.
 *   읽지 않으면 에이전트의 전송이 막히고, 그 상태로 코드를 다시 불러오면 Unity 전체가 멈춘다 (실측)
 * - 온전한 프레임만 쓴다. Chrome 은 경계가 아닌 데이터로 시작하면 스트림 전체를 표시하지 못한다 (실측)
 * - 다음 프레임의 경계와 머리글을 미리 붙여 보낸다. Chrome 은 다음 머리글을 받아야 앞 프레임을 표시하므로,
 *   그러지 않으면 한 프레임씩 넘길 때 항상 한 장 전 그림이 보인다 (실측)
 */
function relay(res: ServerResponse, agentPortNow: () => number | undefined): void {
  let closed = false
  let waiting: Buffer | undefined // 화면이 앞 프레임을 받는 동안 온 가장 최신 프레임
  let upstream: ReturnType<typeof request> | undefined
  res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=rtframe', 'cache-control': 'no-store' })
  const head = '--rtframe\r\nContent-Type: image/jpeg\r\n\r\n', next = Buffer.from(`\r\n${head}`)
  const send = (jpeg: Buffer) => res.write(Buffer.concat([jpeg, next]))
  res.write(head)
  res.on('close', () => { closed = true; upstream?.destroy() })
  res.on('drain', () => { if (waiting) { send(waiting); waiting = undefined } })
  const retry = () => { if (!closed) setTimeout(attach, 300) }
  const attach = () => {
    if (closed) return
    const port = agentPortNow()
    if (!port) { retry(); return }
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      retry()
    }
    upstream = request({ host: '127.0.0.1', port, path: '/stream' }, up => {
      if (up.headers['content-type'] !== 'multipart/x-mixed-replace; boundary=rtframe') { up.destroy(); end(); return }
      let rest: Buffer = Buffer.alloc(0)
      up.on('data', (d: Buffer) => {
        const r = splitFrames(Buffer.concat([rest, d]))
        rest = r.rest
        const last = r.frames.at(-1)
        if (!last || closed) return
        if (res.writableNeedDrain) waiting = last
        else send(last)
      })
      up.on('close', end)
    })
    upstream.on('error', end)
    upstream.end()
  }
  attach()
}
