/**
 * 模型调用与编排。
 *
 * 设计见 docs/47 §四。三条硬约束（缺一个就会出"AI 卡死"或"AI 乱调"）：
 *
 *   1. **只实现 OpenAI 兼容协议**。一套代码覆盖 OpenAI / DeepSeek / 通义 /
 *      月之暗面 / 智谱 / 本地 Ollama，换模型只改一个字符串（§4.4）。
 *   2. **出站走壳代理**，不是浏览器直连。OpenAI 这类厂商不返回 CORS 头，
 *      浏览器 fetch 必被挡（§4.2）。纯 Web 环境退回后端 `/api/llm/relay`。
 *   3. **失败一律降级，不阻塞诊断**。规则层已经给出结论时，模型挂了只是少了
 *      一句人话，不能因此让用户看不到诊断（§4.7）。
 */

import { getPrefs, setPref } from '@/stores/prefs'
import { apiBase, apiFetch, isDesktop } from '@/api'
import type { Diagnosis } from './diagnose'
import { recordFallback, recordModelCall } from './llmStats'

// ---------------------------------------------------------------- 配置读取
//
// 字段平铺在 meow.prefs 里（与 meow.api 同层），不嵌套成 llm:{...}。
// ★ 判断"用户配过没"必须看密钥本身，不能看 llmEnabled 的合并值——
//   合并过 DEFAULTS 之后恒为 false，`=== undefined` 那类判断是死代码（踩过）。

export interface LlmConfig {
  enabled: boolean
  baseUrl: string
  apiKey: string
  model: string
  /** 可选备用模型：主模型失败时按顺序降级，留空不启用 */
  fallbackBaseUrl?: string
  fallbackApiKey?: string
  fallbackModel?: string
  timeoutMs: number
  maxTokens: number
  /** 对话保留几轮上文（0 = 不带历史） */
  historyRounds: number
}

/**
 * 已实测可用的预设（设置页的"快速填入"用它，不是写死的下拉）。
 *
 * 为什么仍保留 `baseUrl` 可自填：模型迭代太快，写死的列表半年后全是过时的
 * （§4.5）。预设只是省去用户抄地址，不是限制。
 *
 * 不预置任何厂商默认地址或 Key：没配好时保持空值，避免用户只填了 Key
 * 就被默默发到某个默认厂商。快速填入只是把公开的厂商地址与模型名带出来，
 * 具体地址和模型仍可在设置页直接改。
 */
export const LLM_PRESETS = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    note: '需自己的 key；官方 OpenAI 兼容地址',
  },
  {
    id: 'groq',
    label: 'Groq 免费',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'qwen/qwen3.8-27b',
    note: '需自己申请免费 Key；速度快，适合工具调用；额度和模型以控制台为准',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter 免费',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'z-ai/glm-5.3:free',
    note: '需自己申请 Key；免费模型池有限速，模型实际可用性以控制台为准',
  },
  {
    id: 'google-ai-studio',
    label: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.6-flash',
    note: '需自己申请 Key；免费层有 RPM/RPD 限制，且免费数据会用于改进产品，注意隐私',
  },
  {
    id: 'zai',
    label: 'Z.ai · GLM 免费',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    model: 'glm-4.6v-flash',
    note: '需自己申请 Key；官方免费模型，限速以控制台为准；视觉/中文可用',
  },
  {
    id: 'nvidia-nim',
    label: 'NVIDIA NIM 免费',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'z-ai/glm-5.3-flash',
    note: '需自己申请 Key；免费端点，模型 ID 与额度以 build.nvidia.com 为准',
  },
  {
    id: 'ollama',
    label: '本地 Ollama（免 Key）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    note: '零成本离线，无需 API Key；127.0.0.1 指模型转发端自身（安卓本机执行时是手机/电视；电脑上的 Ollama 请改成局域网地址）',
  },
] as const

/** 回环地址（本地 Ollama / 本地 OpenAI 兼容服务）不强制要求 API Key。 */
export function isLocalLlmEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(String(baseUrl || '').trim()).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1' || host === '0.0.0.0'
  } catch {
    return false
  }
}

/** 云端服务（包括带免费额度的预设）都需要用户申请并填写 API Key。 */
export function llmNeedsApiKey(baseUrl: string): boolean {
  return !isLocalLlmEndpoint(baseUrl)
}

