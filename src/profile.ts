// 프로젝트 프로필: 그 게임에 들어가는 법, 건드리면 안 되는 것, 쓸 수 있는 검증 코드를 적은 글
// 프로젝트마다 부팅과 로그인이 달라, AI 가 매번 게임 코드를 읽어 알아내는 대신 한 번 적어 두고 다시 쓴다
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RT_HOME } from './files.ts'
import { baseName, filesNamed } from './slot.ts'

/**
 * [프로필을 둘 수 있는 곳]
 * - 프로젝트 안(.unity-rt/profile.md)이 먼저다. 저장소에 넣으면 팀이 같이 쓴다
 * - 저장소에 넣지 않으려면 도구 폴더(~/.unity-rt/profiles/<프로젝트 폴더 이름>.md)에 둔다
 */
export function profilePlaces(source: string): string[] {
  return [join(source, '.unity-rt', 'profile.md'), join(RT_HOME, 'profiles', `${baseName(source)}.md`)]
}

export function profileFile(source: string): string | undefined {
  return profilePlaces(source).find(f => existsSync(f))
}

export function readProfile(source: string): string | undefined {
  const file = profileFile(source)
  return file ? readFileSync(file, 'utf8') : undefined
}

/**
 * [시작 훅을 둘 수 있는 곳]
 * - 프로필 옆에 둔다. 게임이 실행 중인 동안 사본 Unity 가 스스로 부르는 C# 코드다 (game.ts armPlayHook)
 * - 사본은 아무도 손을 대지 않는다. 절전 모드처럼 조작이 없으면 화면을 덮는 것, 매번 손으로 넘겨야 하는 것을 여기서 끈다
 */
export function playHookPlaces(source: string): string[] {
  return [join(source, '.unity-rt', 'on-play.cs'), join(RT_HOME, 'profiles', `${baseName(source)}.on-play.cs`)]
}

export function playHookFile(source: string): string | undefined {
  return playHookPlaces(source).find(f => existsSync(f))
}

/**
 * [절전 모드로 보이는 코드]
 * - 파일 이름만 본다. 방치형 게임은 조작이 없으면 몇 분 뒤 절전 화면이 게임을 덮어, 사본에서는 그 화면만 보게 된다
 * - 반환값: 프로젝트 기준 경로 몇 개. 없으면 빈 목록
 */
export async function powerSaveFiles(source: string): Promise<string[]> {
  const named = /power.?sav|sleep.?mode|idle.?screen|screen.?saver|절전/i
  const assets = join(source, 'Assets')
  if (!existsSync(assets)) return []
  return (await filesNamed(assets, '.cs')).map(f => f.slice(source.length + 1).replaceAll('\\', '/'))
    .filter(f => named.test(f.slice(f.lastIndexOf('/') + 1)) && !/\/(Plugins|ThirdParty|_ThirdParty|Editor)\//i.test(`/${f}`)).slice(0, 3)
}

// deviceIdLogin: 이 게임이 기기 ID 로 로그인하는지. false 로 적으면 '기기 ID 를 나누지 못함' 경고를 내지 않는다 (나누지 못한 환경에서도 이 게임에는 영향이 없다는 뜻)
export type ProfileSettings = { deviceIdLogin?: boolean }

/**
 * [프로필 설정]
 * - 프로필 옆의 JSON. 프로젝트 안 .unity-rt/profile.json 또는 ~/.unity-rt/profiles/<프로젝트 폴더 이름>.json
 * - 깨진 파일이면 없는 것으로 본다. 설정 때문에 게임을 못 켜면 안 된다
 */
export function profileSettings(source: string): ProfileSettings {
  const file = [join(source, '.unity-rt', 'profile.json'), join(RT_HOME, 'profiles', `${baseName(source)}.json`)].find(f => existsSync(f))
  try { return file ? JSON.parse(readFileSync(file, 'utf8')) as ProfileSettings : {} } catch { return {} }
}
