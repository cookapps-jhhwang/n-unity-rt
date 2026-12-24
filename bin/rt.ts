#!/usr/bin/env node
// unity-rt CLI
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { type AgentState, askAgent, tellAgent } from '../src/agent.ts'
import { removePath } from '../src/files.ts'
import { armPlayHook, actUntil, CompileError, describe, evalCode, listTargets, type Met, mute, newErrors, pause, play, press, pressKeys, requireCli, resize, scroll, setSpeed, shot, step, stop, syncRunning, type Target, waitCalm, waitCondition } from '../src/game.ts'
import { chooseSlot, claim, COPY_MS, copyLife, ensureSlot, IDLE_MS, isOpening, liveOwners, markBusy, offerViewer, oldEditor, release, usedByOthers, viewerUrl, waitReaders } from '../src/life.ts'
import { allMemos, eraseMemos, type Memo, readMemo, writeMemo } from '../src/memo.ts'
import { begin, type Kind } from '../src/recent.ts'
import { assertSource, checkName, copyEdits, EDITS, editsHint, filesNamed, isProtected, isStale, lastUsed, loadSlot, lockChoice, lockSlot, markUsed, notFolderAbove, projectRoot, registerSlot, sameSource, setProtected, setStale, type Slot, slotDir, slotExists, slotNames, stopEditor, type SyncResult, syncSlot, updateSlot } from '../src/slot.ts'
import { findSession, freeMemory, freePort, isAlive } from '../src/sys.ts'
import { archiveSaved, assertRemovable, emptyTrash, removeSlot, tidy } from '../src/tidy.ts'
import { CLI_ENV, command, editorAppPath, hasCli, hubEditor } from '../src/unity.ts'
import { listCheats, runCheat } from '../src/cheats.ts'
import { playHookFile, playHookPlaces, powerSaveFiles, profileFile, profilePlaces, profileSettings, readProfile } from '../src/profile.ts'
import { serveViewer, stopViewer, viewerInfo } from '../src/view.ts'

const USAGE = `사용법: unity-rt <명령> [슬롯] [인자]

열고 닫기
  open [프로젝트 폴더] [--name 이름 | --new]
                                       열기. 사본을 만들고 Unity 를 켠다. 이미 열려 있으면 원본의 최신 코드를 반영 (--new: 이미 연 것과 따로 하나 더)
  close                                지금 끄기. 다음에 쓸 사본 하나는 남기고, 추가로 연 사본은 지운다. 안 쓰면 자동으로 되므로 보통은 필요 없음
  clean [슬롯]                         안 쓰는 사본을 지금 모두 지우기. 슬롯을 쓰면 그것만 지운다. 고친 파일은 보관한다
  protect, unprotect                   삭제 방지 켜기, 끄기. 켠 사본은 자동 정리와 clean, close 가 지우지 않는다
  restart                              Unity 를 껐다 켜기. 무한 루프 등으로 멈췄을 때 쓴다. 원본의 최신 코드를 반영하고 사본에서 고친 파일은 둔다
  status, list                         상태, 모든 슬롯
  doctor [프로젝트 폴더]                이 프로젝트의 Unity 버전이 깔려 있는지 (JSON)
  cheats [--json], cheat '묶음/이름' [값]
                                       게임에 있는 치트(SRDebugger) 목록 보기, 실행. 값이 있는 치트는 값을 주면 바꾸고 안 주면 지금 값을 본다
  profile [프로젝트 폴더] [--path | --hook]
                                       프로젝트 프로필(그 게임에 들어가는 법, 지킬 것) 보기. --path 는 프로필, --hook 은 시작 훅의 파일 위치만
  memo ['내용']                        사본의 제목 메모 쓰기 (로그인한 계정 등). 내용 없이 쓰면 모든 메모 보기, '' 는 지우기

게임 조작
  play [--scene 경로] [--until '식' [--pause] [--speed 배수|max]] [--fast]
                                       게임 시작. 실행될 때까지 대기 (--until: C# 식이 참이 될 때까지 더 대기, --pause: 그 프레임에서 멈춤, --speed: 그동안만 빠르게, --fast: 코드를 다시 불러오지 않고 바로 시작)
  stop, pause, resume, step [횟수]     정지, 일시정지, 계속, 다음 프레임
  speed 8 | max | 1                    배속. 프레임마다의 계산은 보통 속도와 같다 (max: 낼 수 있는 만큼 빠르게, 1: 보통)
  size 1080x1920 | auto                게임 해상도
  mute, unmute                         게임 소리 끄기, 켜기. 처음에는 꺼져 있음

누르기 (<대상>: 화면에 보이는 글자, 오브젝트 이름, 부모/이름, 또는 screenshot 그림의 왼쪽 위 기준 좌표 960,340)
  ui [--all]                           지금 누를 수 있는 것과 좌표 (--all: 가려지거나 꺼진 것도)
  tap <대상>... [--hold 초]            차례로 누르기. 나타나서 누를 수 있을 때까지 기다린다 (기본 5초)
  drag <대상> <대상> [--hold 초]       누른 채 옮기고 떼기 (목록 넘기기, 칸에 놓기, 조이스틱)
  둘 다 [--right]                      마우스 오른쪽 버튼으로
  move <대상> [<대상>]                 누르지 않고 마우스만 옮기기 (툴팁, 조준, 시점 돌리기)
  scroll <대상> <칸>                   그 자리에서 휠 굴리기 (3: 위로 세 칸, -3: 아래로 세 칸)
  key <키>... [--hold 초]              키 누르기: Space, Escape, W, LeftShift+W
  모두 [--until '식' [--pause] [--speed 배수|max]] [--timeout 초]
                                       누른 결과로 C# 식이 참이 될 때까지 대기. 누르기 전에 등록해 짧은 순간도 잡는다

확인
  screenshot [파일.png]                UI 를 포함한 게임 화면 저장
  logs [--level log|warn|error] [--grep 정규식] [--since-play] [--full]
  eval '코드' | --file 경로            에디터에서 C# 실행 (return 값 출력)
  wait '식' [--pause] [--speed 배수|max] [--timeout 초]
                                       C# 식이 참이 될 때까지 대기 (--pause: 그 프레임에서 멈춤, --speed: 그동안만 빠르게). 일시정지 상태면 이어서 진행한다

코드
  sync [--play] [--keep]               원본 코드 반영, 컴파일 결과까지 대기 (--play: 정지 후 반영하고 다시 시작. --scene, --fast 도 쓸 수 있다. --keep: 사본에서 고친 파일 유지)
  unity <인자...>                      공식 Unity CLI 의 unity command 실행

게임에서 새로 난 오류는 어느 명령이든 끝날 때 한 번 알린다
게임 조작, 누르기, 확인, 코드 명령에 --note '무엇을 확인하는지' 를 붙이면 화면의 최근 작업에 표시됨
슬롯은 이 세션이 쓰는 것이 하나면 생략 가능`

/**
 * [잘못 쓴 명령에 보여 줄 사용법]
 * - 그 명령이 든 묶음만 보여 준다. 전체는 길어 AI 의 컨텍스트를 낭비한다
 */
function usageOf(cmd: string): string {
  return USAGE.split('\n\n').find(group => new RegExp(`^  (\\w+, )*${cmd}\\b`, 'm').test(group)) ?? USAGE
}