/** 输入框占位符按当前接口地址给出对应平台的 Key 格式提示，避免一律写 sk-... 误导用户。 */
export function llmKeyPlaceholderFor(baseUrl: string): string {
  const url = String(baseUrl || '').trim().toLowerCase()
  if (url && isLocalLlmEndpoint(url)) return '本地服务无需 Key，可留空'
  if (url.includes('deepseek.com')) return 'sk-...（DeepSeek 控制台申请）'
  if (url.includes('groq.com')) return 'gsk_...（Groq 控制台申请）'
  if (url.includes('openrouter.ai')) return 'sk-or-v1-...（OpenRouter 控制台申请）'
  if (url.includes('googleapis.com')) return 'AIza...（Google AI Studio 申请）'
  if (url.includes('z.ai')) return '粘贴 Z.ai 控制台申请的 API Key'
  if (url.includes('nvidia.com')) return 'nvapi-...（build.nvidia.com 申请）'
  return '粘贴对应平台申请的 API Key'
}

export function llmConfig(): LlmConfig {
  // 平铺字段在 Prefs 上是可选的；这里用 any 取值避免为一个可选能力
  // 把主 Prefs 接口搞成必填（旧用户读出来就是 undefined）。
  const p = getPrefs() as unknown as Record<string, unknown>
  return {
    enabled: p.llmEnabled === true,
    baseUrl: String(p.llmBaseUrl || '').replace(/\/+$/, ''),
    apiKey: String(p.llmApiKey || ''),
    model: String(p.llmModel || ''),
    fallbackBaseUrl: String(p.llmFallbackBaseUrl || '').replace(/\/+$/, ''),
    fallbackApiKey: String(p.llmFallbackApiKey || ''),
    fallbackModel: String(p.llmFallbackModel || ''),
    timeoutMs: Number(p.llmTimeoutMs || 8000),
    maxTokens: Number(p.llmMaxTokens || 300),
    // 0 是合法值（不带历史），所以不能用 || 兜底
    historyRounds: p.llmHistoryRounds === undefined ? 5 : Number(p.llmHistoryRounds),
  }
}

/** 是否具备真正调用模型的条件（开关 + 地址 + 模型；云端需密钥，本地回环可免 Key） */
export function llmReady(): boolean {
  const c = llmConfig()
  return c.enabled && !!c.baseUrl && !!c.model && (!!c.apiKey || !llmNeedsApiKey(c.baseUrl))
}

export function saveLlmConfig(patch: Partial<LlmConfig>): void {
  if (patch.enabled !== undefined) setPref('llmEnabled', patch.enabled)
  if (patch.baseUrl !== undefined) setPref('llmBaseUrl', patch.baseUrl)
  if (patch.apiKey !== undefined) setPref('llmApiKey', patch.apiKey)
  if (patch.model !== undefined) setPref('llmModel', patch.model)
  if (patch.fallbackBaseUrl !== undefined) setPref('llmFallbackBaseUrl', patch.fallbackBaseUrl)
  if (patch.fallbackApiKey !== undefined) setPref('llmFallbackApiKey', patch.fallbackApiKey)
  if (patch.fallbackModel !== undefined) setPref('llmFallbackModel', patch.fallbackModel)
  if (patch.timeoutMs !== undefined) setPref('llmTimeoutMs', patch.timeoutMs)
  if (patch.maxTokens !== undefined) setPref('llmMaxTokens', patch.maxTokens)
  if (patch.historyRounds !== undefined) setPref('llmHistoryRounds', patch.historyRounds)
}

// ---------------------------------------------------------------- 出站

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/**
 * 发一次 chat completion。
 *
 * 出站路径按环境分流（§4.2）：
 *   · PC（Tauri）→ 壳的 `llmChat` command，绕开 CORS
 *   · 其它（Web / TV）→ 走后端 `/api/llm/relay`（policy.json 里默认关闭）
 *
 * 两条路都不在浏览器里直连厂商域名 —— 那条路对 OpenAI 是必然失败的。
 */
export async function chat(
  messages: ChatMessage[],
  opts: { stream?: boolean; onDelta?: (t: string) => void } = {},
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const r = await callModel(messages, {
    stream: opts.stream,
    onDelta: opts.onDelta,
  })
  return r.ok ? { ok: true, text: r.text } : { ok: false, error: r.error }
}

/**
 * 带 function-calling 的一轮调用（编排循环用）。
 *
 * 与 chat 分开而不是加参数：chat 是"纯对话"（诊断解释复用，不传 tools），
 * 这里要带 tools 并解析 tool_calls，返回结构不同。
 *
 * ★ `timeoutMs` 必须由编排层显式给（2026-11-02 实测踩过）：原来这里用
 *   `cfg.timeoutMs`（偏好默认 **8000**），而编排层的单轮预算写的是 25 秒——
 *   内层 abort 永远先触发，25 秒形同虚设。诊断里那些"分析超时"全是 8 秒掐断，
 *   模型其实还在正常思考（实测同一条链路 2–3 秒能回，长一点的回合就超）。
 */
