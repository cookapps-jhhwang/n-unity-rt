// 슬롯: 원본 프로젝트의 사본(macOS 는 APFS clone) + 그 사본을 연 batchmode 에디터
// 원본 프로젝트는 읽기만 한다. pipeline 패키지와 에이전트는 사본에만 설치한다
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { AGENT_ASSET, AGENT_CONFIG, AGENT_PACKAGE, agentPort, installAgent, movePort, tellAgent } from './agent.ts'
import { CLONE_TREE, isInUse, readIfExists, removePath, rename, RT_HOME, WINDOWS, writeAtomic } from './files.ts'
import { isolatedCommand, productSuffix } from './home.ts'
import { childrenOf, findProcesses, freePort, isAlive, listenSockets, processGroup, run, sleep, startDetached, terminate } from './sys.ts'
import { cliError, editorAppPath, editorBinary, projectEditorVersion, unity, hasCli } from './unity.ts'
import { canTalk, ready } from './pipeline.ts'
import { assertSpace, type Change, copyTree, copyWritable, mirror, search, tree } from './windows.ts'

const SLOTS = join(RT_HOME, 'slots')
// 사본에서 직접 고친 파일을 보관하는 곳. 사본을 지워도 남는다
export const EDITS = join(RT_HOME, 'edits')

// 사본에 가져갈 폴더. Temp, Logs, .git 은 가져가지 않는다
const CLONE_DIRS = ['Assets', 'Packages', 'ProjectSettings', 'Library', 'UserSettings']
// 원본 에디터의 실행 흔적. 남아 있으면 사본 에디터가 원본 에디터와 포트, 잠금을 다툰다
const STALE_FILES = ['Library/EditorInstance.json', 'Library/ilpp.pid', 'Library/Pipeline/.unity-pipeline-port', AGENT_CONFIG]

export type Slot = {
  name: string
  source: string
  project: string
  editorVersion: string
  // 사본이 있는지. 안 써서 지웠거나 만들다가 끊겼으면 false 이고, 다음에 켤 때 다시 만든다
  created: boolean
  // 사본을 만들고 처음 켜기까지 끝났는지. 끝났으면 다른 사본을 만들 때 Library 를 가져온다 (library.ts)
  imported?: boolean
  editorPid?: number
  // 에디터를 켠 rt 버전. 에이전트가 그 버전이다
  editorRt?: string
  // Burst 를 끄고 켰는지
  burstOff?: boolean
  // 켜는 중이면 있다. pid 는 켜고 있는 rt
  starting?: { at: number, pid: number, step: string }
  // 사본이 있을 때 켜는 데 걸린 시간. 화면에서 "보통 N초" 로 보여 준다. 사본을 새로 만들 때는 훨씬 오래 걸려 쓰지 않는다
  lastStartMs?: number
  stopped?: { at: number, why: string }
  failed?: { at: number, title: string, hint: string, detail: string }
  // 사본을 새로 만들 때 다시 넣지 못한 고친 파일
  // - AI 의 다음 명령이 실패하며 알리고(told), 그다음 명령에서 지운다. 있는 동안은 화면의 시작 버튼을 막는다
  leftOut?: { paths: string[], backups: string[], told?: boolean }
  viewerPid?: number
  viewerPort?: number
  // 원본의 회사와 제품 이름. PlayerPrefs 와 저장 폴더가 이것으로 나뉜다. 켠 적이 있으면 있다
  product?: string
}

// ---------------- 슬롯 파일 ----------------

// Windows 에서 폴더 이름으로 쓸 수 없는 글자, 끝의 점과 공백, 장치 이름
const NOT_FOLDER = /[<>:"|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

/**
 * [슬롯 이름 검사]
 * - 이름이 폴더 이름이 된다. '.', '..', '/' 를 받으면 다른 슬롯이나 상위 폴더를 지울 수 있다
 * - 반환값: NFC 로 통일한 이름. macOS 폴더 이름은 한글 자모가 분리된 형식(NFD)일 수 있어 입력한 이름과 문자열이 다르다
 */
export function checkName(name: string): string {
  if (!name || name.startsWith('.') || /[/\\\0]/.test(name) || (WINDOWS && NOT_FOLDER.test(name))) throw new Error(`슬롯 이름으로 쓸 수 없음: "${name}"`)
  return name.normalize('NFC')
}

// 이름을 정하지 않고 열 때 쓰는 슬롯 이름. 다른 세션이 쓰는 중이면 뒤에 -2, -3 을 붙인다
export function baseName(source: string): string {
  return checkName(basename(source).replace(/^\.+/, '') || 'project')
}

export function slotDir(name: string): string {
  return join(SLOTS, checkName(name))
}

export function slotExists(name: string): boolean {
  return existsSync(join(slotDir(name), 'slot.json'))
}

export function slotNames(): string[] {
  return existsSync(SLOTS) ? readdirSync(SLOTS).filter(n => !n.startsWith('.') && slotExists(n)).map(checkName).sort() : []
}

export function loadSlot(name: string): Slot {
  if (!slotExists(name)) {
    const names = slotNames()
    throw new Error(`슬롯 없음: ${name}. ${names.length ? `있는 슬롯: ${names.join(', ')}. ` : ''}열기: unity-rt open <프로젝트 폴더>${editsHint(name)}`)
  }
  const slot = JSON.parse(readFileSync(join(slotDir(name), 'slot.json'), 'utf8')) as Slot
  // 0.1.7 이하가 만든 슬롯에는 created 가 없다. 사용자가 사본 폴더를 직접 지웠을 수도 있다
  return { ...slot, created: (slot.created ?? true) && existsSync(join(slot.project, 'ProjectSettings')) }
}

/**
 * [슬롯 값 바꾸기]
 * - 잠금 안에서만 부른다. 파일을 다시 읽고 준 값만 바꿔서, 그사이 다른 rt 가 바꾼 값을 덮지 않는다
 */
export function updateSlot(name: string, patch: Partial<Slot>): Slot {
  const slot = { ...loadSlot(name), ...patch }
  writeAtomic(join(slotDir(name), 'slot.json'), JSON.stringify(slot, null, 2))
  return slot
}

/**
 * [잠금 시도]
 * - 잠금 파일에 pid 를 쓴다. 그 pid 가 살아 있는 rt 가 아니면 남은 잠금으로 보고 가져온다
 * - 내용까지 쓴 파일을 linkSync 로 한 번에 놓는다. 만든 뒤에 쓰면 그 사이 빈 파일을 본 다른 rt 가 남은 잠금으로 오해한다
 * - 반환값: 잠금 해제 함수. 다른 rt 가 잡고 있으면 undefined
 */
async function tryLock(file: string, missing: () => void): Promise<(() => void) | undefined> {
  const mine = `${file}.${process.pid}`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(mine, String(process.pid))
      try { linkSync(mine, file) } finally { removePath(mine) }
      // 슬롯을 지우고 나면 같은 이름의 새 슬롯이 이미 잠겨 있을 수 있다. 내 잠금만 푼다
      return () => { if (readIfExists(file) === String(process.pid)) removePath(file) }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') missing()
      // Windows 에서는 다른 rt 가 지우는 중인 잠금 파일이 이렇게 나온다
      if ((e as NodeJS.ErrnoException).syscall === 'link' && isInUse(e)) return undefined
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const holder = readIfExists(file)
      if (holder === undefined) continue
      if (await isAlive(Number(holder), 'rt.ts')) return undefined
      // 확인하는 사이 다른 rt 가 새로 잡았으면 지우지 않는다
      if (readIfExists(file) === holder) removePath(file)
    }
  }
  return undefined
}

async function waitLock(attempt: () => Promise<(() => void) | undefined>, what: string, log: (s: string) => void): Promise<() => void> {
  const start = Date.now(), deadline = start + 15 * 60_000
  let told = false
  while (Date.now() < deadline) {
    const unlock = await attempt()
    if (unlock) return unlock
    if (!told && Date.now() - start > 1500) { log(`[rt] ${what} 진행 중. 끝날 때까지 대기`); told = true }
    await sleep(300)
  }
  throw new Error(`${what}: 15분 동안 끝나지 않음`)
}