// 값을 받는 옵션과 받지 않는 옵션
const OPTIONS: Record<string, { values?: string[], flags?: string[], args: [min: number, max: number] }> = {
  open: { values: ['name'], flags: ['new'], args: [0, 1] }, close: { args: [0, 0] }, clean: { args: [0, 1] }, restart: { args: [0, 0] },
  protect: { args: [0, 0] }, unprotect: { args: [0, 0] },
  status: { flags: ['json'], args: [0, 0] }, list: { args: [0, 0] }, memo: { args: [0, 1] },
  play: { values: ['scene', 'until', 'speed', 'timeout'], flags: ['fast', 'pause'], args: [0, 0] },
  stop: { args: [0, 0] }, pause: { args: [0, 0] }, resume: { args: [0, 0] }, step: { args: [0, 1] },
  speed: { args: [1, 1] }, size: { args: [1, 1] }, mute: { args: [0, 0] }, unmute: { args: [0, 0] },
  ui: { flags: ['all'], args: [0, 0] },
  tap: { values: ['hold', 'until', 'speed', 'timeout'], flags: ['pause', 'right'], args: [1, Infinity] },
  drag: { values: ['hold', 'until', 'speed', 'timeout'], flags: ['pause', 'right'], args: [2, 2] },
  move: { values: ['hold', 'until', 'speed', 'timeout'], flags: ['pause'], args: [1, 2] },
  scroll: { values: ['until', 'speed', 'timeout'], flags: ['pause'], args: [2, 2] },
  key: { values: ['hold', 'until', 'speed', 'timeout'], flags: ['pause'], args: [1, Infinity] },
  screenshot: { args: [0, 1] },
  logs: { values: ['level', 'grep', 'tail'], flags: ['since-play', 'full'], args: [0, 0] },
  eval: { values: ['file', 'timeout'], args: [0, 1] },
  cheats: { flags: ['json'], args: [0, 0] }, cheat: { args: [1, 2] },
  wait: { values: ['speed', 'timeout'], flags: ['pause'], args: [1, 1] },
  sync: { values: ['scene'], flags: ['play', 'fast', 'keep'], args: [0, 0] },
  // 내부용: 뷰어 서버, 화면의 다시 켜기 버튼, 뒤에서 정리
  view: { values: ['port'], args: [0, 0] }, wake: { args: [0, 0] }, tidy: { args: [0, 0] },
}

// 다른 도구에서 같은 뜻으로 쓰는 말과 0.2.0 까지의 이름. 없는 명령이면 맞는 이름을 알려 준다
const SIMILAR: Record<string, string> = {
  up: 'open', start: 'open', launch: 'open', down: 'close', exit: 'close', quit: 'close', kill: 'close',
  delete: 'clean', remove: 'clean', rm: 'clean', prune: 'clean', clear: 'clean', cleanup: 'clean',
  keep: 'protect', pin: 'protect', lock: 'protect', unpin: 'unprotect', unlock: 'unprotect',
  reboot: 'restart', relaunch: 'restart', run: 'play', continue: 'resume', unpause: 'resume', next: 'step', frame: 'step',
  shot: 'screenshot', capture: 'screenshot', log: 'logs', console: 'logs', exec: 'eval', execute: 'eval',
  silence: 'mute', sound: 'unmute', reload: 'sync', refresh: 'sync', update: 'sync', compile: 'sync', resize: 'size', resolution: 'size', ls: 'list', info: 'status',
  title: 'memo', label: 'memo', account: 'memo',
  click: 'tap', press: 'tap', touch: 'tap', swipe: 'drag', hover: 'move', look: 'move', mouse: 'move', wheel: 'scroll', zoom: 'scroll', keys: 'key', type: 'key', input: 'key', buttons: 'ui', elements: 'ui', timescale: 'speed', fast: 'speed',
}

const out = (s: string) => console.log(s)
// 앱의 버튼으로 실행한 명령은 사용자가 한 일로 적는다
const WHO = process.env.UNITY_RT_ACTOR === 'user' ? 'user' as const : 'ai' as const
// 진행 메시지. stdout 은 결과 전용
const info = (s: string) => console.error(s)

type Parsed = { args: string[], opt: Record<string, string | undefined>, flag: Set<string> }

function parse(cmd: string, argv: string[]): Parsed {
  const spec = OPTIONS[cmd]
  const values = [...spec.values ?? [], 'note']
  const p: Parsed = { args: [], opt: {}, flag: new Set() }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) {
      // 인자로 받으면 'tap 시작 -right' 가 왼쪽 버튼으로 누른 뒤에 실패한다
      if (a.startsWith('-') && [...values, ...spec.flags ?? []].includes(a.slice(1))) throw new Error(`${a} 는 -${a} 로 쓴다`)
      p.args.push(a)
      continue
    }
    const name = a.slice(2)
    if (values.includes(name)) {
      if (argv[i + 1] === undefined) throw new Error(`${a} 뒤에 값이 필요함`)
      p.opt[name] = argv[++i]
    } else if (spec.flags?.includes(name)) p.flag.add(name)
    else throw new Error(`${cmd} 에 없는 옵션: ${a}. 쓸 수 있는 옵션: ${[...values, ...spec.flags ?? []].map(o => `--${o}`).join(' ')}`)
  }
  return p
}

const seconds = (text: string | undefined, fallback: number) => {
  if (text === undefined) return fallback * 1000
  const n = Number(text)
  if (!(n > 0)) throw new Error(`시간은 0 보다 큰 초 단위 숫자: ${text}`)
  return n * 1000
}

// 배속. max 는 0 으로 보낸다
const speedOf = (text: string) => {
  const n = text === 'max' ? 0 : Number(text.replace(/x$/, ''))
  if (!(n >= 0) || (n === 0 && text !== 'max') || n > 1000) throw new Error(`배속은 1 (보통), 8 같은 배수, max 중 하나: ${text}`)
  return n
}

/**
 * [대상 슬롯 정하기]
 * - 첫 인자가 슬롯 이름이면 그 슬롯. 아니면 이 세션이 쓰는 슬롯이 하나일 때, 또는 현재 폴더의 프로젝트에 빈 슬롯이 하나일 때 그 슬롯
 * - 여러 개면 고르지 않고 실패한다. 다른 세션의 게임을 조작할 수 있다
 */
async function pickSlot(cmd: string, p: Parsed, [min, max] = OPTIONS[cmd].args): Promise<string> {
  // 첫 인자가 슬롯 이름인지 본다. 식이나 코드면(큰따옴표, >, ? 등) Windows 에서는 이름으로 쓸 수 없는 글자라 slotExists 가 던진다 (0.6.0 실측:
  // eval 'return "a";' 가 「슬롯 이름으로 쓸 수 없음」 으로 실패). 그러면 이름이 아닌 것으로 본다
  const isSlot = (name: string) => { try { return slotExists(name) } catch { return false } }
  const named = p.args[0] && /^[^./\\][^/\\]*$/.test(p.args[0]) && isSlot(p.args[0]) ? p.args.shift() : undefined
  if (p.args.length > max) {
    if (!named && p.args.length === max + 1) loadSlot(p.args[0]) // 슬롯 이름을 잘못 쓴 것. 있는 이름을 알려 주며 실패한다
    throw new Error(`필요 없는 인자: ${p.args.slice(max).join(' ')}\n${usageOf(cmd)}`)
  }
  if (p.args.length < min) throw new Error(`인자가 부족함\n${usageOf(cmd)}`)
  if (named) return checkName(named)
  const names = slotNames(), me = await findSession()
  const mine = (await Promise.all(names.map(async n => me && (await liveOwners(n)).some(o => o.pid === me.pid) ? n : ''))).filter(Boolean)
  if (mine.length === 1) return mine[0]
  const root = projectRoot(process.cwd())
  const here = mine.length > 0 || !root ? [] : (await Promise.all(names.map(async n => sameSource(loadSlot(n), root) && !await usedByOthers(n) ? n : ''))).filter(Boolean)
  if (here.length === 1) return here[0]
  const some = mine.length > 0 ? mine : here
  if (some.length > 0) throw new Error(`어느 슬롯인지 정할 수 없음. 이름을 붙여 다시 실행: ${some.join(', ')}`)
  // 다른 프로젝트의 슬롯을 골라 쓰라고 권하지 않는다
  throw new Error(['이 세션이 연 것이 없음. 열기: unity-rt open <프로젝트 폴더>',
    ...existsSync(EDITS) ? [`지운 사본에서 고친 파일: ${EDITS}`] : [],
    ...names.length > 0 ? [`다른 슬롯: ${names.map(n => `${n} (${loadSlot(n).source})`).join(', ')}`] : []].join('\n'))
}