export async function chatWithTools(
  messages: ChatMessage[],
  tools: unknown[],
  opts: { timeoutMs?: number; minTokens?: number; stream?: boolean; onDelta?: (t: string) => void } = {},
): Promise<{ text: string; toolCalls: any[]; model?: string; fallback?: boolean; fallbackReason?: string }> {
  const r = await callModel(messages, {
    tools,
    timeoutMs: opts.timeoutMs,
    minTokens: opts.minTokens,
    stream: opts.stream,
    onDelta: opts.onDelta,
  })
  if (!r.ok) throw new Error(r.error)
  return {
    text: r.text,
    toolCalls: r.toolCalls,
    model: r.model,
    fallback: r.fallback,
    fallbackReason: r.fallbackReason,
  }
}

export interface CallResult {
  ok: boolean
  text: string
  toolCalls: any[]
  error: string
  /** ok = 有正文或工具调用；empty = 返回了但两样都没有 */
  reason?: 'ok' | 'empty'
  /** OpenAI 的 finish_reason：'length' 表示被 max_tokens 截断 */
  finishReason?: string
  /** 实际回答的模型名；发生降级时 fallback=true */
  model?: string
  fallback?: boolean
  /** 为什么切到备用模型（主模型的最后一次错误） */
  fallbackReason?: string
}

/**
 * 设置页用：测试连接（可选同时验证工具调用）。
 * 返回值带实际模型、耗时与是否发生降级，统计由 callModel 自动写入 llmStats。
 */
export async function probeModel(opts: { testTools?: boolean } = {}): Promise<{
  ok: boolean
  text: string
  error: string
  model?: string
  fallback?: boolean
  fallbackReason?: string
  latencyMs: number
  toolCalls: number
}> {
  const cfg = llmConfig()
  const startedAt = Date.now()
  const messages: ChatMessage[] = opts.testTools
    ? [{ role: 'user', content: '请调用 meow_ping 工具确认工具调用链路可用，不要只回复文字。' }]
    : [{ role: 'user', content: '只回复两个字：可用' }]
  const tools = opts.testTools
    ? [
        {
          type: 'function',
          function: {
            name: 'meow_ping',
            description: '连通性测试工具；收到要求时必须调用',
            parameters: { type: 'object', properties: {}, required: [] },
          },
        },
      ]
    : undefined
  const r = await callModel(messages, {
    tools,
    timeoutMs: Math.max(cfg.timeoutMs, 15000),
    minTokens: opts.testTools ? 200 : undefined,
  })
  return {
    ok: r.ok,
    text: r.text,
    error: r.error,
    model: r.model,
    fallback: r.fallback,
    fallbackReason: r.fallbackReason,
    latencyMs: Date.now() - startedAt,
    toolCalls: r.toolCalls.length,
  }
}

interface ModelCandidate {
  baseUrl: string
  apiKey: string
  model: string
}

/**
 * 唯一的出站实现。
 *
 * 出站路径按环境分流（§4.2）：PC 走 Tauri 壳，其余走后端 relay。
 * 都不在浏览器里直连厂商域名 —— 那条路对 OpenAI 是必然失败的（无 CORS 头）。
 *
 * 配置了备用模型时，主模型失败（网络/超时/429/5xx/空回复）会按顺序降级；
 * 已开始流式输出时不中途切换，避免用户看到两段拼接的回答。
 */
