// 게임에 이미 있는 치트 목록 읽기와 실행. 코드를 모르는 사람도 버튼으로 쓸 수 있게 앱이 이 목록을 그린다
// 지금 읽는 곳: SRDebugger 의 옵션(SROptions 와 게임이 더한 옵션 묶음). 게임이 실행 중일 때만 있다
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { evalCode } from './game.ts'
import { type Slot, slotDir } from './slot.ts'

// kind: action 누르면 실행, bool 켜고 끄기, number 와 text 값 넣기, choice 고르기, info 보기만
export type Cheat = { id: string, group: string, name: string, kind: 'action' | 'bool' | 'number' | 'text' | 'choice' | 'info', value?: unknown, choices?: string[] }
export type Cheats = { source: string | null, playing: boolean, items: Cheat[] }

// 형식을 이름으로 찾아 리플렉션으로 읽는다. SRDebugger 가 없는 프로젝트에서도 컴파일된다
const FIND = `
System.Type service = null, contract = null;
foreach (var a in System.AppDomain.CurrentDomain.GetAssemblies())
{
    service = service ?? a.GetType("SRDebugger.Internal.Service");
    contract = contract ?? a.GetType("SRDebugger.Services.IOptionsService");
}
var pub = System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Static;
System.Func<object, string, object> get = (o, n) => o == null ? null : o.GetType().GetProperty(n, pub)?.GetValue(o);
System.Func<object, string> idOf = o => (get(o, "Category") ?? "") + "/" + (get(o, "Name") ?? "");
`

const LIST = `${FIND}
if (service == null || contract == null) return "{\\"source\\":null,\\"playing\\":false,\\"items\\":[]}";
if (!UnityEngine.Application.isPlaying) return "{\\"source\\":\\"SRDebugger\\",\\"playing\\":false,\\"items\\":[]}";
// 제어 문자는 \\uXXXX 로 쓴다. 그대로 두면 받는 쪽이 목록 전체를 읽지 못한다
System.Func<string, string> text = s => {
    var b = new System.Text.StringBuilder("\\"");
    foreach (var ch in s ?? "")
    {
        if (ch == '"' || ch == '\\\\') b.Append('\\\\').Append(ch);
        else if (ch < ' ') b.Append("\\\\u").Append(((int)ch).ToString("x4"));
        else b.Append(ch);
    }
    return b.Append('"').ToString();
};
var options = service.GetProperty("Options", pub).GetValue(null);
var list = (System.Collections.IEnumerable)contract.GetProperty("Options").GetValue(options);
var sorted = new System.Collections.Generic.List<object>();
foreach (var o in list) sorted.Add(o);
sorted.Sort((x, y) => { int c = string.CompareOrdinal((string)get(x, "Category") ?? "", (string)get(y, "Category") ?? ""); return c != 0 ? c : ((int)get(x, "SortPriority")).CompareTo((int)get(y, "SortPriority")); });
var sb = new System.Text.StringBuilder("{\\"source\\":\\"SRDebugger\\",\\"playing\\":true,\\"items\\":[");
bool first = true;
foreach (var o in sorted)
{
    string kind = "action", value = null, choices = null;
    var property = get(o, "Property");
    if (property != null)
    {
        var type = (System.Type)get(property, "PropertyType");
        bool write = (bool)get(property, "CanWrite"), read = (bool)get(property, "CanRead");
        object now = null;
        try { if (read) now = property.GetType().GetMethod("GetValue").Invoke(property, null); } catch (System.Exception) { }
        if (type == typeof(bool)) { kind = "bool"; value = now == null ? "null" : ((bool)now ? "true" : "false"); }
        else if (type.IsEnum) { kind = "choice"; value = text(now?.ToString()); choices = "[" + string.Join(",", System.Array.ConvertAll(System.Enum.GetNames(type), n => text(n))) + "]"; }
        else if (type == typeof(char)) { kind = "text"; value = text(now?.ToString()); }
        else if (type.IsPrimitive || type == typeof(decimal))
        {
            // 유한한 수만 숫자로 낸다. NaN, Infinity 는 JSON 에 쓸 수 없다
            kind = "number"; value = "null";
            try
            {
                if (now != null)
                {
                    double d = System.Convert.ToDouble(now, System.Globalization.CultureInfo.InvariantCulture);
                    if (double.IsNaN(d) || double.IsInfinity(d)) { kind = "info"; value = text(now.ToString()); }
                    else value = System.Convert.ToString(now, System.Globalization.CultureInfo.InvariantCulture);
                }
            }
            catch (System.Exception) { kind = "info"; value = text(now?.ToString()); }
        }
        else if (type == typeof(string)) { kind = "text"; value = text((string)now); }
        else { kind = "info"; value = text(now?.ToString()); }
        if (!write) kind = "info";
        if (kind == "info" && value != null && !value.StartsWith("\\"")) value = text(value);
    }
    if (!first) sb.Append(",");
    first = false;
    sb.Append("{\\"id\\":").Append(text(idOf(o))).Append(",\\"group\\":").Append(text((string)get(o, "Category"))).Append(",\\"name\\":").Append(text((string)get(o, "Name"))).Append(",\\"kind\\":").Append(text(kind));
    if (value != null) sb.Append(",\\"value\\":").Append(value);
    if (choices != null) sb.Append(",\\"choices\\":").Append(choices);
    sb.Append("}");
}
return sb.Append("]}").ToString();`