function reportSync(r: SyncResult): void {
  const n = r.changed.length
  out(n === 0 ? '[rt] 원본에서 바뀐 파일 없음' : `[rt] 원본 변경 ${n}개 반영${n <= 10 ? `: ${r.changed.join(', ')}` : ''}`)
  if (r.reverted.length > 0) out(`[rt] 사본에서 바뀐 파일 ${r.reverted.length}개를 원본으로 되돌림: ${r.reverted.slice(0, 10).join(', ')} (바뀐 내용 보관: ${r.backup})`)
  if (r.needsBurst) out('[rt] 반영한 코드에 [BurstCompile] 이 있지만 이 Unity 는 Burst 를 끄고 켰음. Burst 오류도 나오지 않는다. Burst 로 확인하려면: unity-rt restart')
  if (r.kept.length > 0) out(`[rt] 사본에서 바뀐 파일 ${r.kept.length}개는 그대로 둠: ${r.kept.slice(0, 10).join(', ')}`)
}

const syncText = (r: SyncResult) => `바뀐 코드 반영${r.changed.length > 0 ? ` (파일 ${r.changed.length}개)` : ''}`

/**
 * [다시 넣지 못한 파일 안내]
 * - 심볼릭 링크 폴더 안이면 따로 알린다. 그 경로에 그대로 다시 넣으면 원본이 바뀐다
 */
function leftOutText(slot: Slot, { paths, backups }: NonNullable<Slot['leftOut']>): string {
  const links = [...new Set(paths.map(p => notFolderAbove(slot.project, p)))].filter(d => d !== undefined && lstatSync(join(slot.project, d)).isSymbolicLink())
  return [`사본을 새로 만들면서 전에 고친 파일 ${paths.length}개를 넣지 않음 (그사이 원본이 바뀌었거나 심볼릭 링크 폴더 안): ${paths.slice(0, 10).join(', ')}`,
    `고친 내용 보관: ${backups.join(', ')}`,
    ...links.length > 0 ? [`주의: ${links.join(', ')} 는 원본과 같은 폴더라 여기에 쓰면 원본이 바뀜. 사본에서 링크를 지우고 실제 폴더로 복사한 뒤 넣기`] : []].join('\n')
}

/**
 * [남겨 둔 사본을 열지 않고 쓰는 것 막기]
 * - 며칠 전 코드와 이전 세션의 임시 코드가 들어 있을 수 있다. open 이 원본을 반영한다
 * - 얼마 전까지 쓴 것은 앱을 다시 시작해 세션이 바뀐 것일 수 있어 이어서 쓴다. 열다가 끊긴 것(isStale)은 다시 연다
 */
async function assertOpened(name: string): Promise<void> {
  const me = await findSession()
  const left = Date.now() - lastUsed(name) > COPY_MS && loadSlot(name).created && !(await liveOwners(name)).some(o => o.pid === me?.pid)
  if (left || isStale(name))
    throw new Error(`전에 쓰고 남겨 둔 사본이라 지금 원본과 다를 수 있음. 먼저 열기: unity-rt open ${name}`)
}

const PUT_BACK = '필요하면 다시 넣고 unity-rt sync --keep. 필요 없으면 같은 명령을 다시 실행'

/**
 * [게임이나 Unity 를 쓰는 명령의 슬롯 준비]
 * - 사본을 새로 만들면서 빠진 파일이 있으면 한 번 실패한다. 로그인을 건너뛰는 코드가 빠진 채로 시작하면 실제 서버에 붙는다
 */
async function ready(name: string): Promise<Slot> {
  await assertOpened(name)
  const slot = await ensureSlot(name, info)
  if (slot.leftOut) throw new Error(`${leftOutText(slot, slot.leftOut)}\n${PUT_BACK}`)
  return slot
}

/**
 * [작업 실행]
 * - 도는 동안 슬롯을 사용 중으로 두고, 화면의 최근 작업에 시작과 끝을 남긴다
 */
async function working<T>(name: string, kind: Kind, text: string, work: () => Promise<T>, done?: (r: T) => string): Promise<T> {
  const release = await markBusy(name)
  const end = begin(name, WHO, kind, text)
  try {
    const r = await work()
    end(false, done?.(r))
    return r
  } catch (e) { end(true); throw e } finally { markUsed(name); release() }
}

// 여유 메모리가 이보다 적으면 알린다(%). Unity 하나가 1.5GB 에서 시작해 게임에 따라 더 쓴다 (실측)
const LOW_MEMORY = 25

/**
 * [그사이 난 게임 오류 알리기]
 * - 종류마다 한 번만 알린다. 명령이 성공했는지와는 다른 일이라 결과와 종료 코드는 바꾸지 않는다
 */
async function reportErrors(slot: Slot): Promise<void> {
  const errors = await newErrors(slot)
  if (errors.length === 0) return
  info(`[rt] 게임에서 새로 난 오류 ${errors.length}종류`)
  for (const e of errors.slice(0, 3)) info(`  ${e.message}${e.where ? ` (${e.where})` : ''}${e.count > 1 ? ` - ${e.count}번` : ''}`)
  info(`  ${errors.length > 3 ? `외 ${errors.length - 3}종류. ` : ''}자세히: unity-rt logs ${slot.name} --since-play --level error --full`)
}