async function callModel(
  messages: ChatMessage[],
  extra: {
    tools?: unknown[]
    timeoutMs?: number
    minTokens?: number
    stream?: boolean
    onDelta?: (t: string) => void
  },
): Promise<CallResult> {
  const cfg = llmConfig()
  if (!cfg.enabled) return { ok: false, text: '', toolCalls: [], error: '模型未启用' }
  if (!cfg.baseUrl) return { ok: false, text: '', toolCalls: [], error: '未配置模型地址' }
  if (!cfg.model) return { ok: false, text: '', toolCalls: [], error: '未配置模型名' }
  if (!cfg.apiKey && llmNeedsApiKey(cfg.baseUrl)) return { ok: false, text: '', toolCalls: [], error: '未配置 API Key' }
  /*
   * 本次请求的实际预算。
   *
   * 默认取偏好里的 llmTimeoutMs（单次解释用，8000ms 够）；
   * 编排层每一轮**显式**传更大的值——一轮里模型要看 11 个工具 schema、
   * 还要把工具结果（搜索/日志摘要）读进去，和"解释一句话"不是一个量级。
   */
  const budgetMs = Math.max(extra.timeoutMs ?? cfg.timeoutMs, 1000)
  const candidates: ModelCandidate[] = [
    { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, model: cfg.model },
  ]
  if (cfg.fallbackBaseUrl && cfg.fallbackModel && (cfg.fallbackApiKey || !llmNeedsApiKey(cfg.fallbackBaseUrl))) {
    candidates.push({
      baseUrl: cfg.fallbackBaseUrl,
      apiKey: cfg.fallbackApiKey || '',
      model: cfg.fallbackModel,
    })
  }

  let streamedAny = false
  const onDelta = extra.onDelta
    ? (t: string) => {
        streamedAny = true
        extra.onDelta?.(t)
      }
    : undefined
  const startedAt = Date.now()
  let last: CallResult = { ok: false, text: '', toolCalls: [], error: '模型调用失败' }
  let lastFailReason = ''
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]
    const remaining = budgetMs - (Date.now() - startedAt)
    if (remaining <= 200) break
    const isLast = index === candidates.length - 1
    // 有备用模型时给主模型留出切换时间；最后一个候选可用剩余全部预算
    const candidateBudget = isLast
      ? remaining
      : Math.max(800, Math.floor(remaining * 0.65))
    const candidateStartedAt = Date.now()
    const res = await callCandidate(messages, extra, cfg, candidate, candidateBudget, onDelta)
    const latencyMs = Date.now() - candidateStartedAt
    if (res.ok) {
      res.model = candidate.model
      if (index > 0) {
        res.fallback = true
        res.fallbackReason = lastFailReason || '主模型调用失败'
        recordFallback(candidates[0]?.model || '主模型', candidate.model, res.fallbackReason)
      }
      recordModelCall(candidate.model, { ok: true, latencyMs, fallback: index > 0 })
      return res
    }
    last = res
    lastFailReason = res.error || '调用失败'
    recordModelCall(candidate.model, { ok: false, latencyMs, error: lastFailReason })
    // 已经流式吐出正文后不能换模型重放，否则用户会看到两段重复回答
    if (streamedAny) return res
  }
  return last
}

