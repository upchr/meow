/**
 * fnOS fpk 应用内一键升级（只升到最新版本）。
 *
 * <p>整条链路都在**浏览器同源**里跑：
 *   ① meowd `/api/_shell/info` 取当前 fpk 版本与架构；
 *   ② 浏览器下载 FnDepot 索引与 fpk（raw.githubusercontent 有 CORS）；
 *   ③ fpk 字节交给 meowd 落到 `$TRIM_PKGVAR/updates/`（应用中心要一个 NAS 绝对路径）；
 *   ④ `download/task` 让应用中心登记（生成 `<app>-<ver>-tpk`）；
 *   ⑤ `update/task` + `update/status` 完成升级。
 *
 * <p>★ 为什么不用 meowd 直接下载：`reqwest` 没开 TLS feature（体积优先），
 * 只能访问 http；GitHub 是 https。浏览器下载还顺带给了真实进度与 sha256 校验。
 *
 * <p>★ 为什么不自己拿 Cookie：`/app-center/v1/*` 与页面同源（`/app/meow/`），
 * `credentials:'include'` 就够了。自己存 token 既没必要也会泄露。
 */
import { apiBase, apiFetch } from '@/api'
import { formatNoteLines, isNewer, resolveUrl, sha256Hex } from '@/api/appUpdate'
import { getPrefs } from '@/stores/prefs'
import {
  ACCEL_LIMITS,
  accelRaceDisabled,
  accelSlowDisabled,
  gitAccelCandidates,
  isLineTooSlow,
  markAccelResult,
  raceFirst,
  rememberAccelWinner,
  warmUpdateHosts,
  type AccelCandidate,
} from '@/api/gitAccel'

/** 主仓镜像索引（`fpk-updates/fpk.json`）里的应用键：旧客户端只认它，保持不动 */
export const FPK_APP_NAME = 'meow'

/**
 * 索引里应用条目的键候选（2026-12-08 起 FnDepot 已对齐应用中心名）。
 *
 * <p>★ 两把「名字」别再混：
 *   · **主仓 fpk-updates / 旧客户端协议键** = `meow`（`FPK_APP_NAME`）——
 *     已安装的旧版本只会读 `apps.meow`，所以主仓镜像不能改名；
 *   · **FnDepot 索引键** = `meowtv`（= fpk manifest 的 appname = 应用中心 appName）——
 *     商店按「索引键 == 应用中心名」判断已安装/可更新；写成 meow 会显示「安装」
 *     并走 install 接口，被应用中心以「10236 应用已安装」拒绝（OECT 实测）。
 *
 * <p>读取顺序 meowtv 优先：新 FnDepot 索引直接命中；旧索引 / 主仓镜像回落 meow。
 */
export const FPK_INDEX_KEYS = ['meowtv', 'meow'] as const

/** 取索引里本应用的条目（兼容 meowtv / meow 两种键） */
export function fpkAppEntry(idx: FpkIndex | null | undefined): FpkIndex['apps'][string] | undefined {
  if (!idx?.apps) return undefined
  for (const k of FPK_INDEX_KEYS) {
    const e = idx.apps[k]
    if (e) return e
  }
  return undefined
}

/**
 * 应用中心里**已安装应用**的名字候选（2026-12-05，OECT 在线更新失败的真因）。
 *
 * <p>改名那次把 fpk 的 appname 从 `meow` 改成了 `meowtv`（飞牛官方签名要求
 * 包名唯一），但这里一直拿 `meow` 去 `app/installed` 里精确匹配 → OECT 上
 * 永远匹配不到 → installed=null → 卷号守卫在 1% 处中止，文案是
 * 「读不到应用所在的存储卷」。
 *
 * <p>**应用中心 appName** = 实际安装名：新版 `meowtv`、旧版 `meow`，
 * 必须按已安装列表的**命中值**取，用于 `app/detail` 与 `update/task`。
 */
export const FPK_APP_CANDIDATES = ['meowtv', 'meow'] as const

/**
 * 索引地址。默认走 jsDelivr 的**主域名**（Cloudflare）。
 *
 * <p>★ 为什么不是 `raw.githubusercontent.com`：NAS 实测 `Connection reset by peer`
 * （2026-11-06，root 下 curl）。
 *
 * <p>★ 为什么不是 `gcore` / `fastly` / `testingcf` 这些分节点：jsDelivr 的
 * purge 接口只清**主域名**（返回体里只有 `providers: {CF, FY}`），分节点各自
 * 缓存分支引用（`@main`）最长 12 小时。实测推完新索引再 purge：
 * `cdn.jsdelivr.net` 立刻是新内容，而 `gcore` / `fastly` / `testingcf`
 * 仍返回上一提交（2026-11-06 15:44Z）。**"发版后要等最长 12 小时"不叫能更新**。
 *
 * <p>★ NAS 本机 curl 打不通 `cdn.jsdelivr.net` 是它自己的 DNS 只给了 AAAA
 * （IPv6 不通）——但索引与安装包都是**浏览器**下载的，走用户自己的网络，
 * 和 NAS 的 shell 环境无关。实测 PC 侧该域名 200。
 *
 * <p>允许用 localStorage `meow.fpkIndex` 覆盖：私有源/内网镜像要用，
 * 本机联调也是靠它指向 mock。设置页「应用更新」区块有明面入口改它。
 */
export const DEFAULT_INDEX_URL =
  'https://cdn.jsdelivr.net/gh/upchr/FnDepot@main/fnpack.json'

/**
 * 主仓镜像索引（`fpk-updates` 分支，只有 fpk.json 一个文件）。
 *
 * FnDepot 是飞牛第三方源的正式通道；主仓这条是同一份数据的主仓镜像，
 * 在 FnDepot/jsDelivr 不可达时兜底。索引里的下载地址指向主仓 Release 资产，
 * 因此不依赖 FnDepot 的包体。
 */
export const MAIN_INDEX_URL =
  'https://raw.githubusercontent.com/upchr/meow/fpk-updates/fpk.json'

export function fpkIndexUrl(): string {
  try {
    return localStorage.getItem('meow.fpkIndex') || DEFAULT_INDEX_URL
  } catch {
    return DEFAULT_INDEX_URL
  }
}