/**
 * [슬롯 잠금 시도]
 * - 같은 슬롯에 rt 명령과 뷰어의 자동 종료가 동시에 돌지 않게 한다 (여러 AI 세션이 같은 슬롯을 쓰는 경우)
 * - 기다리는 사이 슬롯이 지워졌으면 그렇게 알리며 실패한다
 */
export async function tryLockSlot(name: string): Promise<(() => void) | undefined> {
  return tryLock(join(slotDir(name), 'rt.lock'), () => loadSlot(name))
}

/**
 * [슬롯 잠금 대기]
 * - 다른 rt 가 잡고 있으면 풀릴 때까지 기다린다 (첫 에디터 실행은 수 분 걸릴 수 있다)
 * - 반환값: 잠금 해제 함수
 */
export async function lockSlot(name: string, log: (s: string) => void): Promise<() => void> {
  return waitLock(() => tryLockSlot(name), `${name} 에서 다른 작업이`, log)
}

/**
 * [슬롯 고르기 잠금]
 * - 고르고 쓰는 세션으로 기록하기까지를 한 번에 한 rt 만 한다. 겹치면 두 세션이 같은 슬롯을 비어 있다고 보고 같이 쓰게 된다
 * - 반환값: 잠금 해제 함수
 */
export async function lockChoice(log: (s: string) => void): Promise<() => void> {
  mkdirSync(RT_HOME, { recursive: true })
  return waitLock(() => tryLock(join(RT_HOME, 'open.lock'), () => {}), '다른 세션의 열기가', log)
}

export function markUsed(name: string): void {
  writeFileSync(join(slotDir(name), 'used'), '')
}

export function lastUsed(name: string): number {
  const file = join(slotDir(name), 'used')
  return existsSync(file) ? statSync(file).mtimeMs : 0
}

/**
 * [삭제 방지]
 * - 켠 사본은 자동 정리와 clean, close 가 지우지 않는다. 끄기 전까지 남는다
 * - slot.json 과 다른 파일에 둔다. 화면과 명령이 동시에 slot.json 을 고치면 한쪽의 변경이 사라질 수 있다
 * - macOS 에서는 폴더 권한으로도 막는다. 삭제 방지를 모르는 0.3.0 이 다른 앱에서 아직 돌고 있으면 2시간 뒤에 지운다
 */
const protectFile = (name: string) => join(slotDir(name), 'protected')

export function isProtected(name: string): boolean {
  return existsSync(protectFile(name))
}

export async function setProtected(name: string, on: boolean): Promise<void> {
  if (on) writeFileSync(protectFile(name), '')
  if (!WINDOWS) {
    const r = await run('chmod', on ? ['+a', 'everyone deny delete', slotDir(name)] : ['-N', slotDir(name)])
    if (!r.ok) throw new Error(`삭제 방지를 바꾸지 못함: ${r.stderr.trim()}`)
  }
  if (!on) removePath(protectFile(name))
}

/**
 * [원본을 아직 반영하지 않은 사본]
 * - 전에 쓰고 남겨 둔 사본을 open 이 쓰기로 하면 표시하고, 원본과 맞추면(markSynced) 지운다
 * - 그사이 open 이 끊기면 표시가 남는다. 다음 명령이 옛 코드와 이전 세션의 임시 코드로 실행하지 않게 한다
 */
const staleFile = (name: string) => join(slotDir(name), 'stale')

export function isStale(name: string): boolean {
  return existsSync(staleFile(name))
}

export function setStale(name: string, on: boolean): void {
  if (on) writeFileSync(staleFile(name), '')
  else removePath(staleFile(name))
}

// 이름 없이 열 때 붙는 이름인지 (기본 이름, 기본 이름-2 등)
const isAutoName = (name: string, base: string) => name === base || (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))

/**
 * [이름 없이 열 때 고르는 순서]
 * - 기본 이름이 먼저다. 계정과 저장 파일이 이름별로 따로라, 되도록 같은 이름을 써야 이어진다. 나머지는 최근에 쓴 순서다
 * - 이름을 지어 열고 삭제 방지를 켠 사본은 뺀다. 사용자가 따로 쓰는 것이다. 이름을 붙이면 열린다
 */
export function slotsToReuse(source: string): string[] {
  const base = baseName(source)
  return slotNames().filter(n => sameSource(loadSlot(n), source) && (isAutoName(n, base) || !isProtected(n)))
    .sort((a, b) => Number(b === base) - Number(a === base) || lastUsed(b) - lastUsed(a))
}

// ---------------- 사본 만들기 ----------------

/**
 * [프로젝트 폴더 확인]
 * - 하위 폴더를 주면 위로 올라가며 프로젝트 폴더를 찾는다
 * - 반환값: 실제 경로. 같은 프로젝트를 다른 표기로 열어도 같은 원본으로 본다
 */
export function projectRoot(path: string): string | undefined {
  let dir = resolve(path)
  if (!existsSync(dir)) return undefined
  dir = realpathSync.native(dir)
  while (!existsSync(join(dir, 'ProjectSettings', 'ProjectVersion.txt'))) {
    if (dirname(dir) === dir) return undefined
    dir = dirname(dir)
  }
  return dir
}

export function sameSource(slot: Slot, source: string): boolean {
  return existsSync(slot.source) && realpathSync.native(slot.source) === source
}

export function assertSource(name: string, source: string): void {
  const slot = loadSlot(name)
  if (!sameSource(slot, source)) throw new Error(`${name} 은 다른 프로젝트(${slot.source})의 슬롯. --name 으로 다른 이름을 지정`)
}

/**
 * [슬롯 등록]
 * - 복사하기 전에 확인할 것을 모두 확인하고 slot.json 부터 쓴다. 그래야 복사하는 동안에도 화면을 보여 줄 수 있다
 * - 반환값: 새로 만들었으면 true. 확인하는 사이 다른 세션이 같은 이름으로 먼저 만들었으면 false
 */
export async function registerSlot(source: string, name: string): Promise<boolean> {
  if (process.platform !== 'darwin' && !WINDOWS) throw new Error('unity-rt 는 macOS 와 Windows 에서만 동작함')
  const editorVersion = projectEditorVersion(source)
  await editorAppPath(editorVersion)
  const dir = slotDir(name)
  mkdirSync(dir, { recursive: true })
  // APFS clone 은 같은 디스크 안에서만 된다. Windows 에서는 복사하므로 상관없다
  if (!WINDOWS && statSync(source).dev !== statSync(dir).dev) {
    removePath(dir)
    throw new Error(`원본과 사본 폴더(${RT_HOME})가 다른 디스크에 있음. UNITY_RT_HOME 을 원본과 같은 디스크의 폴더로 지정`)
  }
  // 원본에 제품 이름이 없으면 Unity 가 폴더 이름으로 정한다. 다른 사본과 PlayerPrefs 를 같이 쓰지 않게 폴더 이름을 나눈다 (isolateProduct)
  const folder = existsSync(join(source, PROJECT_SETTINGS)) ? 'project' : `project${productSuffix(name)}`
  const slot: Slot = { name, source, project: join(dir, folder), editorVersion, created: false }
  const unlock = await lockSlot(name, () => {})
  try {
    if (slotExists(name)) { assertSource(name, source); return false }
    // 슬롯이 지워진 뒤 AI 가 기억하던 사본 경로에 파일을 썼으면 폴더가 생겨 있다. 사본을 만들면서 지워지지 않게 옮긴다
    if (existsSync(slot.project)) {
      mkdirSync(join(EDITS, name), { recursive: true })
      rename(slot.project, newBackupDir(name))
    }
    markUsed(name) // 등록하자마자 다른 세션의 정리가 안 쓰는 슬롯으로 보지 않게 한다
    writeAtomic(join(dir, 'slot.json'), JSON.stringify(slot, null, 2))
    return true
  } finally { unlock() }
}