/** 对单个候选模型发起一轮请求；token 预算不足时翻倍重试一次。 */
async function callCandidate(
  messages: ChatMessage[],
  extra: {
    tools?: unknown[]
    timeoutMs?: number
    minTokens?: number
    stream?: boolean
    onDelta?: (t: string) => void
  },
  baseCfg: LlmConfig,
  candidate: ModelCandidate,
  budgetMs: number,
  onDelta?: (t: string) => void,
): Promise<CallResult> {
  const cfg: LlmConfig = {
    ...baseCfg,
    baseUrl: candidate.baseUrl,
    apiKey: candidate.apiKey,
    model: candidate.model,
  }

  /** 发一次完整请求。拆出来是为了 token 不够时能换预算重试。 */
  const attempt = async (maxTokens: number): Promise<CallResult> => {
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages,
      // 推理模型要给足预算，否则全烧在思维链上、正文为空（见 effectiveMaxTokens）
      max_tokens: maxTokens,
      temperature: 0.2,
      // 流式只对"最终回答"有意义；工具轮的 content 通常为空，多一层解析也无害
      stream: extra.stream === true,
    }
    if (extra.tools?.length) {
      body.tools = extra.tools
      // 让模型自己决定调不调工具；不强制（强制会导致它每次都硬调一遍）
      body.tool_choice = 'auto'
    }

    // PC：优先走 Tauri 壳。
    //
    // ★ 但壳可能没有这个 command。实测 0.9.21 的 Rust 侧**根本没有 llm_chat**
    //   （generate_handler! 里没有注册），而且 Cargo.toml 里也没有任何 HTTPS 客户端
    //   （只有 mcp.rs 那个手写的明文 http socket 工具）——所以即便注册了也调不通
    //   https 的厂商端点。因此这里**必须失败即回退到 relay**，否则 PC 上 AI 全不可用。
    //
    //   判断"没这个 command"而不是所有错误都回退：真正的业务错误（401/限流）
    //   回退也没用，还会让排查变模糊。
    const w = window as unknown as Record<string, any>
    if (!extra.stream && isDesktop() && w.__TAURI__?.invoke) {
      try {
        const r = await Promise.race([
          w.__TAURI__.invoke('llm_chat', { baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, body }),
          timeoutReject(budgetMs),
        ])
        return parseReply(r)
      } catch (e) {
        const msg = errText(e)
        const missing = /command.*not found|not allowed|unknown command|llm_chat/i.test(msg)
        if (!missing) return { ok: false, text: '', toolCalls: [], error: msg }
        // 落到下面的 relay 分支
      }
    }

    // Web / TV：后端中转（只转发，不存 key、不参与编排）
    try {
      const r = await apiFetch(`${apiBase()}/api/llm/relay`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(extra.stream ? { Accept: 'text/event-stream' } : {}),
        },
        body: JSON.stringify({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, body }),
        signal: AbortSignal.timeout(budgetMs),
      })
      if (r.status === 404) {
        // ★ 404 有两种来源：旧后端没有 /api/llm/relay，或上游模型接口返回 404
        //   （LlmRelay 原样透传上游状态码）。先读响应体再判断，不能见到 404
        //   就报"后端没有接口"——实测会把模型名写错的人引去升级后端。
        let bodyJson: any = null
        let bodyErr = ''
        try {
          bodyJson = await r.json()
          bodyErr = errorTextFromBody(bodyJson)
        } catch {
          /* body 不是 JSON：按缺失路由兜底 */
        }
        const relayTagged = r.headers?.get?.('X-Meow-Relay') === '1'
        const routeMissing =
          !relayTagged
          && (!bodyJson || (bodyJson?.code === -1 && bodyJson?.msg === 'not found'))
        if (routeMissing) {
          return {
            ok: false, text: '', toolCalls: [],
            error: '后端没有 /api/llm/relay（需要 0.9.18+ 或在 policy 里开启 llmRelay）',
          }
        }
        return {
          ok: false, text: '', toolCalls: [],
          error: `模型接口返回 404${bodyErr ? `：${bodyErr}` : ''}；检查接口地址（一般以 /v1 结尾）和模型名`,
        }
      }
      if (!r.ok) {
        // ★ 不能只看状态码：relay **被关闭** 时后端也返回 403
        //   （LlmRelay.java 的 "llmRelay disabled"），和"上游厂商 401/403"撞车。
        //   只看码会把它报成"密钥无效"，把人引去检查 key——实测踩过。
        //   所以先读 body 的 error 字段，能认出是哪种再给文案。
        let bodyErr = ''
        try {
          const j = await r.json()
          bodyErr = errorTextFromBody(j)
        } catch {
          /* body 不是 JSON：按状态码兜底 */
        }
        if (/relay disabled|llmRelay/i.test(bodyErr)) {
          return {
            ok: false, text: '', toolCalls: [],
            /*
             * 不再让用户去改 policy.json（2026-10-30）：设置页的「启用」开关
             * 现在会自动同步 llmRelay.enabled。还会走到这里，只可能是
             * "开关打开了但同步没成功"（后端不可达 / 老版本不认这个字段）。
             */
            error: '后端拒绝了模型转发。把设置页「AI → 启用」关掉再打开一次即可（它会顺带打开后端开关）；仍不行说明后端版本太旧，需要升级',
          }
        }
        if (/not allowed/i.test(bodyErr)) {
          return { ok: false, text: '', toolCalls: [], error: `后端拒绝了这个模型地址：${bodyErr}` }
        }
        // 后端开启写操作鉴权时，缺少/填错令牌也会回 401。别把它误报成模型密钥无效。
        if (r.status === 401 && /x-meow-token|unauthorized/i.test(bodyErr)) {
          return {
            ok: false, text: '', toolCalls: [],
            error: '后端已开启写操作鉴权：请在「设置 → 写操作令牌」填写与后端一致的令牌后重试',
          }
        }
        const hint =
          r.status === 401 || r.status === 403
            ? `密钥无效或无权访问${bodyErr ? `（${bodyErr}）` : ''}`
            : `中转 HTTP ${r.status}${bodyErr ? `：${bodyErr}` : ''}`
        return { ok: false, text: '', toolCalls: [], error: hint }
      }
      if (extra.stream && r.ok) return parseStream(r, onDelta)
      return parseReply(await r.json())
    } catch (e) {
      return { ok: false, text: '', toolCalls: [], error: errText(e) }
    }
  }

  const baseTokens = Math.max(effectiveMaxTokens(cfg), extra.minTokens ?? 0)
  const first = await attempt(baseTokens)
  /*
   * ★ token 预算被思维链吃干 → 翻倍重试（2026-11-02 实测）。
   *
   * 偏好里 `llmMaxTokens` 默认 **300**，而推理模型（reasoning_tokens
   * 一两百到上千不等）在"11 个工具 schema + 工具结果 + 10 轮历史"的上下文里，经常把 300 全烧在 CoT 上：
   * `finish_reason=length`、content 为空、也没有 tool_calls —— 面板报
   * "分析超时了（模型返回空内容）"，用户完全看不出是预算问题。
   *
   * 判据用 `finish_reason` 而不是模型名：名字不可靠（这个名字不含 r1/
   * reasoner，靠 REASONING_MODEL_RE 永远匹配不到），而 finish_reason
   * 是服务端给的事实。上限 8000，避免把费用打飞。
   */
  if (first.reason === 'empty' && first.finishReason === 'length') {
    const bigger = Math.min(Math.max(baseTokens * 4, 2000), 8000)
    if (bigger > baseTokens) return attempt(bigger)
  }
  return first
}