/**
 * 默认索引源列表：**主仓镜像优先，FnDepot 兜底**（2026-11-13 调整）。
 *
 * 顺序跟着 CI 的写入顺序走：`index-after-publish` 先写主仓 `fpk-updates`、
 * 后写 FnDepot，所以正常情况下主仓只会「等于或更新于」FnDepot，读它就够；
 * FnDepot 只在主仓不可达、或主仓里没有更高版本时才查（镜像兜底）。
 *
 * 为什么不并行拉两份合并：主仓是 CI 的产物、版本集合可控；FnDepot 允许带外
 * 写入（手动 push / 旧 worklfow），合并会把没经过 CI 的版本采信进来，
 * 反而多一种"能发现、装不上"的故障。串行 + 先到先用更稳。
 *
 * 用户手填索引时只用自己的那头（不再偷偷加默认源），避免“我明明填了
 * 内网源，客户端却去公网拉”的意外。
 */
export function fpkIndexUrls(): string[] {
  const custom = (() => {
    try {
      return (localStorage.getItem('meow.fpkIndex') || '').trim()
    } catch {
      return ''
    }
  })()
  // 手填了默认地址也按“默认”处理，仍享受兜底
  if (!custom || custom === DEFAULT_INDEX_URL || custom === MAIN_INDEX_URL) {
    return [MAIN_INDEX_URL, DEFAULT_INDEX_URL]
  }
  return [custom]
}

/** 设置索引地址；传空值表示恢复默认。 */
export function setFpkIndexUrl(url: string): void {
  try {
    const v = String(url || '').trim()
    if (v) localStorage.setItem('meow.fpkIndex', v)
    else localStorage.removeItem('meow.fpkIndex')
  } catch {
    /* 隐私模式下 localStorage 不可写，忽略 */
  }
}

export const DEFAULT_FPK_REPO = 'upchr/FnDepot'
const DEFAULT_FPK_BRANCH = 'main'

/**
 * 用户输入 → 索引基础地址列表。
 *
 * 支持：
 *   - `owner/repo`
 *   - `https://github.com/owner/repo`（可带 `/tree/<branch>`）
 *   - 完整 `.json` URL（jsDelivr 地址会额外补一个 raw 等价地址，便于走代理）
 *
 * 返回的是**逻辑地址**；代理候选由 gitAccelCandidates 生成。
 */
export function fpkIndexBases(input: string): string[] {
  const raw = String(input || '').trim()
  if (!raw) return []
  const repoRe = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/
  const ghRe = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\/tree\/(.+?))?\/?$/i
  const jsdRe = /^https:\/\/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)$/i
  let m = repoRe.exec(raw)
  if (m) {
    return [`https://raw.githubusercontent.com/${m[1]}/${m[2]}/${DEFAULT_FPK_BRANCH}/fnpack.json`]
  }
  m = ghRe.exec(raw)
  if (m) {
    const branch = (m[3] || DEFAULT_FPK_BRANCH).replace(/\/+$/, '')
    return [`https://raw.githubusercontent.com/${m[1]}/${m[2]}/${branch}/fnpack.json`]
  }
  try {
    const u = new URL(raw, location.href)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return []
    const out = [u.toString()]
    m = jsdRe.exec(u.toString())
    if (m) out.push(`https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`)
    return out
  } catch {
    return []
  }
}

export interface FpkShellInfo {
  app: string
  role: string
  version: string
  port?: number
  apiPort?: number
  /** `x86_64` / `aarch64` …（meowd 注入；老版本壳没有 */
  arch?: string
  /** 运行时依赖探测（`meowd/deps.rs`；老版本壳没有这个键） */
  deps?: FpkDeps
}

/**
 * 单个运行时依赖的探测结果。
 *
 * <p>`ok:false` 不等于"应用坏了"——`java` 缺失时后端不启动，`node` / `python`
 * 缺失只影响对应类型的源。所以 UI 要分开提示，不能用一句"环境异常"糊过去。
 */
export interface FpkDepInfo {
  ok: boolean
  /** 解析到的绝对路径；`source` 说明从哪一档命中（env/dep/varapp/path） */
  path?: string | null
  version?: string | null
  source?: string | null
}

/** 飞牛官方三种运行时：java-21-openjdk / nodejs_v22 / python312。 */
export interface FpkDeps {
  java?: FpkDepInfo
  node?: FpkDepInfo
  python?: FpkDepInfo
}

export interface FpkPackageInfo {
  download_url: string
  sha256: string
  size: number
}

export interface FpkReleaseInfo {
  version?: string
  changelog?: string
  updated_at?: string
  os_min_version?: string
  packages?: Record<string, FpkPackageInfo>
}

export interface FpkLatest {
  version: string
  release: FpkReleaseInfo
  pkg: FpkPackageInfo
  /** 已按索引地址解析成绝对 URL */
  url: string
  /** 命中的架构键（x86 / arm） */
  arch: string
  /** 更新说明拆成行，给 UI 直接渲染 */
  notes: string[]
}

/** 安装进度阶段（UI 只认这几种，避免文案散落在模板里） */
export type FpkPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'saving'
  | 'registering'
  | 'installing'
  | 'done'
  | 'error'

export interface FpkProgress {
  phase: FpkPhase
  percent: number
  text: string
}

let shellCache: Promise<FpkShellInfo | null> | null = null

/**
 * 探测 fnOS 壳（meowd 的 `/api/_shell/info`）。
 *
 * <p>★ 不能只看这个端点：直接访问 `http://<NAS>:30010/` 时 meowd 也在服务，
 * 但 `/app-center/*` 是 5666 的网关才有的。所以调用方还要能打通 app-center。
 * 这里只负责"是不是 meowd 托管"，是不是 fpk 入口由 {@link detectFpkShell} 判。
 *
 * @param force 跳过缓存重取一次：运行时区块点「重新检测」和用户刚装完依赖时要用，
 *              否则拿到的还是启动瞬间的旧 deps。
 */