const run = (id: string, value: string | undefined) => `${FIND}
if (service == null || contract == null) throw new System.InvalidOperationException("이 게임에는 치트 목록(SRDebugger)이 없음");
if (!UnityEngine.Application.isPlaying) throw new System.InvalidOperationException("게임이 실행 중이 아님. 먼저 게임 시작");
string wanted = ${JSON.stringify(id)}, input = ${value === undefined ? 'null' : JSON.stringify(value)};
var options = service.GetProperty("Options", pub).GetValue(null);
object hit = null; int same = 0;
foreach (var o in (System.Collections.IEnumerable)contract.GetProperty("Options").GetValue(options))
{
    if (idOf(o) == wanted) { hit = o; same = 1; break; }
    if ((string)get(o, "Name") == wanted) { hit = o; same++; }
}
if (hit == null) throw new System.ArgumentException("없는 치트: " + wanted + ". 목록 보기: unity-rt cheats");
if (same > 1) throw new System.ArgumentException("같은 이름의 치트가 " + same + "개. 묶음까지 적기 (묶음/이름): " + wanted);
var method = get(hit, "Method");
if (method != null)
{
    method.GetType().GetMethod("Invoke").Invoke(method, new object[] { null });
    return "실행함: " + get(hit, "Name");
}
var property = get(hit, "Property");
if (input == null) return get(hit, "Name") + " = " + property.GetType().GetMethod("GetValue").Invoke(property, null);
if (!(bool)get(property, "CanWrite")) throw new System.InvalidOperationException("보기만 되는 값: " + get(hit, "Name"));
var type = (System.Type)get(property, "PropertyType");
object parsed;
if (type == typeof(bool))
{
    string v = input.Trim().ToLowerInvariant();
    if (v == "1" || v == "true" || v == "on") parsed = true;
    else if (v == "0" || v == "false" || v == "off") parsed = false;
    else throw new System.ArgumentException("켜고 끄는 치트의 값은 true, false, on, off, 1, 0 중 하나: " + input);
}
else if (type.IsEnum) parsed = System.Enum.Parse(type, input, true);
else if (type == typeof(string)) parsed = input;
else parsed = System.Convert.ChangeType(input, type, System.Globalization.CultureInfo.InvariantCulture);
property.GetType().GetMethod("SetValue").Invoke(property, new object[] { parsed });
return get(hit, "Name") + " = " + property.GetType().GetMethod("GetValue").Invoke(property, null);`

// 코드가 길고 따옴표가 많아 파일로 넘긴다. Windows 에서는 명령줄로 넘기면 따옴표가 깨질 수 있다
async function evalFile(slot: Slot, name: string, code: string): Promise<unknown> {
  const file = join(slotDir(slot.name), name)
  writeFileSync(file, code)
  return evalCode(slot, { file }, 30)
}

/**
 * [치트 목록]
 * - 게임이 꺼져 있거나 치트가 없는 프로젝트면 빈 목록이다. 실패로 보지 않는다
 */
export async function listCheats(slot: Slot): Promise<Cheats> {
  return JSON.parse(await evalFile(slot, 'cheats.cs', LIST) as string) as Cheats
}

/**
 * [치트 실행]
 * - id: '묶음/이름' 이나 이름. value 가 없으면 버튼은 누르고, 값은 지금 값을 돌려준다
 * - 반환값: 한 줄 결과
 */
export async function runCheat(slot: Slot, id: string, value: string | undefined): Promise<string> {
  try { return String(await evalFile(slot, 'cheat.cs', run(id, value))) } catch (e) {
    // 위 코드가 던진 안내 문구만 남긴다. 그 밖의 예외(치트 안에서 난 것)는 그대로 둔다
    const own = (e as Error).message.match(/(?:ArgumentException|InvalidOperationException): (.+)/)
    throw own ? new Error(own[1].trim()) : e
  }
}