/**
 * [사본 만들기]
 * - 잠금 안에서 부른다. 이전에 중간에 끊긴 사본이 있으면 지우고 처음부터 만든다
 * - 다 만들었다는 표시(created)는 부르는 쪽이 한다. 보관한 파일까지 넣어야 끝난 것이다
 * - library: Library 를 가져올 곳 (library.ts). 다른 사본이면 패키지 설정도 가져온다. 이미 pipeline 이 들어 있어 다시 설치하지 않는다
 * - 반환값: 알려 줄 주의할 점
 */
export async function createCopy(slot: Slot, library?: { project: string, copy: boolean }): Promise<string[]> {
  // 앞선 rt 만 끊기고 복사는 계속 돌고 있을 수 있다. Windows 에서는 rt 가 직접 복사하므로 같이 끝난다
  if (!WINDOWS) for (const pid of await findProcesses(`${CLONE_TREE} `, slot.project)) terminate(pid)
  removePath(slot.project)
  mkdirSync(slot.project, { recursive: true })
  const folders = CLONE_DIRS.flatMap(d => {
    const from = d === 'Library' ? library?.project : slot.source
    return from && existsSync(join(from, d)) ? [{ from: join(from, d), to: join(slot.project, d) }] : []
  })
  const warnings = WINDOWS ? await copyFolders(folders, slot) : await cloneFolders(folders, slot)
  for (const f of STALE_FILES) removePath(join(slot.project, f))
  // 사본에서 내용을 바꾸는 파일은 새로 쓴다. 심볼릭 링크면 원본이 바뀌고, 읽기 전용이면(Perforce 등) 바꿀 수 없다
  for (const f of [MANIFEST, LOCK, PROJECT_SETTINGS]) {
    const from = join(library?.copy && f !== PROJECT_SETTINGS ? library.project : slot.source, f)
    removePath(join(slot.project, f))
    if (existsSync(from)) writeFileSync(join(slot.project, f), readFileSync(from))
  }
  if (library?.copy) overrideLock(slot)
  const manifest = readFileSync(join(slot.project, MANIFEST), 'utf8')
  if (!manifest.includes(`"${PIPELINE}"`)) {
    if (await hasCli()) {
      const r = await unity(['pipeline', 'install', '--project-path', slot.project], 120_000)
      if (!r.ok) throw new Error(`pipeline 패키지 설치 실패: ${cliError(r)}`)
    } else {
      // 공식 CLI 가 없으면 사본 manifest 에 직접 적는다. 켜질 때 패키지 관리자가 받는다
      const json = JSON.parse(manifest)
      json.dependencies[PIPELINE] = PIPELINE_MIN
      writeFileSync(join(slot.project, MANIFEST), JSON.stringify(json, null, 2) + '\n')
    }
  }
  await overrideManifest(slot)
  isolateProduct(slot)
  await markSynced(slot, slot.project)
  setKept(slot.name, [])
  return warnings
}

type Folder = { from: string, to: string }

async function cloneFolders(folders: Folder[], slot: Slot): Promise<string[]> {
  for (const { from, to } of folders) {
    const r = await run(CLONE_TREE, [from, to])
    if (!r.ok) throw new Error(`프로젝트 복사 실패 (${basename(from)}): ${(r.stderr || r.error || '').trim().split('\n').slice(0, 5).join('\n')}`)
  }
  const found = await run('find', [join(slot.project, 'Assets'), join(slot.project, 'Packages'), '-type', 'l'])
  const links = found.stdout.split('\n').filter(Boolean).map(l => l.slice(slot.project.length + 1))
  return links.length > 0 ? [`심볼릭 링크라 원본과 같은 파일이므로 사본에서도 고치면 안 됨: ${links.slice(0, 10).join(', ')}`] : []
}

/**
 * [Windows 에서 폴더 복사]
 * - 링크가 가리키는 내용까지 복사하므로 사본에 링크가 남지 않는다
 */
async function copyFolders(folders: Folder[], slot: Slot): Promise<string[]> {
  await assertSpace(folders.map(f => f.from), slotDir(slot.name))
  const locked: string[] = [], long: string[] = []
  for (const { from, to } of folders) {
    const library = basename(from) === 'Library'
    const r = await copyTree(from, to, library).catch(e => { throw new Error(`프로젝트 복사 실패 (${basename(from)}): ${(e as Error).message}`) })
    locked.push(...r.locked)
    long.push(...r.long)
  }
  return [
    ...locked.length > 0 ? [`원본 Unity 가 잡고 있어 Library 의 파일 ${locked.length}개를 가져오지 못함. Unity 가 다시 만듦: ${locked.slice(0, 10).join(', ')}`] : [],
    ...long.length > 0 ? [`경로가 260자를 넘어 Unity 가 읽지 못할 수 있는 파일 ${long.length}개. 환경 변수 UNITY_RT_HOME 을 짧은 폴더(C:/rt 등)로 지정하면 짧아짐: ${long[0]}`] : [],
  ]
}

// ---------------- 에디터 켜기, 끄기 ----------------

const PIPELINE = 'com.unity.pipeline'
const PIPELINE_CONFIG = 'UserSettings/Packages/com.unity.pipeline/EditorPipelineConfig.json'
const PIPELINE_CONFIG_OLD = 'ProjectSettings/Packages/com.unity.pipeline/EditorPipelineConfig.json'
const PIPELINE_PORT_FILE = 'Library/Pipeline/.unity-pipeline-port'

/**
 * [사본 Pipeline 서버 포트 고정]
 * - 자동 배정(7800-7849)을 쓰면 사용자 에디터의 포트를 가릴 수 있다
 *   (예: 사용자 에디터가 *:7800, 사본이 127.0.0.1:7800 을 열면 127.0.0.1:7800 접속이 사본으로 간다. 2026-12-18 실제 발생)
 * - 그래서 OS 가 준 임시 포트를 m_Port 로 지정한다. 다른 설정 값은 유지한다
 */
async function pinPipelinePort(project: string): Promise<void> {
  const port = await freePort()
  // 0.8 은 ProjectSettings 아래에서 읽는다 (실측). 옛 Unity CLI 가 사본에 0.8 을 깔았을 때를 위해 두 자리에 쓴다
  for (const file of [join(project, PIPELINE_CONFIG), join(project, PIPELINE_CONFIG_OLD)]) {
    const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
    config.m_Port = port
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(config, null, 4))
  }
}

/**
 * [프로젝트 코드가 있는 폴더]
 * - Assets, Packages, manifest 가 file: 로 연결한 폴더. 받아 온 패키지(URP 등)는 뺀다
 */
export function codeDirs(project: string): string[] {
  const packages = join(project, 'Packages')
  const { dependencies } = JSON.parse(readFileSync(join(packages, 'manifest.json'), 'utf8')) as { dependencies: Record<string, string> }
  const linked = Object.values(dependencies).filter(v => v.startsWith('file:')).map(v => resolve(packages, v.slice(5)))
  return [join(project, 'Assets'), packages, ...linked]
}

/**
 * [Burst 를 쓰는 코드가 있는지]
 * - paths: 찾아볼 폴더나 파일. [BurstCompile] 이 있는 코드나, 그것을 쓴 dll 을 찾는다
 */
export async function usesBurst(paths: string[]): Promise<boolean> {
  if (WINDOWS) {
    const code = (text: string) => /^\s*\[[^\]\n]*BurstCompile/m.test(text), dll = (text: string) => text.includes('BurstCompileAttribute')
    return (await search(paths, name => name.endsWith('.cs') ? code : name.endsWith('.dll') ? dll : undefined)).length > 0
  }
  const r = await run('find', ['-L', ...paths,
    '(', '-name', '*.cs', '-exec', 'grep', '-lE', '^[[:space:]]*\\[[^]]*BurstCompile', '{}', '+', ')',
    '-o', '(', '-name', '*.dll', '-exec', 'grep', '-lF', 'BurstCompileAttribute', '{}', '+', ')'])
  return r.stdout !== ''
}