async function open(p: Parsed): Promise<void> {
  // 폴더 대신 슬롯 이름을 써도 된다
  const named = p.args[0] && !existsSync(p.args[0]) && slotNames().includes(p.args[0].normalize('NFC')) ? loadSlot(p.args[0]) : undefined
  if (named && !p.flag.has('new')) p.opt.name ??= named.name
  const source = projectRoot(named?.source ?? p.args[0] ?? process.cwd())
  if (!source) throw new Error(`Unity 프로젝트 폴더가 아님: ${resolve(p.args[0] ?? process.cwd())}`)
  if (p.flag.has('new') && p.opt.name) throw new Error('--new 는 이름을 알아서 정함. --name 과 같이 쓰지 않는다')
  const me = await findSession(), unlock = await lockChoice(info)
  let name: string, fresh: boolean, known: boolean, others: boolean
  try {
    name = p.opt.name ? checkName(p.opt.name) : await chooseSlot(source, p.flag.has('new'))
    // 이미 있는 슬롯은 다른 rt 가 몇 분 동안 잠그고 켜는 중일 수 있다. 등록하려고 기다리지 않는다
    fresh = !slotExists(name) && await registerSlot(source, name)
    if (!fresh) assertSource(name, source)
    await oldEditor(loadSlot(name))
    // 열다가 끊겨 아직 원본을 반영하지 않은 사본은 아무도 쓴 적이 없는 것이다. 처음 여는 것과 같이 한다
    const stale = isStale(name)
    known = !stale && (await liveOwners(name)).some(o => o.pid === me?.pid)
    others = !stale && await usedByOthers(name)
    if (!fresh && !known && !others) setStale(name, true)
    await claim(name)
    // AI 세션 밖에서 열면 쓰는 세션으로 기록되지 않는다. 끝날 때까지 사용 중으로 두어, 동시에 실행한 다른 open --new 가 같은 슬롯을 고르지 않게 한다
    process.once('exit', await markBusy(name))
  } finally { unlock() }
  const before = loadSlot(name)
  const on = await isAlive(before.editorPid, before.project), now = on ? await askAgent(before) : undefined
  const free = on ? 100 : await freeMemory()
  if (free < LOW_MEMORY) info(`[rt] 여유 메모리가 ${free}% 라 컴퓨터가 느려질 수 있음. 다 쓴 사본 끄기: unity-rt close <슬롯> (unity-rt list 로 확인)`)
  // 원본을 반영하면 안 되는 이유. 다른 세션의 작업, 실행 중인 게임, 이 세션이 사본에 넣은 코드, 삭제 방지를 켠 사본에서 고친 것을 지킨다
  const edited = (known || isProtected(name)) && (await copyEdits(before)).length > 0 ? ' --keep' : ''
  const skip = fresh || !before.created ? undefined
    : others ? `다른 세션도 쓰는 중이라 원본 변경은 반영하지 않음. 따로 쓰려면: unity-rt open --name <다른 이름>`
      : now?.kind === 'ok' && now.state.isPlaying ? `게임이 실행 중이라 원본 변경은 반영하지 않음. 반영하고 다시 시작: unity-rt sync ${name} --play${edited}`
        : edited ? `사본에서 고친 파일이 있어 원본 변경은 반영하지 않음. 고친 파일을 두고 반영: unity-rt sync ${name} --keep` : undefined
  if (skip) setStale(name, false)
  let empty = !before.created
  // 이전 세션이 고친 파일은 넣지 않는다. 사본이 남아 있을 때 원본으로 되돌리는 것과 같다. 삭제 방지를 켠 사본은 그대로 넣는다
  const leave = !known && !others && !isProtected(name)
  try {
    if (!fresh && empty && leave) {
      const unlock = await lockSlot(name, info)
      try { await archiveSaved(name) } finally { unlock() }
    }
    if (empty || skip) {
      await ensureSlot(name, info)
      // 기다리는 사이 화면의 다시 켜기가 사본을 만들었으면 이전 세션이 고친 파일이 들어 있다
      if (isStale(name) && leave) await sync(name, false, false)
      setStale(name, false)
    } else await sync(name, false, false)
  } catch (e) {
    // 기다리는 사이 자동 정리가 지운 슬롯이면 새로 만든다
    if (slotExists(name)) throw e
    await registerSlot(source, name)
    await ensureSlot(name, info)
    empty = true
  }
  const slot = loadSlot(name)
  if (skip) out(`[rt] ${skip}`)
  const hint = empty && leave ? editsHint(name, source).trim() : ''
  if (hint) out(`[rt] ${hint}`)
  // 'open && play' 로 묶어 실행해도 빠진 채로 시작하지 않게 실패로 끝낸다
  if (slot.leftOut) { out(`[rt] ${leftOutText(slot, slot.leftOut)}\n${PUT_BACK}`); process.exitCode = 1 }
  out(`슬롯: ${name}\n화면: ${viewerUrl(slot)}\n사본: ${slot.project}`)
  const guide = profileFile(source)
  if (guide) out(`프로필: ${guide} (이 게임에 들어가는 법과 지킬 것. 시작하기 전에 읽기)`)
  const hook = playHookFile(source)
  if (hook) out(`시작 훅: ${hook} (게임이 실행 중인 동안 스스로 불림)`)
  else {
    // 방치형 게임은 조작이 없으면 절전 화면이 게임을 덮는다. 사본은 아무도 손을 대지 않는다
    const saver = await powerSaveFiles(source).catch(() => [])
    if (saver.length > 0) out(`[rt] 절전 모드로 보이는 코드가 있음: ${saver.join(', ')}\n  조작이 없으면 절전 화면이 게임을 덮어 사본에서는 그 화면만 보게 됨. 시작 훅에서 끄기를 권함 (skills/unity-rt/references/boot.md 의 "시작 훅"). 훅 위치: unity-rt profile --hook`)
  }
  const r = await askAgent(slot)
  if (r.kind === 'ok') {
    out(`상태: ${describe(r.state)}`)
    reportNotes(slot, r.state)
    if (r.state.screenError) out(`[rt] 화면을 볼 수 없음: ${r.state.screenError}`)
    if (r.state.compileFailed) { out(`[rt] 컴파일 오류가 있음\n${r.state.compileErrors.join('\n')}`); process.exitCode = 1 }
  }
  await offerViewer(slot, out)
}

/**
 * [원본 코드 반영]
 * - 꺼져 있으면 파일을 먼저 맞추고 켠다. 켠 뒤에 맞추면 임포트와 컴파일을 두 번 한다. 되돌린 파일은 켜지 못해도 알 수 있게 켜기 전에 알린다
 * - keep 이면 전에 고친 파일이 모두 들어 있어야 한다. 빠진 것이 있으면 실패한다
 */
async function sync(name: string, keep: boolean, replay: boolean, note?: string): Promise<void> {
  if (keep) await assertOpened(name)
  // 열다가 끊긴 사본은 아직 아무도 쓴 적이 없다. 남아 있는 것은 이전 세션이 고친 것이라 보관하고 되돌린다
  if (!keep && !isStale(name) && await usedByOthers(name) && (await copyEdits(loadSlot(name))).length > 0)
    throw new Error(`다른 세션도 쓰는 중인 사본에 고친 파일이 있어 원본으로 되돌리지 않음. 고친 파일을 두고 반영: unity-rt sync ${name} --keep`)
  let synced: SyncResult | undefined
  // 꺼졌는지는 잠금 안에서 본다. 기다리는 동안 다른 rt 가 켰으면 켜진 에디터에 반영해야 한다
  const unlock = await lockSlot(name, info)
  try {
    await waitReaders(name)
    const slot = loadSlot(name)
    if (slot.created && !await isAlive(slot.editorPid, slot.project)) synced = await syncSlot(slot, keep)
  } finally { unlock() }
  if (synced) reportSync(synced)
  const slot = keep ? await ready(name) : await ensureSlot(name, info)
  if (synced) {
    const s = await waitCalm(slot)
    begin(name, WHO, 'sync', note ?? syncText(synced))(s.compileFailed)
    if (s.compileFailed) throw new Error(`컴파일 오류\n${s.compileErrors.join('\n')}`)
    return
  }
  if (replay) await working(name, 'stop', '게임 정지', () => stop(slot))
  reportSync(await working(name, 'sync', note ?? '바뀐 코드 반영', async () => {
    const unlock = await lockSlot(name, info)
    try { await waitReaders(name); return await syncRunning(slot, keep) } finally { unlock() }
  }, note ? undefined : syncText))
}