export function shellInfo(force = false): Promise<FpkShellInfo | null> {
  if (force) shellCache = null
  if (shellCache) return shellCache
  shellCache = (async () => {
    try {
      const res = await apiFetch(`${apiBase()}/api/_shell/info`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(4000),
      })
      if (!res.ok) return null
      const info = (await res.json()) as FpkShellInfo
      return info && info.app === 'meow' && info.role === 'shell' ? info : null
    } catch {
      return null
    }
  })()
  return shellCache
}

/**
 * 让 meowd 重扫运行时依赖，返回最新 deps。
 *
 * <p>与 {@link shellInfo} 分开是因为它**有副作用**（meowd 侧重跑探测），
 * 只在用户点「重新检测」时调，不能混进每次读状态的路径。
 */
export async function rescanFpkDeps(): Promise<FpkDeps | null> {
  const res = await apiFetch(`${apiBase()}/api/_shell/deps/rescan`, {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) throw new Error(`重新检测失败（HTTP ${res.status}）`)
  const body = (await res.json()) as { ok?: boolean; deps?: FpkDeps }
  // meowd 刚重扫过，清掉 shellInfo 的缓存，避免别处读到旧值
  shellCache = null
  return body?.deps || null
}

/** 索引 URL + 解析结果（相对于哪个索引地址解析 download_url） */
export interface FpkIndex {
  url: string
  apps: Record<string, { releases?: Record<string, FpkReleaseInfo> }>
}

/**
 * 取一份索引文本（15s 超时；非 JSON / 没有 apps 段都算失败）。
 *
 * <p>单独抽出来是为了竞速和串行兜底共用同一套判定——
 * 代理的 HTML 错误页会返回 200，只看状态码会被骗过去。
 */
async function fetchIndexText(url: string): Promise<string> {
  const res = await fetch(url, {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const text = await res.text()
  if (!isIndexJson(text)) throw new Error('不是合法索引 JSON')
  return text
}

function isIndexJson(text: string): boolean {
  try {
    const doc = JSON.parse(text) as { apps?: unknown }
    return !!doc && typeof doc === 'object' && !!doc.apps
  } catch {
    return false
  }
}

export async function fetchIndex(input = fpkIndexUrl()): Promise<FpkIndex> {
  const prefs = getPrefs().gitAccel
  const bases = fpkIndexBases(input)
  if (!bases.length) {
    throw new Error('更新索引地址不合法（支持 owner/repo、GitHub 仓库地址或完整 URL）')
  }
  let tried = 0
  let lastErr = ''
  for (const base of bases) {
    // 相对地址先绝对化；否则 resolveUrl/URL 会抛错，fetch('') 会把页面 HTML 当索引
    let logical = base
    try {
      logical = new URL(base, location.href).href
    } catch {
      /* 保持原样，让 fetch 报错 */
    }
    const cands = gitAccelCandidates(logical, prefs, { for: 'fpk', index: true })

    // 同一条 base 的候选**并发竞速**（排除 jsDelivr：CDN 小时级缓存会给旧索引，
    // 抢答反而把「有新版本」判成「已是最新」）。失败再落到下面的串行（含 jsDelivr）。
    if (!accelRaceDisabled() && cands.length > 1) {
      const raced = cands.filter((c) => c.proxyId !== 'jsdelivr')
      if (raced.length > 1) {
        try {
          const { text, item } = await raceFirst(raced, (c) => fetchIndexText(c.url), isIndexJson)
          markAccelResult(item, true)
          rememberAccelWinner('index', item)
          const doc = JSON.parse(text) as {
            apps: Record<string, { releases?: Record<string, FpkReleaseInfo> }>
          }
          // 相对 download_url 按**逻辑**地址解析，不按代理/镜像地址
          return { url: item.baseUrl || logical, apps: doc.apps }
        } catch {
          /* 竞速全败：继续串行尝试（jsDelivr 等） */
        }
      }
    }

    for (const c of cands) {
      tried++
      try {
        const text = await fetchIndexText(c.url)
        const doc = JSON.parse(text) as {
          apps: Record<string, { releases?: Record<string, FpkReleaseInfo> }>
        }
        markAccelResult(c, true)
        rememberAccelWinner('index', c)
        return { url: c.baseUrl || logical, apps: doc.apps }
      } catch (e) {
        markAccelResult(c, false)
        lastErr = `${c.url} → ${(e as Error).message || '失败'}`
      }
    }
  }
  throw new Error(`读取更新索引失败（已试 ${tried} 个地址）：${lastErr}`)
}

/**
 * 依次尝试索引源（主仓镜像 → FnDepot）。
 *
 * ★ 顺序跟着 CI：主仓先写、FnDepot 后写，所以主仓一般已经有最高版本；
 * 第一份索引里出现了比 current 更高的版本就直接返回，不再去拉 FnDepot
 * （也顺带避开"FnDepot 被带外写入一个没进 CI 的版本"这种情况）。
 * 主仓拉不到、或主仓里没有更高版本，才继续查 FnDepot 兜底。
 */
export async function fetchIndexes(inputs?: string[], current = ''): Promise<FpkIndex[]> {
  const list = (inputs && inputs.length ? inputs : fpkIndexUrls()).filter(Boolean)
  if (!list.length) throw new Error('读取更新索引失败：没有配置索引源')
  const out: FpkIndex[] = []
  let lastErr: unknown = null
  for (const src of list) {
    try {
      const idx = await fetchIndex(src)
      if (!fpkAppEntry(idx)) {
        lastErr = new Error(`索引 ${src} 里没有 ${FPK_INDEX_KEYS.join(' / ')}`)
        continue
      }
      out.push(idx)
      // 已经拿到比当前更新的版本：主仓优先成立，不必再等兜底源
      if (current && hasNewerVersion(idx, current)) return out
    } catch (e) {
      lastErr = e
    }
  }
  if (!out.length) {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || '读取更新索引失败'))
  }
  return out
}

/** 索引里是否存在比 current 更高的版本（用于决定还要不要查镜像） */
function hasNewerVersion(idx: FpkIndex, current: string): boolean {
  const releases = fpkAppEntry(idx)?.releases || {}
  return Object.keys(releases).some((v) => isNewer(v, current))
}

function archKeyOf(info: FpkShellInfo | null): 'x86' | 'arm' {
  const raw = String(info?.arch || '').toLowerCase()
  if (raw.includes('aarch64') || raw.includes('arm64') || raw.startsWith('arm')) return 'arm'
  return 'x86'
}

/**
 * 从索引里挑「比当前新」的最高版本。
 *
 * <p>返回 null 表示没有更新（不是错误）。`release.packages` 里没有当前架构的包
 * 也要算"没有可用包"，由调用方提示——不能静默当成已是最新。
 */
export function pickLatest(
  index: FpkIndex,
  info: FpkShellInfo | null,
  current: string,
): { latest: FpkLatest } | { noPackage: true; version: string } | null {
  const releases = fpkAppEntry(index)?.releases || {}
  const versions = Object.keys(releases).filter(
    (v) => isNewer(v, current) && !!releases[v],
  )
  if (!versions.length) return null
  const version = versions.sort((a, b) => (isNewer(a, b) ? 1 : -1)).at(-1) as string
  const release = releases[version]
  const arch = archKeyOf(info)
  const pkg = release.packages?.[arch]
  if (!pkg || !pkg.download_url) return { noPackage: true, version }
  return {
    latest: {
      version,
      release,
      pkg,
      url: resolveUrl(index.url, pkg.download_url),
      arch,
      notes: formatNoteLines(release.changelog || ''),
    },
  }
}

/**
 * 跨多个索引挑“比当前新”的最高版本。
 *
 * 单个索引里 `pickLatest` 已经处理了“最高版本没有本架构包”的情况；
 * 这里把多个索引的结果放在一起，只有真的没有任何可用包时才返回
 * `noPackage`（用最高版本提示）。
 */
/**
 * 包地址的权威性排序（越小越优先）。
 *
 * Release 资产带 tag，URL 永久指向同一份字节，还能进加速列表；
 * FnDepot 的相对地址是按分支解析的，内容可被覆盖；jsDelivr 既不可变也
 * 服务不了 >20MB。同版本两份索引都给时，选最不容易"昨天还能下、今天 404"的那条。
 */
function pkgUrlRank(url: string): number {
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//i.test(url)) return 0
  if (/^https:\/\/raw\.githubusercontent\.com\//i.test(url)) return 1
  if (/^https:\/\/cdn\.jsdelivr\.net\//i.test(url)) return 3
  return 2
}

export function pickLatestFromIndexes(
  indexes: FpkIndex[],
  info: FpkShellInfo | null,
  current: string,
): { latest: FpkLatest } | { noPackage: true; version: string } | null {
  let best: FpkLatest | null = null
  let noPkgVersion = ''
  for (const idx of indexes) {
    const picked = pickLatest(idx, info, current)
    if (!picked) continue
    if ('noPackage' in picked) {
      if (isNewer(picked.version, noPkgVersion)) noPkgVersion = picked.version
      continue
    }
    if (!best || isNewer(picked.latest.version, best.version)) best = picked.latest
    // 同版本：按包地址权威性取更稳的那条（Release 资产 > raw > 其它 > jsDelivr）
    else if (
      picked.latest.version === best.version &&
      pkgUrlRank(picked.latest.url) < pkgUrlRank(best.url)
    ) {
      best = picked.latest
    }
  }
  if (best) return { latest: best }
  if (noPkgVersion) return { noPackage: true, version: noPkgVersion }
  return null
}

/**
 * 是不是 fpk 入口。
 *
 * <p>判据 = meowd 壳 + `/app-center/v1/app/installed` 能打通（后者只有 5666 网关有）。
 * 顺带把已安装信息拿回来，省一次请求。
 */
export async function detectFpkShell(): Promise<{
  info: FpkShellInfo
  installed: InstalledApp | null
} | null> {
  const info = await shellInfo()
  if (!info) return null
  try {
    const list = await acInstalled()
    const app = findApp(list)
    if (app) await fillVolume(app)
    return { info, installed: app }
  } catch {
    return null
  }
}

export interface InstalledApp {
  name: string
  version: string
  volumeID: number | null
  installType: string
}

/**
 * 从 `app/installed` 列表里挑出本应用（新版 `meowtv` 优先，旧版 `meow` 兜底）。
 *
 * <p>2026-12-05：改成**按候选名匹配**。原实现精确匹配 `meow`，OECT 上实际
 * 装的是 `meowtv` → 永远 null → 在线更新在卷号守卫处中止。返回值里的
 * `name` 是命中值，后续 `app/detail` 与 `update/task` 必须用它。
 *
 * <p>导出成纯函数是为了能用"真机形状"的夹具单测（见 fpk-update-alignment）。
 */
export function pickInstalledApp(list: unknown): InstalledApp | null {
  // 兼容三种喂法：ac() 已拆过的内层对象 / 原始 {code,data} / 直接数组
  const raw = list as { data?: unknown } | null
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw) && raw.data != null ? raw.data : list
  const arr = Array.isArray(body)
    ? body
    : ((body as { list?: unknown[]; apps?: unknown[]; items?: unknown[] } | null)?.list ||
      (body as { apps?: unknown[] } | null)?.apps ||
      (body as { items?: unknown[] } | null)?.items ||
      [])
  const byName = new Map<string, InstalledApp>()
  for (const item of arr || []) {
    const o = item as Record<string, unknown>
    if (!o) continue
    const name = String(o.appName ?? o.name ?? o.appKey ?? o.id ?? '').trim()
    if (!(FPK_APP_CANDIDATES as readonly string[]).includes(name)) continue
    byName.set(name, {
      name,
      version: String(o.version ?? o.installedVersion ?? '').trim(),
      volumeID:
        Number(o.installedVolumeID ?? o.installVolumeID ?? o.volumeID ?? 0) || null,
      installType: String(o.installType ?? o.type ?? '').trim(),
    })
  }
  for (const c of FPK_APP_CANDIDATES) {
    const hit = byName.get(c)
    if (hit) return hit
  }
  return null
}

function findApp(list: unknown): InstalledApp | null {
  return pickInstalledApp(list)
}

interface ShellAppDetail {
  ok?: boolean
  installVolumeID?: unknown
  installType?: unknown
}

/**
 * 回查应用所在卷（`app/installed` **恒缺**这些字段）。
 *
 * <p>★ 实测 1.1.2 / 1.1.3 两版、20 个字段的条目里没有
 * `installVolumeID` / `installType` / `volumeID` —— 这是该 HTTP 接口的固定形状，
 * 不是"暂时没返回"。而 `update/task` 的 `systemParameters.installVolumeID`
 * 必须是真实卷号，拿 0 顶替会把第三方应用装到系统分区。
 *
 * <p>卷号只在应用中心的 unix socket RPC 里，浏览器够不到，所以由 meowd 代查
 * （`/api/_shell/app/detail`，见 `meowd/src/appcenter.rs`）。壳那边 socket 不可用时
 * 会退回启动环境变量 `TRIM_APPDEST_VOL`，这里不用区分来源。
 */
async function fillVolume(app: InstalledApp): Promise<void> {
  if (app.volumeID != null) return
  let d: ShellAppDetail | null = null
  try {
    // 必须用**实际安装名**（meowtv / meow）：拿 'meow' 查 meowtv 的详情，
    // RPC 找不到应用只会退到环境变量，拿不到该应用的真实卷
    const res = await fetch(
      `${apiBase()}/api/_shell/app/detail?app=${encodeURIComponent(app.name)}`,
      {
        cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return
    d = (await res.json()) as ShellAppDetail
  } catch {
    return
  }
  if (!d || !d.ok) return
  // root 类型应用合法地装在 0 号（系统分区）；其它类型只接受正整数卷号
  const root = String(d.installType || app.installType || '').toLowerCase() === 'root'
  const v = Number(d.installVolumeID)
  if (Number.isFinite(v) && (v > 0 || root)) app.volumeID = v
  if (!app.installType) app.installType = String(d.installType || '').trim()
}

/** app-center 业务错误（带错误码，UI 用 code 给人话提示） */
export class AppCenterError extends Error {
  code: number
  constructor(message: string, code = 0) {
    super(message)
    this.code = code
    this.name = 'AppCenterError'
  }
}

type AcBody = Record<string, unknown> | undefined

/**
 * 调应用中心。
 *
 * <p>★ 响应有两种形状：`{code:0,data:{…}}` 和直接 `{…}`。业务错误是
 * `code!=0 且没有 data`，必须抛出去——RROrg 的 fn-installer 也是这么判的，
 * HTTP 200 不代表安装成功，看 `update/status` 的状态码才算。
 */
async function ac<T = unknown>(path: string, body?: AcBody, timeoutMs = 30000): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/app-center/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      cache: 'no-store',
      credentials: 'include',
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new AppCenterError(`连不上应用中心（${(e as Error).message || '网络错误'}）`)
  }
  if (!res.ok) throw new AppCenterError(`应用中心返回 HTTP ${res.status}`)
  let json: Record<string, unknown>
  try {
    json = (await res.json()) as Record<string, unknown>
  } catch {
    throw new AppCenterError('应用中心返回的不是 JSON')
  }
  const code = Number(json.code || 0)
  if (code && json.data == null) {
    throw new AppCenterError(String(json.message || json.msg || `应用中心错误码 ${code}`), code)
  }
  return (json.data != null ? json.data : json) as T
}

async function acInstalled(): Promise<unknown> {
  return ac('app/installed?language=zh-CN', undefined, 8000)
}

function taskIdOf(res: unknown): string {
  const o = res as Record<string, unknown>
  const data = (o?.data as Record<string, unknown>) || o
  for (const v of [data?.installTaskId, data?.taskId, data?.id, data?.downloadTaskId]) {
    if (v != null && String(v).trim()) return String(v)
  }
  return ''
}

interface TaskStatus {
  status: number
  progress: number
  message: string
  data: Record<string, unknown>
}

function readStatus(res: unknown): TaskStatus {
  const o = (res || {}) as Record<string, unknown>
  const data = ((o.data as Record<string, unknown>) || o) as Record<string, unknown>
  const raw = data.status ?? data.installStatus ?? data.downloadStatus ?? o.status
  const status = Number(raw) || 0
  return {
    status,
    progress: Math.max(0, Math.min(100, Number(data.progress) || 0)),
    message: String(data.outputText || data.message || data.msg || o.message || '').trim(),
    data,
  }
}

/** 轮询直到完成；超时抛错（超时不是"失败"，但 UI 也只给一句人话） */
async function poll(
  fetchStatus: () => Promise<unknown>,
  opts: { timeoutMs: number; intervalMs: number; onTick?: (s: TaskStatus) => void },
): Promise<TaskStatus> {
  const deadline = Date.now() + opts.timeoutMs
  let last: TaskStatus = { status: 0, progress: 0, message: '', data: {} }
  while (Date.now() < deadline) {
    last = readStatus(await fetchStatus())
    opts.onTick?.(last)
    if (last.status === 2) return last
    if (last.status === 3 || last.status === 4 || last.status === 5) {
      throw new AppCenterError(
        last.message ||
          (last.status === 3
            ? '应用中心报告安装失败'
            : last.status === 4
              ? '任务被取消'
              : '任务不存在（可能已重启）'),
        last.status,
      )
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs))
  }
  throw new AppCenterError('等待应用中心响应超时，请稍后在应用中心里确认结果')
}

// ---------------------------------------------------------------- 流程

/**
 * 浏览器侧把 fpk 读成字节，带进度与 sha256 校验。
 *
 * <p>★ 不用 `response.blob()` 是为了进度：12MB 在局域网里也要几秒，
 * 没进度条的"立即更新"看起来像卡死。
 */
async function downloadFpkOne(
  url: string,
  size: number,
  sha: string,
  onProgress: (percent: number) => void,
): Promise<Uint8Array> {
  let res: Response
  // ★ 不用整体超时：实测 NAS 从 jsDelivr 拉 19.6MB 只有约 90 KB/s（2026-11-06），
  // 120 秒的整体超时会在 11MB 左右把下载掐断，报成"下载安装包失败（signal timed out）"。
  // 换成**停滞检测**：只有连续 60 秒没有新字节才中止。慢但还在走 ≠ 失败。
  const STALL_MS = 60_000
  const ctrl = new AbortController()
  let stall: ReturnType<typeof setTimeout> | undefined
  const bump = () => {
    if (stall) clearTimeout(stall)
    stall = setTimeout(() => ctrl.abort(new Error(`超过 ${STALL_MS / 1000} 秒没有收到新数据`)), STALL_MS)
  }
  bump()
  try {
    res = await fetch(url, { cache: 'no-store', signal: ctrl.signal })
  } catch (e) {
    if (stall) clearTimeout(stall)
    throw new Error(`下载安装包失败（${(e as Error).message || '网络不可达'}）`)
  }
  if (!res.ok) {
    if (stall) clearTimeout(stall)
    throw new Error(`下载安装包失败：HTTP ${res.status}`)
  }

  const total = Number(res.headers.get('content-length')) || size || 0
  let received = 0
  /*
   * 低速换线（只对大文件）。
   *
   * 之前 Web 只有 60s 停滞检测：线路 **90KB/s** 也算"在走"，22MB 会一路爬完
   * （代码里就记着实测 90KB/s）。PC 用 curl --speed-limit，TV 原生 AppUpdater
   * 也是同一套 ACCEL_LIMITS（32KB/s × 8s 滚动窗口，2026-12-09 起从
   * 「5s/200KB 一次性判定」改过来——那个判据会被开头的突发流量绕过）。
   * 小文件不做——换线比重下更慢。
   */
  const slowCheck = !accelSlowDisabled() && (size || total || 0) >= ACCEL_LIMITS.slowMinBytes
  let winStart = 0
  let winBytes = 0
  try {
    if (res.body) {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          bump()
          chunks.push(value)
          received += value.length
          if (total) onProgress(Math.min(99, Math.round((received / total) * 100)))
          if (slowCheck) {
            const now = Date.now()
            if (!winStart) winStart = now
            winBytes += value.length
            if (now - winStart >= ACCEL_LIMITS.slowWindowMs) {
              const bps = (winBytes * 1000) / (now - winStart)
              if (isLineTooSlow(winBytes, now - winStart)) {
                void reader.cancel().catch(() => {})
                throw new Error(
                  `线路太慢（${Math.max(1, Math.round(bps / 1024))}KB/s，已换下一条）`,
                )
              }
              // 过线后重新开始一个窗口（滚动判定，不是只赌开头）
              winStart = now
              winBytes = 0
            }
          }
        }
      }
      const out = new Uint8Array(received)
      let off = 0
      for (const c of chunks) {
        out.set(c, off)
        off += c.length
      }
      if (size && received !== size) {
        throw new Error(`安装包大小不符（期望 ${size}，实际 ${received}）`)
      }
      return out
    }
  } finally {
    if (stall) clearTimeout(stall)
  }
  // 老内核没有 streams：退化成一次性读取（没有进度，但能装）
  return new Uint8Array(await res.arrayBuffer())
}