/**
 * [에디터 프로세스 시작]
 * - 창 없는 batchmode, -quit 없이 상주. -nographics 는 쓰지 않는다 (카메라 렌더에서 에디터가 죽음, 실측)
 * - -ignoreCompilerErrors: 컴파일 오류가 있어도 켠다. 없으면 바로 꺼져서 오류를 고친 뒤 반영할 곳이 없다
 * - 프로젝트 코드가 Burst 를 쓰지 않으면 끈다. Unity 패키지만 쓰면 하는 일은 같고 계산만 느려진다. 켜 두면 쓰지 않아도 에디터 메모리의 절반 이상을 차지하고 늦게 켜진다
 *   (실측: 큰 모바일 프로젝트에서 3.7GB -> 1.6GB, 27초 -> 15초)
 * - 준비를 기다리지 않는다
 */
export async function launchEditor(slot: Slot, version: string): Promise<Slot> {
  // 원본의 Unity 버전을 올리면 반영할 때 ProjectVersion.txt 도 따라온다
  slot = updateSlot(slot.name, { editorVersion: projectEditorVersion(slot.project) })
  await overrideManifest(slot)
  await upgradePipeline(slot)
  isolateProduct(slot)
  await installAgent(slot)
  await pinPipelinePort(slot.project)
  removePath(join(slot.project, PIPELINE_PORT_FILE))
  const [app, burst] = await Promise.all([editorAppPath(slot.editorVersion), usesBurst(codeDirs(slot.project))])
  const bin = editorBinary(app), burstOff = !burst
  const log = join(slotDir(slot.name), 'editor.log')
  removePath(log)
  const { cmd, args, env } = await isolatedCommand(slot.name, slotDir(slot.name), slot.source, bin, ['-batchmode', '-ignoreCompilerErrors', '-projectPath', slot.project, '-logFile', log,
    '-disable-assembly-updater', AGENT_ASSET, ...burstOff ? ['--burst-disable-compilation'] : []])
  const editorPid = await startDetached(cmd, args, { env })
  clearImportPending(slot.name) // 켜질 때 바뀐 파일을 모두 읽는다
  return updateSlot(slot.name, { editorPid, editorRt: version, burstOff, stopped: undefined, failed: undefined })
}

/**
 * [이번에 켠 에디터가 pipeline 서버를 연 적이 있는지]
 * - 포트 파일이 없는 채로 공식 CLI 를 부르면 실패하지 않고 떠 있는 다른 에디터로 연결된다 (실측). 사용자 에디터일 수 있다
 */
export function pipelineStarted(slot: Slot): boolean {
  const file = join(slot.project, PIPELINE_PORT_FILE)
  return existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid === slot.editorPid
}

/**
 * [Pipeline 서버가 준비됐는지]
 * - 포트 파일의 pid 가 이번에 켠 에디터여야 한다
 */
export async function pipelineReady(slot: Slot): Promise<boolean> {
  if (!pipelineStarted(slot)) return false
  if (canTalk(slot.project, slot.editorPid)) return ready(slot.project)
  const r = await unity(['status', '--project-path', slot.project, '--format', 'json'], 15_000)
  return r.ok && r.stdout.includes('"state": "ready"')
}

/**
 * [다 쓴 보조 프로세스 끄기]
 * - 패키지 관리 서버와 컴파일 후처리(ILPP) 서버. 켤 때와 컴파일할 때만 쓰는데 합쳐서 0.3GB 에서 1GB 를 계속 잡고 있다
 * - 다시 필요하면 Unity 가 스스로 켠다. 그때 늦어지는 시간은 0.1초다 (실측)
 * - 임포트 워커는 많은 파일을 임포트한 뒤 2, 3개가 남고 하나가 0.5GB 넘게 쓴다. 하나로 줄인다.
 *   직접 끄면 게임 로그에 오류가 남고, 0 개로 지정하면 6000.6 이 거부한다 (실측). 줄이지 못해도 동작은 같으므로 결과를 보지 않는다
 * - Windows 에서는 서버를 끄지 않는다. 꺼도 Unity 가 다시 켜는지 확인하지 못했다
 */
export async function stopHelpers(slot: Slot): Promise<void> {
  if (!WINDOWS) for (const pid of await childrenOf(slot.editorPid!, /\/(UnityPackageManager|Unity\.ILPP\.Runner) /)) terminate(pid)
  if ((await childrenOf(slot.editorPid!, / -name AssetImportWorker/)).length > 1) await tellAgent(slot, 'one-worker')
}

/**
 * [에디터가 스스로 꺼진 이유]
 * - editor.log 는 켤 때마다 지우므로 이번 실행의 내용만 있다
 */
export function editorExitReason(slot: Slot): { title: string, hint: string, detail: string } {
  const file = join(slotDir(slot.name), 'editor.log')
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
  const from = (re: RegExp, count: number) => { const i = lines.findIndex(l => re.test(l)); return i < 0 ? '' : lines.slice(i, i + count).join('\n').trim() }
  // "Access token is unavailable" 같은 줄은 정상으로 켜질 때도 나온다 (실측). 끝나는 이유로 쓰는 문구만 본다
  // 198 은 라이선스가 없을 때의 종료 코드다. 6000.6 은 문구 없이 이것만 남기기도 한다 (Windows 에서 실측)
  const license = from(/No valid Unity Editor license|Unity has not been activated/i, 3) || from(/with return code 198/, 1)
  if (license) return { title: 'Unity 라이선스를 확인하지 못함', hint: 'Unity Hub 에서 로그인과 라이선스를 확인해 주세요', detail: license }
  const packages = from(/An error occurred while resolving packages/i, 12)
  if (packages) return { title: '패키지를 불러오지 못함', hint: '원본 프로젝트의 패키지 설정을 확인해 주세요', detail: packages }
  const locked = from(/another Unity instance is running with this project open/i, 2)
  if (locked) return { title: '이미 열려 있음', hint: '같은 사본을 연 Unity 를 닫아 주세요', detail: locked }
  const crash = from(/Native Crash Reporting|Received signal SIG|Aborting batchmode due to|^Crash!!!/i, 5)
  return { title: 'Unity 가 꺼짐', hint: '채팅에 아래 내용을 알려 주세요', detail: crash || lines.filter(l => l.trim()).slice(-8).join('\n') || `로그 없음: ${file}` }
}

/**
 * [사본 포트가 다른 프로그램의 포트를 가리지 않는지 확인]
 * - 사본이 127.0.0.1 로 연 포트를 다른 프로그램도 열고 있으면 충돌. 그 프로그램이 *:포트 로 열었으면 127.0.0.1 접속이 모두 사본으로 온다 (실측)
 * - 사본이 *:포트 로 연 것은 제외한다. 다른 프로그램이 127.0.0.1 로 연 포트의 접속을 가져오지 않는다 (실측). Unity 가 켤 때 스스로 여는 포트(34999 등)가 이렇다
 * - 에이전트 포트면 다른 포트로 옮긴다. 그 밖의 포트면 사본 에디터를 끄고 이유를 남긴다
 */
export async function verifySlotPorts(slot: Slot): Promise<void> {
  const [tree, all] = await Promise.all([processGroup(slot.editorPid, slot.project), listenSockets()])
  const clashes: Array<{ port: number, text: string }> = []
  for (const mine of all.filter(s => tree.includes(s.pid) && s.addr !== '*')) {
    for (const other of all) {
      if (tree.includes(other.pid) || other.port !== mine.port) continue
      clashes.push({ port: mine.port, text: `포트 ${mine.port}: 사본 pid ${mine.pid} (${mine.addr}), 다른 pid ${other.pid} (${other.addr})` })
    }
  }
  if (clashes.length === 0) return
  const own = agentPort(slot)
  if (clashes.every(c => c.port === own)) return movePort(slot)
  const detail = [...new Set(clashes.map(c => c.text))].join('\n')
  await stopEditor(slot.name, '다른 프로그램과 포트가 겹쳐 껐어요.')
  throw new Error(`다른 프로그램의 포트와 겹쳐 사본 에디터를 종료함 (다른 프로그램의 연결을 막지 않으려고)\n${detail}`)
}