async function status(name: string, asJson: boolean): Promise<void> {
  const slot = loadSlot(name)
  const editorAlive = await isAlive(slot.editorPid, slot.project)
  const [reply, viewer, owners, opening] = await Promise.all([editorAlive ? askAgent(slot) : undefined, viewerInfo(slot), liveOwners(name), isOpening(slot)])
  const idle = Math.round((Date.now() - lastUsed(name)) / 1000)
  if (asJson) {
    out(JSON.stringify({ ...slot, editorAlive, agent: reply?.kind === 'ok' ? reply.state : reply?.kind ?? null, viewer: viewer ? { url: viewerUrl(slot), tabs: viewer.tabs } : null, memo: readMemo(slot) ?? null, owners: owners.map(o => o.pid), idleSec: idle, idleLimitSec: IDLE_MS / 1000 }, null, 2))
    return
  }
  const text = opening ? `여는 중 (${slot.starting!.step})`
    : slot.starting ? `여는 작업이 중간에 끊김. 이어서 하기: unity-rt open ${name}`
    : !editorAlive ? `꺼짐${slot.failed ? ` - ${slot.failed.title}\n${slot.failed.detail}` : slot.stopped ? ` - ${slot.stopped.why}` : ''}`
    : reply?.kind !== 'ok' ? (reply?.kind === 'slow' ? '에디터가 바쁨' : '코드를 다시 불러오는 중')
      : reply.state.isCompiling ? '컴파일 중' : reply.state.compileFailed ? `컴파일 오류\n${reply.state.compileErrors.join('\n')}` : describe(reply.state)
  out(`슬롯: ${name} (원본 ${slot.source})\n상태: ${text}\n화면: ${viewer ? `${viewerUrl(slot)} (열린 탭 ${viewer.tabs}개)` : '꺼짐'}\n사본: ${slot.created ? slot.project : '아직 없음. 켤 때 만들고, 전에 고친 파일이 있으면 같이 넣음'}`)
  reportNotes(slot, reply?.kind === 'ok' ? reply.state : undefined)
  const edits = await copyEdits(slot)
  if (edits.length > 0) out(`사본에서 바뀐 파일: ${edits.slice(0, 20).join(', ')}`)
  out(`마지막 사용: ${ago(idle)}, 쓰는 세션 ${owners.length}개${isProtected(name) ? ', 삭제 방지 켜짐' : ''}`)
}

const ago = (sec: number) => sec < 60 ? '방금' : sec < 3600 ? `${Math.floor(sec / 60)}분 전` : sec < 86400 ? `${Math.floor(sec / 3600)}시간 전` : `${Math.floor(sec / 86400)}일 전`

async function list(): Promise<void> {
  const names = slotNames()
  if (names.length === 0) { out('슬롯 없음. 열기: unity-rt open <프로젝트 폴더>'); return }
  const me = await findSession()
  const rows = await Promise.all(names.map(async n => {
    const slot = loadSlot(n)
    const [on, owners, opening] = await Promise.all([isAlive(slot.editorPid, slot.project), liveOwners(n), isOpening(slot)])
    const who = owners.some(o => o.pid === me?.pid) ? '이 세션' : owners.length > 0 ? '다른 세션' : '-'
    return [n, `${opening ? '여는 중' : on ? '켜짐' : '꺼짐'}${isProtected(n) ? ', 삭제 방지' : ''}`, who, ago((Date.now() - lastUsed(n)) / 1000), slot.source]
  }))
  printTable([['슬롯', '상태', '사용', '마지막 사용', '원본'], ...rows])
}

function printTable(table: string[][]): void {
  // 한글은 화면에서 두 칸을 차지한다
  const width = (s: string) => [...s].reduce((w, c) => w + (/[ᄀ-ᇿ⺀-꓏가-힣＀-｠]/.test(c) ? 2 : 1), 0)
  const widths = table[0].map((_, i) => Math.max(...table.map(r => width(r[i]))))
  for (const r of table) out(r.map((c, i) => i === r.length - 1 ? c : c + ' '.repeat(widths[i] - width(c) + 2)).join(''))
}

/**
 * [메모와 주의 알리기]
 * - 기기 ID 를 나누지 못했으면 기기 ID 로 로그인하는 게임에서 사용자 에디터와 같은 계정이 된다
 */
function reportNotes(slot: Slot, s: AgentState | undefined): void {
  const memo = readMemo(slot)
  if (memo) out(`메모: ${memo.text} (${ago((Date.now() - memo.at) / 1000)})`)
  if (s?.deviceIdError && profileSettings(slot.source).deviceIdLogin !== false) out(`[rt] 기기 ID 를 나누지 못함. 기기 ID 로 로그인하는 게임이면 사용자 에디터와 같은 계정이 됨: ${s.deviceIdError}`)
}

function memo(name: string, text: string | undefined): void {
  const slot = loadSlot(name)
  if (text !== undefined) writeMemo(slot, text)
  const now = readMemo(slot)
  out(now ? `메모: ${now.text}` : `메모 없음: ${name}`)
}

function printMemos(all: (Memo & { name: string })[]): void {
  if (all.length === 0) { out('메모 없음'); return }
  printTable([['슬롯', '쓴 시각', '원본', '메모'], ...all.map(m => [m.name, ago((Date.now() - m.at) / 1000), m.source, m.text])])
}

/**
 * [지운 사본의 메모]
 * - 보기와 지우기만 된다. 슬롯이 없어 새로 쓸 곳이 없다
 * - 이름이 같은 다른 프로젝트의 메모도 있으면 지우지 않는다. 어느 것인지 알 수 없다
 */
function oldMemo(name: string, text: string | undefined): void {
  if (text) throw new Error(`지운 사본이라 메모를 쓸 수 없음: ${name}. 메모를 지우려면: unity-rt memo ${name} ''`)
  const all = allMemos().filter(m => m.name === name)
  if (text === undefined) return printMemos(all)
  if (all.length > 1) throw new Error(`이름이 같은 메모가 여러 개라 지우지 않음. 지울 프로젝트를 ${name} 이름으로 연 뒤 다시 실행: ${all.map(m => m.source).join(', ')}`)
  eraseMemos(name)
  out(`메모 지움: ${all[0].text}`)
}

type LogEntry = { timestampUtc: string, level: string, message: string, stackTrace?: string }

async function logs(name: string, p: Parsed): Promise<void> {
  const level = p.opt.level ?? 'log'
  if (!['log', 'warn', 'error'].includes(level)) throw new Error('--level 은 log, warn, error 중 하나')
  // 공식 패키지가 보관하는 최대 줄 수
  const tail = Number(p.opt.tail ?? 2000)
  if (!Number.isInteger(tail) || tail < 1) throw new Error('--tail 은 1 이상의 정수')
  const grep = p.opt.grep ? new RegExp(p.opt.grep, 'i') : undefined
  const slot = await ready(name)
  await requireCli(slot)
  const r = await working(name, 'other', p.opt.note ?? '콘솔 로그 확인', () =>
    command<{ entries: LogEntry[] }>(slot.project, ['console', 'get', '--tail', String(tail), '--level', level]))
  if (!p.opt.tail && r.entries.length === tail) info(`[rt] 최근 ${tail}줄만 확인함. 더 앞의 로그는 빠졌을 수 있음`)
  const now = p.flag.has('since-play') ? await waitCalm(slot) : undefined
  if (now?.playedAt === 0) throw new Error('이번에 켠 뒤로 게임을 시작한 적이 없음')
  const since = now?.playedAt ?? 0
  // 같은 메시지는 묶는다. 처음과 마지막 시각을 남겨 순서를 알 수 있게 한다
  const groups = new Map<string, { first: string, last: string, count: number, e: LogEntry }>()
  for (const e of r.entries) {
    if (Date.parse(e.timestampUtc) < since || (grep && !grep.test(e.message))) continue
    const key = `${e.level}\n${e.message}`, g = groups.get(key)
    if (g) { g.last = e.timestampUtc; g.count++ } else groups.set(key, { first: e.timestampUtc, last: e.timestampUtc, count: 1, e })
  }
  const time = (t: string) => new Date(t).toTimeString().slice(0, 8)
  const full = p.flag.has('full')
  for (const { first, last, count, e } of groups.values()) {
    const lines = e.message.trimEnd().split('\n')
    const text = full ? e.message.trimEnd() : lines[0].slice(0, 400) + (lines.length > 1 ? ` (+${lines.length - 1}줄, --full 로 전체)` : '')
    out(`${time(first)}${count > 1 ? `~${time(last)} ${count}번` : ''} [${e.level}] ${text}`)
    if (full && e.stackTrace) out(e.stackTrace.trimEnd().split('\n').map(l => `    ${l}`).join('\n'))
  }
  if (groups.size === 0) out('해당하는 로그 없음')
}