/**
 * 依次尝试候选；网络失败换下一个，sha256 不符由调用方统一判死（不换候选，防投毒）。
 */
async function downloadFpk(
  cands: AccelCandidate[],
  size: number,
  sha: string,
  onProgress: (percent: number) => void,
): Promise<Uint8Array> {
  let lastErr = ''
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i]
    try {
      const bytes = await downloadFpkOne(c.url, size, sha, onProgress)
      markAccelResult(c, true)
      rememberAccelWinner('file', c)
      return bytes
    } catch (e) {
      markAccelResult(c, false)
      lastErr = (e as Error).message || String(e)
      if (i < cands.length - 1) onProgress(0)
    }
  }
  throw new Error(`下载安装包失败（已试 ${cands.length} 个地址）：${lastErr}`)
}

/** 交给 meowd 落盘，拿到应用中心可读的 NAS 绝对路径 */
async function saveFpk(bytes: Uint8Array, fileName: string): Promise<string> {
  let res: Response
  try {
    res = await apiFetch(`${apiBase()}/api/_shell/upgrade/fpk`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Meow-Filename': fileName,
      },
      body: bytes,
      signal: AbortSignal.timeout(60000),
    })
  } catch (e) {
    throw new Error(`保存安装包失败（${(e as Error).message || '网络中断'}）`)
  }
  if (!res.ok) {
    throw new Error(
      res.status === 413
        ? '保存安装包失败：网关拒绝了上传（包体超过限制）'
        : `保存安装包失败：HTTP ${res.status}`,
    )
  }
  const json = (await res.json()) as { ok?: boolean; path?: string; error?: string }
  if (!json.ok || !json.path) throw new Error(json.error || '保存安装包失败：壳没有返回路径')
  return json.path
}