/**
 * [에디터 종료]
 * - 잠금 안에서 부른다. 사본 에디터와 사본에서 실행된 자식 프로세스만 끈다
 *   (에디터만 끄면 패키지가 띄운 자식이 남아 포트를 계속 잡는다. 실측: 180초)
 * - 10초 안에 끝나지 않으면 강제 종료한다. 사본이라 저장할 것이 없다
 */
export async function stopEditor(name: string, why: string): Promise<void> {
  const slot = loadSlot(name)
  for (const pid of await processGroup(slot.editorPid, slot.project)) terminate(pid)
  for (let i = 0; i < 40; i++) {
    const left = await processGroup(slot.editorPid, slot.project)
    if (left.length === 0) break
    if (i === 39) for (const pid of left) terminate(pid, 'SIGKILL')
    await sleep(250)
  }
  updateSlot(name, { editorPid: undefined, editorRt: undefined, starting: undefined, stopped: { at: Date.now(), why } })
}

// ---------------- 사본에서 바꾸는 것 ----------------

const PROJECT_SETTINGS = 'ProjectSettings/ProjectSettings.asset'
const MANIFEST = 'Packages/manifest.json'
const LOCK = 'Packages/packages-lock.json'

/**
 * [사본의 PlayerPrefs 를 원본과 분리]
 * - PlayerPrefs 파일(~/Library/Preferences/unity.<회사>.<제품>.plist)은 전용 홈을 줘도 실제 홈에 저장된다 (실측). Windows 에서는 레지스트리다.
 *   이름이 회사, 제품으로 정해지므로 제품 이름을 바꿔야 원본 에디터와 로그인 정보가 섞이지 않는다
 * - 원본 ProjectSettings.asset 의 productName 에 슬롯 이름을 붙여 사본에 쓴다. 다른 줄은 원본 그대로
 * - 0.3.0 은 ' (rt 이름)' 을 붙였다. 그때는 기기 ID 가 사용자 에디터와 같았으므로 저장된 로그인 정보를 이어받지 않게 다른 이름을 쓴다
 * - 한 번도 Unity 로 열지 않은 프로젝트에는 이 파일이 없다. Unity 가 사본 폴더 이름을 제품 이름으로 새로 만든다 (registerSlot 이 폴더 이름을 정한다).
 *   필요한 줄만 있는 파일을 만들어 넣으면 다른 설정의 기본값이 달라진다 (실측)
 * - 반환값: 사본 파일을 바꿨으면 true
 */
function isolateProduct(slot: Slot): boolean {
  if (!existsSync(join(slot.source, PROJECT_SETTINGS))) { updateSlot(slot.name, { product: 'DefaultCompany/project' }); return false }
  const src = readFileSync(join(slot.source, PROJECT_SETTINGS), 'utf8')
  const m = src.match(/^(\s*productName: )(.*)$/m)
  if (!m) throw new Error(`${PROJECT_SETTINGS} 에 productName 없음. 에디터의 Asset Serialization 이 Force Text 인지 확인`)
  const value = m[2].trimEnd()
  const quoted = /^(['"]).*\1$/.test(value), suffix = productSuffix(slot.name)
  const isolated = quoted ? value.slice(0, -1) + suffix + value.slice(-1) : value + suffix
  const text = src.replace(m[0], () => m[1] + isolated)
  updateSlot(slot.name, { product: `${src.match(/^\s*companyName: (.*)$/m)?.[1].trimEnd()}/${value}` })
  const dst = join(slot.project, PROJECT_SETTINGS)
  if (existsSync(dst) && readFileSync(dst, 'utf8') === text) return false
  writeFileSync(dst, text)
  return true
}

// 사본에서 빼는 패키지. batchmode 사본에 필요 없고, 다른 에디터의 포트를 가리는 프로세스를 띄운다
// - com.unity.ai.assistant: relay 가 9001 부터 127.0.0.1 로만 빈 포트를 검사해, 다른 에디터가 *:포트 로 연 MCP 포트를 가린다 (2026-12-18 실측)
const SLOT_EXCLUDED_PACKAGES = ['com.unity.ai.assistant']

/**
 * [사본에서 빼거나 바꿀 패키지를 프로젝트가 쓰는지 검사]
 * - 패키지의 asmdef 이름, rootNamespace, GUID 를 모아 원본 Assets 와 임베디드 패키지의 .cs, .asmdef, .asmref 에서 찾는다
 * - 쓰고 있으면 빼거나 바꿨을 때 사본 컴파일이 깨지므로 실패
 */
async function assertNotReferenced(slot: Slot, pkg: string): Promise<void> {
  const cache = join(slot.project, 'Library', 'PackageCache')
  const dir = existsSync(cache) ? readdirSync(cache).find(d => d.startsWith(`${pkg}@`)) : undefined
  if (!dir) return // 아직 받은 적 없는 패키지면 프로젝트가 컴파일에 쓰고 있을 수 없다
  const asmdefs = await filesNamed(join(cache, dir), '.asmdef')
  const needles = new Set<string>()
  for (const f of asmdefs) {
    const d = JSON.parse(readFileSync(f, 'utf8')) as { name: string, rootNamespace?: string }
    needles.add(d.name)
    if (d.rootNamespace) needles.add(d.rootNamespace)
    const meta = existsSync(`${f}.meta`) ? readFileSync(`${f}.meta`, 'utf8').match(/^guid: (\w+)/m) : null
    if (meta) needles.add(`GUID:${meta[1]}`)
  }
  if (needles.size === 0) return
  const roots = [join(slot.source, 'Assets'), ...readdirSync(join(slot.source, 'Packages'), { withFileTypes: true })
    .filter(e => e.isDirectory()).map(e => join(slot.source, 'Packages', e.name))]
  const code = ['.cs', '.asmdef', '.asmref']
  const hits = WINDOWS ? await search(roots, name => code.some(c => name.endsWith(c)) ? text => [...needles].some(n => text.includes(n)) : undefined)
    : (await run('grep', ['-rlF', ...code.map(c => `--include=*${c}`), ...[...needles].flatMap(n => ['-e', n]), ...roots])).stdout.split('\n').filter(Boolean)
  if (hits.length > 0) throw new Error(`사본에서 ${pkg} 를 빼거나 바꿀 수 없음. 프로젝트가 사용 중: ${hits.slice(0, 5).join(', ')}`)
}

// rt 가 쓰는 Unity CLI 명령 형식(script eval --timeout 초 단위, 포트 설정 파일)을 갖춘 최소 pipeline 버전
const PIPELINE_MIN = '1.1.0'

function olderThan(version: string, other: string): boolean {
  const [a, b] = [version, other].map(v => v.match(/^(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number))
  if (!a || !b) return false // git URL, 로컬 경로 등은 비교하지 않는다
  const i = a.findIndex((n, k) => n !== b[k])
  return i >= 0 && a[i] < b[i]
}

/**
 * [원본의 pipeline 을 쓸지]
 * - 사본에 넣은 것보다 옛 버전이면 사본의 것을 둔다. 아니면 프로젝트 코드가 원본의 버전에 맞춰져 있을 수 있어 원본을 따른다
 */
function followsSourcePipeline(slot: Slot): boolean {
  const [theirs, mine] = [slot.source, slot.project].map(p => (JSON.parse(readFileSync(join(p, MANIFEST), 'utf8')) as { dependencies: Record<string, string | undefined> }).dependencies[PIPELINE])
  return !!theirs && !(mine && olderThan(theirs, mine))
}

/**
 * [사본 pipeline 패키지 올리기]
 * - 원본에 옛 pipeline 이 있으면 사본도 그 버전을 쓴다. 0.7.0 은 script eval --timeout 을 ms 로 읽고 포트 설정 파일도 읽지 않는다 (실측)
 * - 사본에서만 최신으로 올린다. 프로젝트 코드가 pipeline 을 참조하면 올리면 깨질 수 있으므로 실패
 */
async function upgradePipeline(slot: Slot): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(slot.project, 'Packages', 'manifest.json'), 'utf8'))
  const version: string | undefined = manifest.dependencies[PIPELINE]
  if (!version || !olderThan(version, PIPELINE_MIN)) return
  await assertNotReferenced(slot, PIPELINE)
  if (await hasCli()) {
    const r = await unity(['pipeline', 'upgrade', '--project-path', slot.project], 120_000)
    if (!r.ok) throw new Error(`사본의 pipeline 패키지 업그레이드 실패 (${version}): ${cliError(r)}`)
  }
  // 공식 CLI 가 없거나, 옛 CLI 라 최소 버전까지 올리지 못했으면(1.0.0-beta.9 는 0.8 까지, 실측) 사본 manifest 에 직접 적는다. 패키지 관리자가 켜질 때 받는다
  const file = join(slot.project, 'Packages', 'manifest.json'), after = JSON.parse(readFileSync(file, 'utf8'))
  if (olderThan(after.dependencies[PIPELINE] ?? '0.0.0', PIPELINE_MIN)) {
    after.dependencies[PIPELINE] = PIPELINE_MIN
    writeFileSync(file, JSON.stringify(after, null, 2) + '\n')
  }
}