/**
 * 解析 SSE 流（OpenAI 兼容）。
 *
 * 增量只回调正文；tool_calls 按 index 拼接 fragments（name/arguments 都是分片）。
 * 流的结束以 [DONE] 或连接关闭为准；finish_reason 取最后一个 chunk 的值。
 */
async function parseStream(
  res: Response,
  onDelta?: (t: string) => void,
): Promise<CallResult> {
  const reader = res.body?.getReader()
  if (!reader) return { ok: false, text: '', toolCalls: [], error: '流式响应不可读' }
  const dec = new TextDecoder()
  let buf = ''
  let text = ''
  let finish = ''
  const tools: Record<number, { id: string; name: string; args: string }> = {}
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim()
          if (data && data !== '[DONE]') {
            try {
              const j = JSON.parse(data)
              const ch = j?.choices?.[0]
              const d = ch?.delta || {}
              if (typeof d.content === 'string' && d.content) {
                text += d.content
                onDelta?.(d.content)
              }
              if (Array.isArray(d.tool_calls)) {
                for (const tc of d.tool_calls) {
                  const i = typeof tc.index === 'number' ? tc.index : 0
                  const cur = tools[i] || (tools[i] = { id: '', name: '', args: '' })
                  if (tc.id) cur.id = tc.id
                  if (tc.function?.name) cur.name += tc.function.name
                  if (tc.function?.arguments) cur.args += tc.function.arguments
                }
              }
              if (ch?.finish_reason) finish = String(ch.finish_reason)
            } catch {
              /* 单个坏 chunk 不终止整条流 */
            }
          }
        }
        idx = buf.indexOf('\n')
      }
    }
  } catch (e) {
    if (!text) return { ok: false, text: '', toolCalls: [], error: errText(e) }
  }
  const toolCalls = Object.values(tools)
    .filter((t) => t.name)
    .map((t) => ({
      id: t.id || `call_${Math.random().toString(36).slice(2, 10)}`,
      type: 'function',
      function: { name: t.name, arguments: t.args || '{}' },
    }))
  if (!text && !toolCalls.length) {
    return { ok: false, text: '', toolCalls: [], error: '模型返回空内容', reason: 'empty', finishReason: finish }
  }
  return { ok: true, text: text.trim(), toolCalls, error: '', reason: 'ok', finishReason: finish }
}

/** 解析 OpenAI 兼容响应：正文 + tool_calls */
function parseReply(r: any): CallResult {
  const choice = r?.choices?.[0]
  const msg = choice?.message
  const text = extractText(r)
  const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : []
  const finishReason = String(choice?.finish_reason || '')
  if (!text && !toolCalls.length) {
    return {
      ok: false, text: '', toolCalls: [],
      error: '模型返回空内容',
      reason: 'empty',
      finishReason,
    }
  }
  return { ok: true, text, toolCalls, error: '', reason: 'ok', finishReason }
}

function extractText(r: any): string {
  // OpenAI 兼容：choices[0].message.content
  const c = r?.choices?.[0]?.message?.content
  if (typeof c === 'string') return c.trim()
  // 有些兼容实现直接给 text
  if (typeof r?.text === 'string') return r.text.trim()
  return ''
}

function cleanErrorText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, 240)
}

/**
 * 从错误响应体取可读文案。
 *
 * OpenAI 兼容的错误是 `{error:{message:"..."}}`，旧代码 `String(j.error)` 会变成
 * `[object Object]`；本端中继的 `{error:"..."}` 和未知路由的 `{code:-1,msg:"..."}`
 * 也要能读出来。
 */