function fileNameOf(latest: FpkLatest): string {
  const base = latest.pkg.download_url.split('/').pop() || ''
  const safe = base.replace(/[^A-Za-z0-9._-]/g, '_')
  return safe.endsWith('.fpk') ? safe : `meow_${latest.version}_${latest.arch}.fpk`
}

/** 升级失败时把人话原因给出来；错误码来自 fnOS `ErrCode` */
export function humanReason(e: unknown): string {
  const err = e as AppCenterError
  const code = Number(err?.code || 0)
  const map: Record<number, string> = {
    10236: '这个版本已经安装过了',
    10300: '应用中心里找不到已安装的 meow',
    10370: '没有可用的更新',
    10371: '该应用不允许更新',
    10372: '应用更新失败',
    10373: '升级初始化失败',
    10375: '应用正在更新中，请稍后再试',
    10376: '升级权限不足',
    10390: '该应用不允许卸载',
  }
  if (map[code]) return map[code]
  const msg = String(err?.message || e || '').trim()
  return msg || '升级失败（原因未知）'
}

/**
 * 执行一次升级。调用方只负责把 {@link FpkProgress} 画出来。
 *
 * @param latest      索引里挑出的目标版本
 * @param installed   应用中心里已安装的信息（取 installVolumeID / installType）
 * @param info        meowd 壳信息（取当前端口）
 */