/**
 * [사본 manifest 만들기]
 * - 원본 manifest 에 사본의 pipeline 항목을 더하고(원본에 더 새 것이 있으면 원본의 것) SLOT_EXCLUDED_PACKAGES 를 뺀다
 * - 프로젝트 밖을 가리키는 상대 경로 패키지(file:../...)는 원본 기준 절대 경로로 바꾼다. 사본에서는 없는 폴더가 된다
 * - 반환값: 사본 파일을 바꿨으면 true
 */
async function overrideManifest(slot: Slot): Promise<boolean> {
  const slotPath = join(slot.project, 'Packages', 'manifest.json')
  const current = JSON.parse(readFileSync(slotPath, 'utf8'))
  const merged = JSON.parse(readFileSync(join(slot.source, 'Packages', 'manifest.json'), 'utf8'))
  if (!followsSourcePipeline(slot)) merged.dependencies[PIPELINE] = current.dependencies[PIPELINE]
  const packages = join(slot.source, 'Packages')
  for (const [pkg, value] of Object.entries(merged.dependencies as Record<string, string>)) {
    if (!value.startsWith('file:')) continue
    const target = resolve(packages, value.slice(5))
    if (!target.startsWith(packages + sep)) merged.dependencies[pkg] = `file:${target.replaceAll(sep, '/')}`
  }
  for (const pkg of SLOT_EXCLUDED_PACKAGES) {
    if (!(pkg in merged.dependencies)) continue
    await assertNotReferenced(slot, pkg)
    delete merged.dependencies[pkg]
  }
  const text = JSON.stringify(merged, null, 2) + '\n'
  if (text === readFileSync(slotPath, 'utf8')) return false
  writeFileSync(slotPath, text)
  return true
}

/**
 * [사본 packages-lock.json 만들기]
 * - 원본이 고정한 버전(Git 주소 패키지의 커밋 등)을 그대로 쓰고, 사본에만 있는 것(pipeline 과 그것이 쓰는 패키지)을 더한다
 * - 반환값: 사본 파일을 바꿨으면 true
 */
function overrideLock(slot: Slot): boolean {
  const from = join(slot.source, LOCK), to = join(slot.project, LOCK)
  if (!existsSync(from) || !existsSync(to)) return false
  type Lock = { dependencies: Record<string, object> }
  const original = JSON.parse(readFileSync(from, 'utf8')) as Lock, current = JSON.parse(readFileSync(to, 'utf8')) as Lock
  const text = JSON.stringify({ ...original, dependencies: { ...current.dependencies, ...original.dependencies, ...followsSourcePipeline(slot) ? {} : { [PIPELINE]: current.dependencies[PIPELINE] } } }, null, 2)
  if (text === readFileSync(to, 'utf8')) return false
  writeFileSync(to, text)
  return true
}

// ---------------- 원본 변경 반영 ----------------

// 원본 변경을 사본에 반영할 폴더. Library 는 사본 에디터 것이므로 가져오지 않는다
const SYNC_DIRS = ['Assets', 'Packages', 'ProjectSettings']
// 마지막으로 원본과 맞춘 때의 기록. 수정 시각이 맞춘 시각이고, 내용은 그때 원본에 있던 파일 목록이다
const SYNCED_FILE = 'synced'
// sync --keep 으로 남긴 사본 수정 파일 목록
const KEPT_FILE = 'kept.json'

// 사본에 복사했지만 에디터가 아직 읽지 않은 파일이 있을 수 있음. 반영이 중간에 끊겨도 다음 sync 가 이어서 처리한다
const IMPORT_FILE = 'import-pending'

export function importPending(name: string): boolean {
  return existsSync(join(slotDir(name), IMPORT_FILE))
}

export function clearImportPending(name: string): void {
  removePath(join(slotDir(name), IMPORT_FILE))
}

type Synced = { at: number, files?: Set<string>, time: 'ctimeMs' | 'mtimeMs' }

/**
 * [마지막으로 원본과 맞춘 때의 기록 읽기]
 * - files: 그때 원본에 있던 파일. 0.2.0 의 기록에는 없다
 * - time: 사본 파일이 바뀐 때를 보는 값. mv, cp -p, 압축 해제로 넣은 파일은 mtime 이 옛날 그대로라 ctime 을 본다
 * - 0.1.7 이하로 만든 사본은 기록이 없어 사본을 만든 시각과 비교한다. 복사한 파일의 ctime 은 모두 그보다 나중이라 mtime 을 본다
 */
function readSynced(slot: Slot): Synced {
  const stamp = join(slotDir(slot.name), SYNCED_FILE)
  if (!existsSync(stamp)) return { at: statSync(slot.project).birthtimeMs, time: 'mtimeMs' }
  const text = readFileSync(stamp, 'utf8')
  return { at: statSync(stamp).mtimeMs, files: text ? new Set(JSON.parse(text) as string[]) : undefined, time: 'ctimeMs' }
}

/** 마지막으로 원본과 맞춘 시각 */
export function syncedAt(slot: Slot): number {
  return readSynced(slot).at
}

/**
 * [폴더 안의 모든 파일]
 * - links: 링크 폴더 안도 볼지. readdirSync 의 recursive 는 상위 폴더를 가리키는 링크가 둘이면 끝나지 않는다. find 는 순환을 건너뛴다
 * - 반환값: root 기준 경로('/' 로 나눔). .meta 는 뺀다
 */
async function filesIn(root: string, dirs: string[], links: boolean): Promise<string[]> {
  if (WINDOWS) return (await tree(root, dirs.filter(d => existsSync(join(root, d))), links)).filter(e => e.kind === 'file' && !e.path.endsWith('.meta')).map(e => e.path)
  const r = await run('find', [links ? '-L' : '-P', ...dirs.map(d => join(root, d)), '-type', 'f', '-print0'])
  if (!r.ok && !r.stdout) throw new Error(`파일 목록을 읽지 못함: ${r.stderr.trim().split('\n')[0]}`)
  return r.stdout.split('\0').filter(f => f && !f.endsWith('.meta')).map(f => f.slice(root.length + 1))
}

/**
 * [이름이 end 로 끝나는 파일]
 * - 반환값: 전체 경로
 */
export async function filesNamed(dir: string, end: string): Promise<string[]> {
  if (WINDOWS) return (await tree(dir, [''], false)).filter(e => e.kind === 'file' && e.path.endsWith(end)).map(e => join(dir, e.path))
  return (await run('find', [dir, '-name', `*${end}`])).stdout.split('\n').filter(Boolean)
}

// from: 원본에서 온 파일만 들어 있는 폴더. 사본을 막 만들었으면 사본, 반영한 뒤면 원본
async function markSynced(slot: Slot, from: string): Promise<void> {
  writeAtomic(join(slotDir(slot.name), SYNCED_FILE), JSON.stringify(await filesIn(from, SYNC_DIRS, true)))
  setStale(slot.name, false)
}

/**
 * [마지막으로 맞춘 뒤에 원본이 바뀌었는지]
 * - 반환값: 경로를 받아 판단하는 함수. 원본에서 지우거나 옮긴 파일도 바뀐 것이다
 */