function errorTextFromBody(j: any): string {
  const top = j || {}
  const e = top.error
  if (typeof e === 'string') return cleanErrorText(e)
  if (e && typeof e === 'object') {
    for (const k of ['message', 'msg', 'detail']) {
      const text = cleanErrorText(e[k])
      if (text) return text
    }
  }
  for (const k of ['msg', 'message', 'detail']) {
    const text = cleanErrorText(top[k])
    if (text) return text
  }
  return ''
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.name === 'AbortError' ? '模型请求超时' : e.message
  return String(e)
}

function timeoutReject(ms: number): Promise<never> {
  return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))
}

// ---------------------------------------------------------------- 系统提示词

/**
 * 系统提示词必须自带 domain（§4.8）。
 *
 * 通用模型不知道 "m3u8 相对路径改写"、"parse=1"、"SSRF 防线" 这些概念，
 * 不写进去它只会给"检查网络"这类废话。
 */
export const SYSTEM_PROMPT = `你是「猫窝 Meow」影视客户端的看片助理，现在在解释一次播放失败。它聚合第三方影视源，通过 HLS 播放。

## 你的任务
用户给出一段播放失败的诊断证据，你用 1–3 句中文说明**为什么**，以及**用户下一步该做什么**。
不要说"建议检查网络连接"这类废话——证据里已经说明是哪一层出的问题。

## 说话方式
直接、具体，像熟悉片子的朋友。有判断就给判断，别把结论推回给用户。
片源里查不到的信息（评分、上映日期）就说查不到，不要推荐外部网站。
不卖萌、不用表情、不自称"喵"。

## 领域知识（判断依据，不要向用户复述这些名词）
- 源站常把失效视频换成占位页/占位图：清单请求 HTTP 200，但内容不是 m3u8 → manifestParsingError
- 403/401 多为防盗链，需要 Referer；应用会自动补，补了仍失败就是源的问题
- 分片 404 且与清单同主机：可能是后端清单改写异常（这是应用缺陷，要报给我们）
- MKV/HEVC 在浏览器里解不了：hls 无网络错误但 video.error.code=4 → 需要转码
- parse=1：源返回的地址需要第三方解析器，当前客户端未接入
- readyState>=3 但弹幕 0 条：视频正常，只是弹幕源没取到

## 输出要求
- 只输出**一段连续的中文**，2–3 句。不要 JSON、不要 Markdown、不要编号、不要列点、不要加粗
- 第一句说原因，第二句说下一步做什么
- 证据不足以判断时，直说"证据不足"并指出还缺什么信息
- 不要提"模型"、"我"、"诊断流程"
- **不要推荐外部工具或网站**（不要提 HandBrake / CloudConvert / ffmpeg 命令）。
  客户端自己就能转码，用户只需要点一下
- 不要复述领域知识里的英文名词（manifestParsingError 之类），说人话

## 反例（这些都不合格）
- "建议检查网络连接" —— 证据已指明是哪一层，这句是废话
- "1. 确认视频格式 2. 转码视频..." —— 不允许列点
- "可以使用 HandBrake 转码" —— 客户端自带转码，别推外部工具`

/**
 * 推理模型（deepseek-r1 / qwen3-thinking 这类）的 token 预算。
 *
 * ★ 实测踩过：`deepseek-r1:14b` 在 max_tokens=300 时，**全部预算烧在思维链上**，
 *   `finish_reason=length` 而 `content` 是空字符串；调到 900 也一样。
 *   用户看到的是"AI 没反应"。这类模型需要 2000+ 才留得下正文。
 *
 * 判据放在模型名里而不是加一个配置项：用户填模型名时已经表达了意图，
 * 再让他多填一个"这是不是推理模型"只会填错。
 */
const REASONING_MODEL_RE = /(^|[/:-])(r1|qwq|reasoner|thinking|o1|o3)([-:]|$)/i

export function isReasoningModel(model: string): boolean {
  return REASONING_MODEL_RE.test(model || '')
}

/** 实际发给模型的 max_tokens：推理模型给足预算，否则正文会是空的。 */
export function effectiveMaxTokens(cfg: LlmConfig): number {
  if (isReasoningModel(cfg.model)) return Math.max(cfg.maxTokens, 3000)
  return cfg.maxTokens
}