export async function runFpkUpgrade(
  latest: FpkLatest,
  installed: InstalledApp | null,
  info: FpkShellInfo,
  onProgress: (p: FpkProgress) => void,
): Promise<void> {
  onProgress({ phase: 'downloading', percent: 0, text: '正在下载安装包…' })
  const cands = gitAccelCandidates(latest.url, getPrefs().gitAccel, {
    for: 'fpk',
    size: latest.pkg.size,
  })
  const bytes = await downloadFpk(cands, latest.pkg.size, latest.pkg.sha256, (percent) =>
    onProgress({ phase: 'downloading', percent, text: '正在下载安装包…' }),
  )

  onProgress({ phase: 'verifying', percent: 100, text: '校验安装包…' })
  if (latest.pkg.sha256) {
    const got = await sha256Hex(bytes)
    if (got.toLowerCase() !== latest.pkg.sha256.toLowerCase()) {
      throw new Error('安装包校验失败（sha256 与索引不一致），文件可能损坏，请重试')
    }
  }

  onProgress({ phase: 'saving', percent: 100, text: '保存到 NAS…' })
  const path = await saveFpk(bytes, fileNameOf(latest))

  onProgress({ phase: 'registering', percent: 0, text: '交给应用中心登记…' })
  const dl = await ac<Record<string, unknown>>(
    'download/task',
    { packageSourceType: 'file', path },
    30000,
  )
  const dlId = taskIdOf(dl)
  if (!dlId) throw new Error('应用中心没有返回下载任务号')
  const dlDone = await poll(() => ac(`download/status?downloadTaskId=${encodeURIComponent(dlId)}&language=zh-CN`, undefined, 15000), {
    timeoutMs: 180000,
    intervalMs: 1000,
    onTick: (s) =>
      onProgress({
        phase: 'registering',
        percent: s.progress,
        text: `应用中心登记中… ${s.progress}%`,
      }),
  })
  // packageType / updateVersion 都要用 download/status 给的"真实值"：
  // 官方前端与 RROrg 都是从登记结果里读（app.js:945-952 / 1660-1681），
  // 自己猜 "file"/"path" 或拿索引版本号会让 update/task 找不到已登记的包。
  const packageType = String(dlDone.data.packageType || 'file')
  const realVersion = String(dlDone.data.version || dlDone.data.app_version || latest.version)

  // canUpgrade=false 有**两种**含义，不能一律当成"安装形态不允许"：
  //   ① 包版本不高于已装版本 → 中心说"没什么可升的"；
  //   ② 应用中心真的禁止升级这个应用。
  // 实测（2026-11-13，192.168.1.34 本地手动安装的实例）：包与已装同为 1.2.5 时
  // 中心也回 canUpgrade=false，而 manualInstall=true —— 说明它是"有没有更高版本"
  // 的旗标。之前按 ① 误报成"云端安装不支持本地升级"，把 ② 也一起挡住了。
  const installedInfo = dlDone.data.installedInfo as Record<string, unknown> | undefined
  if (installedInfo && installedInfo.canUpgrade === false) {
    if (!isNewer(realVersion, installed?.version || '')) {
      throw new AppCenterError(
        `安装包版本（${realVersion}）不高于已安装版本（${installed?.version || '未知'}），应用中心没有可升级项`,
      )
    }
    throw new AppCenterError('应用中心不允许升级这个应用（canUpgrade=false），请到应用中心里手动检查')
  }

  // 卷号必须真实：`app/installed` 不给，靠 fillVolume 回查补；两条都失败就中止。
  // 拿 0 顶替会让第三方应用被装到系统分区——宁可不升级也不能装错地方。
  const isRootApp = (installed?.installType || '').toLowerCase() === 'root'
  if (!isRootApp && !installed?.volumeID) {
    throw new AppCenterError(
      '读不到应用所在的存储卷，为避免装错分区已中止；请到应用中心手动更新',
    )
  }

  onProgress({ phase: 'installing', percent: 0, text: '正在升级，服务会重启…' })
  // update/task 的 appName 必须是**应用中心里的实际安装名**（meowtv / meow），
  // 不是索引键 'meow'——名字对不上中心会找不到已登记的包（2026-12-05 OECT）
  const centerAppName = installed?.name || FPK_APP_CANDIDATES[0]
  const upd = await ac<Record<string, unknown>>(
    'update/task',
    {
      appName: centerAppName,
      packageType,
      updateVersion: realVersion,
      systemParameters: {
        agreedToProtocol: true,
        // root 应用装系统分区（0）；第三方应用跟已装卷走
        installVolumeID: (installed?.installType || '').toLowerCase() === 'root' ? 0 : installed?.volumeID || 0,
        dataVolumeId: installed?.volumeID || 0,
        immediateStart: true,
      },
      // wizard 三项是硬性必填（实测缺一个 update/task 直接报 10030）。
      // 端口回填当前值，避免升级把用户改过的端口重置成默认。
      // `wizard_library_mode` 全仓只有 wizard 声明、没有脚本消费（升级流程也不跑
      // config_init），所以固定 share 不会覆盖用户原有选择；若将来有脚本读它，
      // 这里必须改成从当前配置回填。
      customParameters: [
        { key: 'wizard_port', value: String(info.port || 30010) },
        { key: 'wizard_api_port', value: String(info.apiPort || 30011) },
        { key: 'wizard_library_mode', value: 'share' },
      ],
    },
    60000,
  )
  const updId = taskIdOf(upd)
  if (!updId) throw new Error('应用中心没有返回升级任务号')
  await poll(
    () =>
      ac(
        'update/status',
        { taskId: updId, language: 'zh-CN' },
        15000,
      ),
    {
      timeoutMs: 600000,
      intervalMs: 1500,
      onTick: (s) =>
        onProgress({
          phase: 'installing',
          percent: s.progress,
          text: `正在升级… ${s.progress}%`,
        }),
    },
  )
  onProgress({ phase: 'done', percent: 100, text: '升级完成' })
}