export function sourceChanges(slot: Slot): (path: string) => boolean {
  const { at, files } = readSynced(slot)
  return path => {
    const file = join(slot.source, path)
    return existsSync(file) ? statSync(file).ctimeMs > at : !!files?.has(path)
  }
}

/**
 * [상위 폴더 자리에 있는 링크나 파일]
 * - Assets, Packages 자체는 보지 않는다. 원본에서 링크여도 사본에서는 실제 폴더다
 * - 반환값: 위에서부터 처음 만난, 폴더가 아닌 경로. 없으면 undefined
 */
export function notFolderAbove(root: string, path: string): string | undefined {
  const parts = path.split('/')
  for (let i = 2; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/'), stat = lstatSync(join(root, dir), { throwIfNoEntry: false })
    if (!stat) return undefined
    if (!stat.isDirectory()) return dir
  }
  return undefined
}

/**
 * [되돌리지 않을 파일 정하기]
 * - 여기 있는 파일은 원본과 다르면 시각과 관계없이 사본에서 고친 것으로 본다
 */
export function setKept(name: string, paths: string[]): void {
  writeAtomic(join(slotDir(name), KEPT_FILE), JSON.stringify(paths))
}

function keptFiles(slot: Slot): string[] {
  const file = join(slotDir(slot.name), KEPT_FILE)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as string[] : []
}

/**
 * [rsync 출력 해석]
 * - itemize 형식: "<변경 플래그> <경로>", 삭제는 "*deleting <경로>"
 * - 폴더와 경고 줄은 뺀다. 내용이 같은 파일(.f)은 권한이 바뀐 것만 남긴다. 심볼릭 링크 줄(cL)은 "경로 -> 대상" 형식이라 경로만 남긴다
 */
export function parseRsync(output: string): Change[] {
  const changes: Change[] = []
  for (const line of output.split('\n')) {
    const del = line.match(/^\*deleting (.+)$/)
    if (del) { if (!del[1].endsWith('/')) changes.push({ path: del[1], kind: 'delete' }); continue }
    const m = line.match(/^(?:[<>ch]([fL])\S*|\.f...p\S*) (.+)$/)
    if (m) changes.push({ path: m[1] === 'L' ? m[2].replace(/ -> .*$/, '') : m[2], kind: 'copy' })
  }
  return changes
}