function saveShot(name: string, target: string | undefined, png: Buffer): string {
  if (target) { const file = resolve(target); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, png); return file }
  const dir = join(slotDir(name), 'shots')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.png`)
  writeFileSync(file, png)
  // 최근 30장만 남긴다
  for (const old of readdirSync(dir).sort().slice(0, -30)) removePath(join(dir, old))
  return file
}

/**
 * [Unity 끄기]
 * - 다른 세션이 쓰는 중이면 실패한다. 잠금을 기다리는 사이 쓰기 시작했을 수 있어 잠금 안에서 다시 본다
 * - then: 잠금 안에서 이어서 할 일
 */
async function turnOff(name: string, why: string, then?: () => Promise<void>): Promise<void> {
  const refuse = async () => {
    if (await usedByOthers(name)) throw new Error(`다른 세션이 쓰는 중이라 끄지 않음: ${name}. 그 세션이 쓰지 않으면 자동으로 꺼지고 지워짐`)
  }
  await refuse()
  const unlock = await lockSlot(name, info)
  try {
    await refuse()
    await stopEditor(name, why)
    await then?.()
  } finally { unlock() }
}

async function close(name: string): Promise<void> {
  if (copyLife(loadSlot(name)) === COPY_MS) return remove(name)
  await turnOff(name, '요청으로 껐어요.', async () => { await stopViewer(loadSlot(name)); await release(name) })
  out(`[rt] 끔: ${name}. ${isProtected(name) ? '삭제 방지가 켜져 있어 사본은 남겨 둠' : `다음에 쓰도록 사본은 남겨 둠. 지우기: unity-rt clean ${name}`}`)
}

/**
 * [슬롯 하나를 끄고 지우기]
 */
async function remove(name: string): Promise<void> {
  assertRemovable(name)
  await turnOff(name, '요청으로 껐어요.', async () => {
    await stopViewer(loadSlot(name))
    const backup = await removeSlot(name)
    out(`[rt] 끄고 사본을 지움: ${name}${backup ? `. 사본에서 고친 파일 보관: ${backup}` : ''}`)
  })
  await emptyTrash()
}

async function clean(now: boolean): Promise<void> {
  const all = await tidy(now)
  const removed = all.filter(t => t.removed)
  out(removed.length === 0 ? '지울 사본 없음' : `안 쓰는 사본 ${removed.length}개를 지움`)
  for (const t of all) out(`  ${t.name}: ${t.removed ? `지움${t.backup ? `. 고친 파일 보관: ${t.backup}` : ''}` : `슬롯은 남김 - ${t.why}`}`)
}

/**
 * [Unity 다시 켜기]
 * - 끈 사이 원본의 최신 코드를 반영한다. 켜질 때 멈추는 코드가 사본에 들어갔으면 그대로는 또 멈춘다
 * - 열다가 끊긴 사본이어도 막지 않는다. Unity 가 멈춰 있으면 open 이 끝나지 못한다. 이전 세션이 고친 파일은 open 과 같이 보관하고 되돌린다
 */
async function restart(name: string): Promise<void> {
  const stale = isStale(name)
  if (!stale) await assertOpened(name)
  let result: SyncResult | undefined
  await turnOff(name, '다시 켜는 중이에요.', async () => {
    await waitReaders(name)
    const slot = loadSlot(name)
    if (slot.created) result = await syncSlot(slot, !stale || isProtected(name))
  })
  if (result) reportSync(result)
  const slot = await ready(name)
  await offerViewer(slot, info)
  const s = await waitCalm(slot)
  if (s.compileFailed) throw new Error(`컴파일 오류\n${s.compileErrors.join('\n')}`)
  out(describe(s))
}

/**
 * [공식 Unity CLI 그대로 실행]
 * - --project-path 는 rt 가 붙인다. 사용자 에디터를 가리키지 못하게 막는다
 */
async function passthrough(argv: string[]): Promise<void> {
  const at = argv.indexOf('--note'), note = at < 0 ? undefined : argv.splice(at, 2)[1]
  const p: Parsed = { args: argv, opt: {}, flag: new Set() }
  const name = await pickSlot('unity', p, [1, Infinity])
  const args = p.args
  if (args.some(a => /^--project-path(=|$)/.test(a))) throw new Error('--project-path 는 rt 가 붙임. 빼고 다시 실행')
  if (args.includes('capture') && args.includes('screen')) throw new Error('--source screen 은 사용자 화면에 Unity 창을 띄움. 대신: unity-rt screenshot')
  const slot = await ready(name)
  await offerViewer(slot, info)
  await requireCli(slot)
  // 테스트와 메뉴는 프로젝트 코드를 실행한다. static 값이 바뀔 수 있어 다음 --fast 는 보통 방식으로 시작하게 한다
  // 명령 앞에 옵션이 오거나 여러 명령을 JSON 하나로 묶을 수도 있어 전체에서 찾는다. 잘못 걸려도 시작이 몇 초 늦을 뿐이다
  if (/\btest\b|invoke_menu/.test(args.join(' '))) await tellAgent(slot, 'touched')
  try {
    process.exitCode = await working(name, 'other', note ?? 'Unity 명령 실행', () => new Promise<number>((ok, fail) => {
      const child = spawn('unity', ['--no-banner', '--non-interactive', 'command', '--project-path', slot.project, ...args], { stdio: 'inherit', env: CLI_ENV })
      child.on('error', fail)
      child.on('close', c => ok(c ?? 1))
    }))
  } finally { await reportErrors(slot) }
}

/**
 * [게임 시작]
 * - 요청한 방식과 다르면 알린다. --fast 를 썼는데 보통 방식으로 시작했거나, 보통 방식을 원하는데 이미 --fast 로 실행 중인 경우
 * - 열 장면을 정하지 못해 빈 장면으로 시작했으면 있는 장면을 알린다. 코드로 모든 것을 만드는 게임도 있어 실패로 보지 않는다
 */
async function start(slot: Slot, p: Parsed, timeoutMs: number): Promise<AgentState> {
  const from = Date.now(), fast = p.flag.has('fast')
  const s = await working(slot.name, 'play', p.opt.note ?? '게임 시작', () => play(slot, p.opt.scene, timeoutMs, fast, !p.opt.until))
  if (s.isPlaying) await armPlayHook(slot, s, info)
  if (!s.scene && !p.opt.scene && s.playedAt >= from) {
    const scenes = (await filesNamed(join(slot.project, 'Assets'), '.unity')).map(f => f.slice(slot.project.length + 1).replaceAll(sep, '/')).sort()
    if (scenes.length > 0) info(`[rt] Build Settings 에 장면이 없어 빈 장면으로 시작함. 장면을 정하려면 stop 한 뒤: unity-rt play --scene <경로>\n  있는 장면 ${scenes.length}개: ${scenes.slice(0, 5).join(', ')}`)
  }
  if (fast && !s.fast && s.playedAt >= from) info('[rt] --fast 를 쓰지 않고 시작함. 코드를 불러온 뒤 게임, eval, 테스트, 메뉴 중 하나를 실행했음 (또는 프로젝트가 스스로 코드를 다시 불러오지 않게 정해 둠)')
  if (!fast && s.fast && s.playedAt < from) info('[rt] --fast 로 시작한 게임이 이미 실행 중이라 다시 시작하지 않음. 보통 방식으로 확인하려면 stop 한 뒤 play')
  return s
}

const CONTROL: Record<string, { text: string, act: (slot: Slot, count: number) => Promise<AgentState> }> = {
  stop: { text: '게임 정지', act: s => stop(s) },
  pause: { text: '일시정지', act: s => pause(s, true) },
  resume: { text: '계속', act: s => pause(s, false) },
  step: { text: '다음 프레임', act: (s, count) => step(s, count) },
  mute: { text: '소리 끄기', act: s => mute(s, true) },
  unmute: { text: '소리 켜기', act: s => mute(s, false) },
}

/**
 * [프로젝트 프로필 보기]
 * - 프로필 글만 출력한다. 앱이 그대로 가져다 쓴다. 없으면 아무것도 출력하지 않고, 만들 곳을 알린다
 */
function profile(argv: string[]): void {
  const source = projectRoot(argv.find(a => !a.startsWith('--')) ?? process.cwd())
  if (!source) throw new Error('Unity 프로젝트 폴더가 아님. 사용법: unity-rt profile [프로젝트 폴더] [--path]')
  if (argv.includes('--path')) { out(profileFile(source) ?? profilePlaces(source)[0]); return }
  if (argv.includes('--hook')) { out(playHookFile(source) ?? playHookPlaces(source)[0]); return }
  const text = readProfile(source)
  if (text === undefined) info(`[rt] 프로필 없음. 만들 곳: ${profilePlaces(source).join(' 또는 ')}`)
  else out(text.trimEnd())
}

/**
 * [이 프로젝트를 열 준비가 됐는지]
 * - 앱의 시작 준비 화면이 읽는다. 프로젝트의 Unity 버전이 깔려 있는지를 공식 CLI 없이 본다
 * - revision: Unity Hub 에 그 버전의 설치 창을 띄울 때 쓴다 (unityhub://<버전>/<revision>)
 */
async function doctor(argv: string[]): Promise<void> {
  const source = projectRoot(argv.find(a => !a.startsWith('--')) ?? process.cwd())
  if (!source) throw new Error('Unity 프로젝트 폴더가 아님. 사용법: unity-rt doctor [프로젝트 폴더]')
  const text = readFileSync(join(source, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8')
  const unityVersion = text.match(/m_EditorVersion:\s*(\S+)/)?.[1] ?? '', revision = text.match(/m_EditorVersionWithRevision:.*\((\w+)\)/)?.[1] ?? ''
  const supported = Number(unityVersion.split('.')[0]) >= 6000
  const editor = supported ? hubEditor(unityVersion) ?? await editorAppPath(unityVersion).catch(() => null) : null
  out(JSON.stringify({ project: source, unityVersion, revision, supported, editor, cli: await hasCli() }))
}

async function main(): Promise<void> {
  const [cmd, ...argv] = process.argv.slice(2)
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { out(USAGE); return }
  if (cmd === 'unity') return passthrough(argv)
  if (cmd === 'profile') return profile(argv)
  if (cmd === 'doctor') return doctor(argv)
  if (!Object.hasOwn(OPTIONS, cmd)) {
    const near = Object.hasOwn(SIMILAR, cmd) ? SIMILAR[cmd] : undefined
    throw new Error(near ? `${cmd} 명령은 없음. 대신: unity-rt ${near}` : `없는 명령: ${cmd}\n${USAGE}`)
  }
  const p = parse(cmd, argv)
  // 슬롯을 고르지 않는 명령
  if (['open', 'list', 'clean', 'tidy'].includes(cmd) && p.args.length > OPTIONS[cmd].args[1])
    throw new Error(`필요 없는 인자: ${p.args.slice(OPTIONS[cmd].args[1]).join(' ')}\n${usageOf(cmd)}`)
  if (cmd === 'open') return open(p)
  if (cmd === 'list') return list()
  if (cmd === 'memo' && p.args.length === 0) return printMemos(allMemos())
  const removed = cmd === 'memo' && p.args.length <= 2 ? allMemos().find(m => m.name === p.args[0].normalize('NFC') && !slotExists(m.name)) : undefined
  if (removed) return oldMemo(removed.name, p.args[1])
  // 빈 이름이면 실패한다. 모두 지우는 것으로 넘어가면 안 된다
  if (cmd === 'clean' && p.args.length > 0) return remove(loadSlot(checkName(p.args[0])).name)
  if (cmd === 'clean' || cmd === 'tidy') return clean(cmd === 'clean')

  const name = await pickSlot(cmd, p)
  if (cmd === 'memo') return memo(name, p.args[0])
  if (cmd === 'view') return serveViewer(name, Number(p.opt.port ?? await freePort()))
  if (cmd === 'wake') { await ensureSlot(name, info, 'user'); return }
  if (cmd === 'status') return status(name, p.flag.has('json'))
  if (cmd === 'logs') return logs(name, p)
  if (cmd === 'close') return close(name)
  if (cmd === 'protect' || cmd === 'unprotect') {
    await setProtected(name, cmd === 'protect')
    begin(name, WHO, cmd, cmd === 'protect' ? '삭제 방지 켜기' : '삭제 방지 끄기')()
    out(cmd === 'protect' ? `[rt] 삭제 방지 켬: ${name}. 끄기: unity-rt unprotect ${name}` : `[rt] 삭제 방지 끔: ${name}`)
    return
  }
  if (cmd === 'restart') return restart(name)
  if (cmd === 'sync') {
    const keep = p.flag.has('keep')
    if ((p.flag.has('fast') || p.opt.scene) && !p.flag.has('play')) throw new Error('--fast 와 --scene 은 --play 와 같이 쓴다: unity-rt sync --play --fast --scene 경로')
    await sync(name, keep, p.flag.has('play'), p.opt.note)
    const { leftOut } = loadSlot(name)
    if (!keep && leftOut) {
      // 모두 원본으로 되돌리라고 한 것이라 빠진 파일이 없어도 된다. 어디에 있는지만 알린다
      out(`[rt] ${leftOutText(loadSlot(name), leftOut)}`)
      const unlock = await lockSlot(name, info)
      try { updateSlot(name, { leftOut: undefined }) } finally { unlock() }
    }
    if (p.flag.has('play')) {
      try { out(describe(await start(loadSlot(name), p, 300_000))) } finally { await reportErrors(loadSlot(name)) }
    }
    await offerViewer(loadSlot(name), info)
    return
  }

  const job = game(cmd, p)
  const slot = await ready(name)
  await offerViewer(slot, info)
  try { await job(slot) } finally { await reportErrors(slot) }
}

const reportMet = (r: Met, paused: boolean) =>
  out(r.playing ? `프레임 ${r.frame} 에서 참이 됨 (게임 시간 ${r.seconds}초 뒤)${paused ? '. 일시정지함' : ''}` : '참이 됨. 게임이 실행 중이 아닌 상태에서 검사함')

/**
 * [게임을 쓰는 명령]
 * - 잘못 쓴 옵션은 여기서 바로 실패한다. 꺼진 사본이면 켜는 데 수십 초가 걸린다
 * - 반환값: 준비된 슬롯에서 할 일
 */
function game(cmd: string, p: Parsed): (slot: Slot) => Promise<void> {
  const { note, until } = p.opt, pause = p.flag.has('pause')
  const speed = p.opt.speed === undefined ? undefined : speedOf(p.opt.speed)
  if (!until && cmd !== 'wait' && (pause || speed !== undefined))
    throw new Error(`--pause 와 --speed 는 --until 과 같이 쓴다${cmd === 'play' ? '. 계속 빠르게 하려면 시작한 뒤: unity-rt speed 8' : ''}`)
  if (CONTROL[cmd]) {
    const { text, act } = CONTROL[cmd], count = Number(p.args[0] ?? 1)
    if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error('횟수는 1 에서 1000 사이의 정수')
    return async slot => out(describe(await working(slot.name, cmd as Kind, note ?? text, () => act(slot, count))))
  }
  if (cmd === 'play') {
    const timeout = seconds(p.opt.timeout, 300)
    return async slot => {
      const from = Date.now()
      let s = await start(slot, p, timeout)
      if (until) {
        await working(slot.name, 'wait', note ?? '준비될 때까지 대기', () => waitCondition(slot, until, { pause, speed, timeoutMs: Math.max(1000, timeout - (Date.now() - from)) }))
        s = await waitCalm(slot)
      }
      out(`${describe(s)} (${((Date.now() - from) / 1000).toFixed(1)}초)`)
    }
  }
  if (cmd === 'eval') {
    const file = p.opt.file && resolve(p.opt.file), timeout = seconds(p.opt.timeout, 30)
    if (!file === !p.args[0]) throw new Error("코드나 --file 중 하나를 지정: unity-rt eval 'return Time.frameCount;'")
    if (file && !existsSync(file)) throw new Error(`파일 없음: ${file}`)
    return async slot => {
      await requireCli(slot)
      const r = await working(slot.name, 'other', note ?? '게임 코드 실행', () => evalCode(slot, file ? { file } : { code: p.args[0] }, timeout / 1000))
      out(typeof r === 'string' ? r : JSON.stringify(r, null, 2))
    }
  }
  if (cmd === 'cheats') return async slot => {
    await requireCli(slot)
    const r = await working(slot.name, 'other', note ?? '치트 목록 보기', () => listCheats(slot))
    if (p.flag.has('json')) return out(JSON.stringify(r))
    if (!r.source) return out('[rt] 이 게임에는 치트 목록(SRDebugger)이 없음')
    if (!r.playing) return out('[rt] 게임이 실행 중이 아니라 치트가 없음. 먼저: unity-rt play')
    let group = ''
    for (const c of r.items) {
      if (c.group !== group) out(`\n[${group = c.group}]`)
      out(`  ${c.name}${c.kind === 'action' ? '' : `  = ${JSON.stringify(c.value)}${c.kind === 'info' ? ' (보기만)' : ''}${c.choices ? `  (${c.choices.join(' | ')})` : ''}`}`)
    }
    out(`\n실행: unity-rt cheat '묶음/이름' [값]`)
  }
  if (cmd === 'cheat') return async slot => {
    await requireCli(slot)
    out(await working(slot.name, 'other', note ?? `치트: ${p.args[0]}`, () => runCheat(slot, p.args[0], p.args[1])))
  }
  if (cmd === 'wait') {
    const timeoutMs = seconds(p.opt.timeout, 60)
    return async slot => reportMet(await working(slot.name, 'wait', note ?? (pause ? '조건이 맞으면 멈추도록 대기' : '조건 대기'), () => waitCondition(slot, p.args[0], { pause, speed, timeoutMs })), pause)
  }
  if (cmd === 'speed') {
    const value = speedOf(p.args[0])
    return async slot => out(describe(await working(slot.name, 'other', note ?? '배속 바꾸기', () => setSpeed(slot, value))))
  }
  if (cmd === 'ui') return async slot => {
    const all = await working(slot.name, 'other', note ?? '누를 수 있는 것 찾기', () => listTargets(slot))
    const ready = all.filter(t => !t.blocked), rest = all.filter(t => t.blocked)
    const show = (t: Target) => out(`${t.at}  ${t.parent ? `${t.parent}/` : ''}${t.name}${t.text ? `  "${t.text}"` : ''}${t.blocked ? `  - ${t.blocked}` : ''}`)
    ready.forEach(show)
    if (p.flag.has('all')) rest.forEach(show)
    else if (rest.length > 0) out(`지금 누를 수 없는 것 ${rest.length}개 더 있음 (--all 로 보기)`)
    if (ready.length === 0) out('누를 수 있는 것을 찾지 못함. OnGUI 로 그린 것과 입력을 직접 읽는 게임은 찾을 수 없음. screenshot 으로 화면을 보고 좌표로 누르기: unity-rt tap 960,340')
  }
  if (cmd === 'tap' || cmd === 'drag' || cmd === 'move' || cmd === 'scroll' || cmd === 'key') {
    const hold = seconds(p.opt.hold, cmd === 'drag' ? 0.6 : cmd === 'move' ? 0.3 : 0), appear = seconds(p.opt.timeout, 5), timeoutMs = seconds(p.opt.timeout, 60)
    const button = cmd === 'move' ? 0 : p.flag.has('right') ? 2 : 1, notches = Number(p.args[1])
    if (cmd === 'scroll' && (!Number.isInteger(notches) || notches === 0 || Math.abs(notches) > 100)) throw new Error(`휠은 3 이나 -3 처럼 1 에서 100 칸까지: ${p.args[1]}`)
    const [verb, done] = { tap: ['누르기', '누름'], key: ['누르기', '누름'], drag: ['끌기', '옮김'], move: ['마우스 옮기기', '마우스 옮김'], scroll: ['휠 굴리기', '굴림'] }[cmd]
    const text = `${p.args.map(a => `'${a}'`).join(', ')} ${button === 2 ? '오른쪽 버튼으로 ' : ''}${verb}`
    return async slot => {
      const acts = (cmd === 'tap' || cmd === 'key' ? p.args.map(a => [a]) : [p.args]).map(([from, to]) => async (until?: string) => {
        const what = await (cmd === 'key' ? pressKeys(slot, from, hold, until) : cmd === 'scroll' ? scroll(slot, from, notches, appear, until) : press(slot, from, to, button, hold, appear, until))
        if (what !== undefined) out(`${done} ${what}`)
        return what !== undefined
      })
      if (until) reportMet(await working(slot.name, 'wait', note ?? `${text}, 결과 대기`, () => actUntil(slot, acts, until, { pause, speed, timeoutMs })), pause)
      else await working(slot.name, 'other', note ?? text, async () => { for (const act of acts) await act() })
    }
  }
  if (cmd === 'screenshot') {
    if (p.args[0] && extname(p.args[0]).toLowerCase() !== '.png') throw new Error(`저장할 파일은 .png 여야 함: ${p.args[0]}`)
    return async slot => out(saveShot(slot.name, p.args[0], await working(slot.name, 'other', note ?? '화면 저장', () => shot(slot))))
  }
  // size
  const m = p.args[0].match(/^(\d+)x(\d+)$/)
  if (!m && p.args[0] !== 'auto') throw new Error('크기는 1080x1920 처럼 쓰거나 auto')
  return async slot => out(describe(await working(slot.name, 'other', note ?? '게임 해상도 변경', () => resize(slot, Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)))))
}

main().catch(e => {
  if (e instanceof CompileError) reportSync(e.result)
  console.error(`[rt] 오류: ${(e as Error).message}`)
  process.exit(1)
})