/**
 * 升级完成后等新进程起来。
 *
 * <p>应用中心返回 success 时服务往往还在重启，直接 reload 会拿到半截静态资源
 * 或 502。这里轮询 `/api/health`（经壳转发到 Java），通了再刷。
 */
export async function waitForRestart(timeoutMs = 90000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await apiFetch(`${apiBase()}/api/health`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      })
      if (res.ok) {
        const json = (await res.json()) as { ok?: boolean; shell?: { version?: string } }
        if (json?.ok) return true
      }
    } catch {
      /* 重启中连不上是正常的 */
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  return false
}

/* ------------------------------------------------------------------ *
 * 对齐壳更新：把 fpk 也接进同一套「发现 → 弹框 → 稍后」状态机
 * ------------------------------------------------------------------ */

/**
 * fpk 的「稍后」版本必须**单独存**。
 *
 * <p>壳和 fpk 是同一条产品版本线（都是 1.2.11），共用一个 key 会互相压制：
 * 在 PC 上对 1.2.11 点过「稍后」，fnOS 页就不再提示它；反过来也一样。
 * 两者的安装形态不同（系统安装器 vs 应用中心重启），跳过意图不能通用。
 */
const FPK_SKIP_KEY = 'meow.fpk.skipVersion'

function readFpkSkip(): string {
  try {
    return localStorage.getItem(FPK_SKIP_KEY) || ''
  } catch {
    return ''
  }
}