// rsync filter 에서 특수 문자로 읽히는 글자를 막는다. 와일드카드가 없는 경로는 '\' 도 글자 그대로 비교한다 (실측)
const escapeRsync = (path: string) => /[[*?]/.test(path) ? path.replace(/[[\]*?\\]/g, '\\$&') : path

/**
 * [바뀐 파일이 모두 들어 있는 가장 안쪽 폴더]
 * - 반영할 때 여기만 다시 훑는다. 큰 프로젝트에서는 전체를 한 번 훑는 데 1초 넘게 걸린다 (실측: 파일 3만 5천 개에서 1.8초)
 * - 양쪽에 모두 실제 폴더로 있는 곳까지만 내려간다. 새 폴더와 링크는 그 위에서 반영해야 한다
 */
export function changedRoot(slot: Pick<Slot, 'source' | 'project'>, dir: string, paths: string[]): string {
  const [first, ...rest] = paths.map(p => dirname(p).split('/'))
  let at = dir
  for (let i = 1; i < first.length && rest.every(r => r[i] === first[i]); i++) {
    const next = `${at}/${first[i]}`
    if (![slot.source, slot.project].every(root => lstatSync(join(root, next), { throwIfNoEntry: false })?.isDirectory())) break
    at = next
  }
  return at
}

// 원본의 것을 그대로 가져오지 않는 파일. 사본에 맞게 바꿔 쓰거나(overrideManifest, overrideLock, isolateProduct) 사본에만 있다
const OWN_FILES = [MANIFEST, LOCK, PROJECT_SETTINGS, `Packages/${AGENT_PACKAGE}`]

/**
 * [원본의 폴더를 사본에 반영]
 * - at: dir 안에서 이 폴더만 본다
 * - keep: 사본의 것을 그대로 둘 파일. 원본에서 링크인 폴더를 사본에서 실제 폴더로 바꿔 고쳤으면 그 폴더를 통째로 둔다. 파일만 빼면 링크로 되돌리다 실패한다.
 *   Windows 사본에는 링크 대신 내용이 들어 있어 그 파일만 둔다
 * - .meta 는 지우지 않는다. 원본 에디터가 아직 안 만든 .meta 를 사본 에디터가 만들었을 수 있고, 지우면 매번 다시 임포트한다. 자산이 지워져 남은 .meta 는 Unity 가 refresh 때 지운다
 * - ProjectSettings 에는 사본 에디터가 스스로 만드는 파일이 있다. 지우면 만들고 지우기를 되풀이한다
 * - 반환값: 바뀐 파일. dryRun 이면 반영하지 않고 알려 주기만 한다
 */
async function reflect(slot: Slot, dir: string, dryRun: boolean, keep: string[], at = dir): Promise<Change[]> {
  const kept = WINDOWS ? keep : keep.map(k => notFolderAbove(slot.source, k) ?? k)
  const skip = [...OWN_FILES, ...kept].filter(p => p.startsWith(`${at}/`)), remove = dir !== 'ProjectSettings'
  return WINDOWS ? mirror(slot.source, slot.project, at, dryRun, remove, path => skip.some(s => path === s || path.startsWith(`${s}/`)))
    : rsync(slot, at, dryRun, remove, skip)
}

async function rsync(slot: Slot, at: string, dryRun: boolean, remove: boolean, skip: string[]): Promise<Change[]> {
  // -8: 없으면 한글 파일 이름의 일부 바이트를 \#234 처럼 바꿔 출력해 경로를 알 수 없다 (macOS 기본 rsync, 실측)
  // -a 에서 소유자, 그룹은 뺀다. 사본 폴더의 그룹이 다르면 모든 파일이 바뀐 것으로 나온다 (실측)
  const args = ['-rlpt', '-8', '--filter', 'P *.meta', '--itemize-changes']
  if (remove) args.push('--delete')
  if (dryRun) args.push('-n')
  for (const s of skip) args.push('--exclude', escapeRsync(s.slice(at.length)))
  const copy = join(slot.project, at), apply = () => run('rsync', [...args, `${join(slot.source, at)}/`, `${copy}/`])
  let r = await apply(), done = r.stdout
  // 0.4.2 까지는 원본에서 읽기 전용인 폴더를 사본에도 그대로 만들었다. 그 안의 파일은 바꾸거나 지울 수 없다
  if (!r.ok && !dryRun && r.stderr.includes('Permission denied')) {
    await run('find', [copy, '-type', 'd', '!', '-perm', '-200', '-exec', 'chmod', 'u+w', '{}', '+'])
    r = await apply()
    // 처음에 옮긴 파일은 두 번째 출력에 없다. 빠뜨리면 에디터가 다시 읽지 않아 옛 코드로 실행된다
    done += r.stdout
  }
  if (!r.ok) throw new Error(`원본 변경 반영 실패 (${at}): ${r.stderr.trim().split('\n').slice(0, 5).join('\n')}`)
  // 원본의 폴더가 읽기 전용이면 사본도 그렇게 되돌아온다. 사본에서는 Unity 가 파일을 만들고, 다 쓰면 지울 수 있어야 한다
  if (!dryRun) for (const [, folder] of r.stdout.matchAll(/^(?:\.d\S*p\S*|cd\S*) (.+)\/$/gm)) {
    const path = join(copy, folder), { mode } = statSync(path)
    if (!(mode & 0o200)) chmodSync(path, mode | 0o200)
  }
  // 지우려다 실패한 파일은 두 번 나온다
  return [...new Map(parseRsync(done).map(c => [c.path, { ...c, path: `${at}/${c.path}` }])).values()]
}

// 원본과 사본의 다른 점. 반영하지는 않는다
async function compare(slot: Slot): Promise<Change[]> {
  return (await Promise.all(SYNC_DIRS.map(d => reflect(slot, d, true, [])))).flat()
}

export type SyncResult = {
  // 원본에서 바뀌어 반영한 파일
  changed: string[]
  // 사본에서 바뀌었던 것을 되돌린 파일, 그대로 둔 파일
  reverted: string[], kept: string[], backup?: string
  // 사본 에디터가 다시 읽어야 하는 모든 파일
  touched: string[]
  // Burst 를 끄고 켠 에디터에 Burst 를 쓰는 코드를 반영했는지. 끌 때까지 Burst 없이 돌고 Burst 오류도 나오지 않는다
  needsBurst?: boolean
}

/**
 * [사본에서 바뀐 파일]
 * - 원본과 다르면서, 마지막 반영 뒤에 바뀌었거나, 그때 원본에 없었거나, 지난번에 남기기로 한 파일
 *   (폴더째 mv 로 넣으면 안쪽 파일의 시각은 하나도 바뀌지 않는다. 원본에 없던 파일이면 시각과 관계없이 사본에서 넣은 것이다)
 * - .meta 는 뺀다. Unity 가 스스로 만든다. 보관할 때는 같이 복사한다 (copyFiles)
 * - 내용이 원본과 같으면 뺀다. 패키지가 같은 내용으로 다시 만드는 파일이 있다 (Firebase 의 google-services.xml 등).
 *   시각을 원본에 맞춰 두면 다음 비교에도, 반영할 때도 나오지 않는다
 */
async function changedInCopy(slot: Slot, diff?: Change[]): Promise<string[]> {
  const { at, files, time } = readSynced(slot), kept = new Set(keptFiles(slot))
  const mine = (path: string) => kept.has(path) || (files && !files.has(path)) || statSync(join(slot.project, path))[time] > at
  if (SYNC_DIRS.some(d => !existsSync(join(slot.source, d)))) {
    // 원본이 없어지면(worktree 삭제, 프로젝트 폴더가 없는 브랜치로 전환 등) 비교할 수 없다. 원본에서 온 그대로가 아닌 파일을 모두 고친 것으로 본다
    const own = [`Packages/${AGENT_PACKAGE}/`, MANIFEST, LOCK]
    return (await filesIn(slot.project, ['Assets', 'Packages'], false)).filter(p => !own.some(o => p.startsWith(o)) && mine(p))
  }
  return (diff ?? await compare(slot)).map(c => c.path).filter(p => {
    if (p.endsWith('.meta')) return false
    const file = join(slot.project, p), original = join(slot.source, p)
    if (!existsSync(file) || !mine(p)) return false
    // 링크나 파일을 폴더로 바꿨으면 안쪽 파일이 따로 나온다. 양쪽 다 링크면 사본에서 고친 것이 아니다
    if (lstatSync(file).isDirectory() || lstatSync(file).isSymbolicLink()) return false
    if (!existsSync(original) || statSync(file).size !== statSync(original).size || !readFileSync(file).equals(readFileSync(original))) return true
    utimesSync(file, statSync(original).atime, statSync(original).mtime)
    return false
  })
}

// ProjectSettings 는 Unity 가 스스로 다시 저장하는 일이 많아 사람이 고친 것으로 알리지 않는다
const isEdit = (path: string) => !path.startsWith('ProjectSettings/')

export async function copyEdits(slot: Slot): Promise<string[]> {
  return slot.created ? (await changedInCopy(slot)).filter(isEdit) : []
}

/**
 * [파일 복사]
 * - 폴더 구조를 유지한다. 하나라도 실패하면 멈춘다. 실패를 넘기면 보관하지 못한 파일이 지워진다
 * - .meta 도 같이 복사한다. 새로 만든 에셋은 .meta 가 바뀌면 다른 에셋의 참조가 끊긴다. 이미 있는 .meta 는 덮지 않는다
 */
export async function copyFiles(paths: string[], from: string, to: string): Promise<void> {
  for (const p of paths) {
    mkdirSync(dirname(join(to, p)), { recursive: true })
    removePath(join(to, p))
    const meta = existsSync(join(from, `${p}.meta`)) && !existsSync(join(to, `${p}.meta`))
    for (const f of meta ? [p, `${p}.meta`] : [p]) {
      if (WINDOWS) { await copyWritable(join(from, f), join(to, f)); continue }
      const r = await run('cp', ['-c', join(from, f), join(to, f)])
      if (!r.ok) throw new Error(`파일 복사 실패 (${f}): ${r.stderr.trim()}`)
    }
  }
}

/**
 * [사본에서 고친 파일 보관]
 * - 반환값: 보관한 폴더. 보관할 파일이 없으면 undefined
 */
export async function backupFiles(name: string, paths: string[], from: string): Promise<string | undefined> {
  if (paths.length === 0) return undefined
  const dir = newBackupDir(name)
  await copyFiles(paths, from, dir)
  return dir
}

function newBackupDir(name: string): string {
  return join(EDITS, checkName(name), new Date().toISOString().replace(/[:.]/g, '-'))
}

/**
 * [전에 고친 파일 안내]
 * - 이 이름의 사본에서 고친 파일이 보관돼 있으면 가장 최근 폴더를 알린다
 * - source 를 주면 같은 프로젝트를 다른 번호로 연 슬롯(이름-2 등)의 것도 알린다. 다시 열 때 번호가 달라질 수 있다
 */
export function editsHint(name: string, source?: string): string {
  const base = source && baseName(source)
  const same = (n: string) => n === name || (base && isAutoName(n, base))
  const found = (existsSync(EDITS) ? readdirSync(EDITS) : []).filter(n => !n.startsWith('.') && same(n.normalize('NFC'))).flatMap(n => {
    const last = readdirSync(join(EDITS, n)).filter(d => !d.startsWith('.')).sort().at(-1)
    return last ? [join(EDITS, n, last)] : []
  })
  return found.length > 0 ? `\n전에 사본에서 고친 파일은 들어 있지 않음 (다른 세션이 고친 것일 수도 있음). 보관: ${found.join(', ')}` : ''
}

/**
 * [원본 변경을 사본에 반영]
 * - 바뀐 파일만 복사한다. 수정 시각을 그대로 옮겨야 Unity 가 바뀐 파일만 다시 임포트한다
 * - 사본에서 직접 고친 파일은 원본으로 되돌리고, 고친 내용은 보관 폴더에 남긴다. keep 이면 되돌리지 않는다
 * - manifest.json 은 원본 내용에 사본의 pipeline 항목만 더해 쓴다. 통째로 덮으면 pipeline 이 빠져 CLI 연결이 끊긴다
 * - packages-lock.json 은 원본에서 바뀌었을 때만 새로 쓴다. 사본 에디터가 pipeline 을 더해 다시 저장하므로 내용은 늘 다르다
 * - 실패할 수 있는 설정 파일부터 쓴다. 코드를 복사한 뒤 실패하면 그 코드를 다음부터 사본에서 고친 것으로 보고 옛 내용을 남긴다
 */
export async function syncSlot(slot: Slot, keep: boolean): Promise<SyncResult> {
  const diff = await compare(slot), inCopy = await changedInCopy(slot, diff)
  const edits = inCopy.filter(isEdit)
  const dir = slotDir(slot.name)
  const backup = keep ? undefined : await backupFiles(slot.name, edits, slot.project)
  const kept = keep ? edits : []
  writeFileSync(join(dir, IMPORT_FILE), '')
  const written: string[] = []
  if (await overrideManifest(slot)) written.push(MANIFEST)
  if (sourceChanges(slot)(LOCK) && overrideLock(slot)) written.push(LOCK)
  if (isolateProduct(slot)) written.push(PROJECT_SETTINGS)
  for (const d of SYNC_DIRS) {
    const paths = diff.map(c => c.path).filter(p => p.startsWith(`${d}/`) && !kept.includes(p))
    if (paths.length > 0) written.push(...(await reflect(slot, d, false, kept, changedRoot(slot, d, paths))).map(c => c.path))
  }
  setKept(slot.name, kept)
  await markSynced(slot, slot.source)
  return { changed: written.filter(p => !inCopy.includes(p)), reverted: keep ? [] : edits, kept, backup, touched: [...written, ...kept] }
}