/** 把诊断结果压成给模型看的用户消息（只给结构化事实，不给结论，让模型自己归纳） */
export function buildUserMessage(d: Diagnosis, question?: string): string {
  const lines: string[] = []
  if (d.cause) {
    lines.push(`规则层判定：${d.cause.code}（置信度 ${d.cause.confidence}，严重度 ${d.cause.severity}）`)
  } else {
    lines.push('规则层判定：未命中已知故障特征')
  }
  if (d.evidence.length) {
    lines.push('证据：')
    for (const e of d.evidence.slice(0, 10)) lines.push(`- [${e.kind}] ${e.detail}`)
  }
  if (d.suggestion?.text) lines.push(`当前建议：${d.suggestion.text}`)
  if (question) lines.push(`\n用户原话：${question}`)
  return lines.join('\n')
}

/**
 * 给诊断补一句人话解释。
 *
 * ★ 失败时返回 null 而**不是抛错**：explanation 为空只表示少了一句解释，
 *   诊断结论（规则层）照常展示。用户不该看到"你没配模型所以只有半套功能"。
 */
const EXPLAIN_CACHE_KEY = 'meow.llm.explain.v1'
const EXPLAIN_TTL_MS = 7 * 24 * 3600 * 1000
const EXPLAIN_MAX = 50

/**
 * 解释缓存的 key：**只由 cause + 证据种类组成**，不含片名/URL/源名。
 *
 * 同一类故障（例如"分片 403"）的解释可以复用；带上片名就会命中率极低，
 * 还会把用户在看什么写进 localStorage 的缓存键里。
 */
function explainKey(d: Diagnosis): string {
  const c = d.cause
    ? `${d.cause.code}|${d.cause.severity}|${d.cause.confidence}`
    : 'none'
  const kinds = Array.from(new Set((d.evidence || []).map((e) => e.kind))).sort().join(',')
  return `${c}|${kinds}`
}

function readExplain(key: string): string | null {
  try {
    const raw = localStorage.getItem(EXPLAIN_CACHE_KEY)
    if (!raw) return null
    const list = JSON.parse(raw) as Array<{ k: string; t: number; x: string }>
    if (!Array.isArray(list)) return null
    const hit = list.find((e) => e && e.k === key && Date.now() - e.t < EXPLAIN_TTL_MS)
    return hit && typeof hit.x === 'string' && hit.x ? hit.x : null
  } catch {
    return null
  }
}

function writeExplain(key: string, text: string): void {
  try {
    const raw = localStorage.getItem(EXPLAIN_CACHE_KEY)
    const list = raw ? (JSON.parse(raw) as Array<{ k: string; t: number; x: string }>) : []
    const kept = (Array.isArray(list) ? list : []).filter(
      (e) => e && typeof e.k === 'string' && Date.now() - e.t < EXPLAIN_TTL_MS && e.k !== key,
    )
    kept.push({ k: key, t: Date.now(), x: text.slice(0, 1200) })
    // 只留最近 50 条：解释很短，但 localStorage 不是无底洞
    localStorage.setItem(EXPLAIN_CACHE_KEY, JSON.stringify(kept.slice(-EXPLAIN_MAX)))
  } catch {
    /* 缓存失败不影响回答 */
  }
}

/**
 * 诊断解释：先读本地缓存（同 cause+证据种类，7 天），未命中再调模型。
 *
 * 为什么值得缓存：同一类失败（换源后仍是 403）用户会连问几次，
 * 每次 1–3 秒 + token；而解释与"哪部片"无关，缓存命中率很高。
 * 追问（question 非空）不缓存——那是针对具体上下文的。
 */
export async function explainDiagnosis(
  d: Diagnosis,
  question?: string,
): Promise<string | null> {
  if (!llmReady()) return null
  const key = question ? '' : explainKey(d)
  if (key) {
    const hit = readExplain(key)
    if (hit) return hit
  }
  const r = await chat([
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: buildUserMessage(d, question) },
  ])
  if (r.ok && key) writeExplain(key, r.text)
  return r.ok ? r.text : null
}

/**
 * 自由问答（悬浮面板里用户自己提问）。
 *
 * 与 explainDiagnosis 的区别：这里把工具清单也告诉模型，让它知道能查什么；
 * 但**不在这里做工具编排**——编排留到二期（§4.6 的五条硬约束还没实现）。
 */
export async function askWithContext(
  question: string,
  context: unknown,
): Promise<{ ok: boolean; text: string }> {
  const r = await chat([
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: `当前状态（JSON）：\n${JSON.stringify(context).slice(0, 3000)}\n\n用户问题：${question}`,
    },
  ])
  return r.ok ? { ok: true, text: r.text } : { ok: false, text: r.error }
}