export function fpkSkippedVersion(): string {
  return readFpkSkip()
}

export function fpkIsVersionSkipped(version: string): boolean {
  return !!version && readFpkSkip() === version
}

export function fpkSkipVersion(version: string): void {
  try {
    localStorage.setItem(FPK_SKIP_KEY, version || '')
  } catch {
    /* 隐私模式忽略 */
  }
}

export function fpkClearSkipped(): void {
  try {
    localStorage.removeItem(FPK_SKIP_KEY)
  } catch {
    /* 忽略 */
  }
}

/** 弹框里展示/下载用的包名（与应用中心登记的 fpk 文件名一致） */
export function fpkFileName(latest: FpkLatest): string {
  return `${FPK_APP_NAME}_${latest.version}_${latest.arch}.fpk`
}

/**
 * 同一个版本 24 小时内最多提示一次（防止每次开页面都弹）。
 *
 * <p>与「稍后」分开：稍后是明确表态（只有更高版本才再提示，长期有效）；
 * 这里只防"点空白/按返回关掉后，下次打开又弹"的骚扰。
 */
const FPK_PROMPT_KEY = 'meow.fpk.prompted'
const FPK_PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000

export function fpkPromptDue(version: string): boolean {
  if (!version) return false
  try {
    const raw = JSON.parse(localStorage.getItem(FPK_PROMPT_KEY) || 'null') as
      | { version?: string; at?: number }
      | null
    if (!raw || raw.version !== version) return true
    return Date.now() - Number(raw.at || 0) >= FPK_PROMPT_COOLDOWN_MS
  } catch {
    return true
  }
}

export function fpkMarkPrompted(version: string): void {
  if (!version) return
  try {
    localStorage.setItem(FPK_PROMPT_KEY, JSON.stringify({ version, at: Date.now() }))
  } catch {
    /* 隐私模式忽略 */
  }
}

/**
 * 索引结果的短缓存（60s）。
 *
 * <p>设置页里「更新中心」那行与「应用更新」区块是两棵组件，
 * 各自挂载都会查一次；启动弹框检查又是一次。同一分钟内三次 16KB 请求
 * 纯属浪费，而且会让两处短暂显示不同步。缓存的是**索引原文**，
 * 「哪个版本比当前新」仍然每次按 current 重新挑。
 */
let fpkIndexCache: { at: number; key: string; data: FpkIndex[] } | null = null

export async function fetchFpkIndexesCached(current = '', ttlMs = 60_000): Promise<FpkIndex[]> {
  const key = fpkIndexUrls().join('|')
  if (fpkIndexCache && fpkIndexCache.key === key && Date.now() - fpkIndexCache.at < ttlMs) {
    return fpkIndexCache.data
  }
  const data = await fetchIndexes(undefined, current)
  fpkIndexCache = { at: Date.now(), key, data }
  return data
}

export function clearFpkIndexCache(): void {
  fpkIndexCache = null
}

/** 检查一次 fpk 更新（供弹框状态机复用，与 FpkUpgradePanel 同一路径） */
export async function checkFpkUpdate(): Promise<{
  info: FpkShellInfo
  installed: InstalledApp | null
  current: string
  latest: FpkLatest | null
} | null> {
  const det = await detectFpkShell()
  if (!det) return null
  // 预热 DNS/TLS（每会话一次，只加 preconnect，不发请求）
  warmUpdateHosts(getPrefs().gitAccel)
  // 应用中心的已安装版本更权威（升级后重启期间 meowd 报的还是旧值）
  const current = det.installed?.version || det.info.version
  if (!current) return null
  const indexes = await fetchFpkIndexesCached(current)
  const picked = pickLatestFromIndexes(indexes, det.info, current)
  if (!picked) return { ...det, current, latest: null }
  if ('noPackage' in picked) {
    throw new Error(
      `新版本 v${picked.version} 没有当前架构（${det.info.arch || 'x86'}）的安装包`,
    )
  }
  return { ...det, current, latest: picked.latest }
}

/**
 * TV/PC 连到「fnOS 后端」时，查一下 NAS 上有没有新版（**只读提示**）。
 *
 * <p>为什么不在客户端直接升：`/app-center/*` 与 `update/task` 只在 fnOS 网关
 * （5666/8666）同源下可用，TV/PC 连的是 30010，拿不到也不该拿应用中心的写权限。
 *
 * <p>为什么不在 meowd 里查：meowd 的 reqwest **没开 TLS**（为了 2MB 静态体积），
 * 访问不了 jsDelivr/raw.githubusercontent；而 TV/PC 的 WebView 本来就具备
 * 与「运行时模块」检查相同的外网能力，放在客户端查零成本。
 */
export async function checkBackendFpk(): Promise<{
  current: string
  latest: FpkLatest | null
} | null> {
  const info = await shellInfo()
  if (!info || !info.version || !info.arch) return null
  try {
    const indexes = await fetchFpkIndexesCached(info.version)
    const picked = pickLatestFromIndexes(indexes, info, info.version)
    if (picked && 'latest' in picked) return { current: info.version, latest: picked.latest }
    return { current: info.version, latest: null }
  } catch {
    return null
  }
}
