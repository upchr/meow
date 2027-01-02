import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 网盘扫码登录（PC/Web）的三个硬契约。
 *
 * 这套功能最容易被"下一轮重构"悄悄改坏，而 typecheck / 普通单测都发现不了：
 *  1. 路由必须写成显式 equals，且排在 `/api/{site}/{action}` 分派之前，
 *     否则 `/api/pan/qrcode` 会被当成 site=pan 去加载类；
 *  2. play 分支必须调 `ensureInjected()`，否则扫码成功但 jar 仍"未登录"；
 *  3. 播放页必须在 r.msg 里认出「未登录」并弹层，否则用户只会看到错误页。
 */
const SRC = join(__dirname, '..', 'src')
const REPO = join(SRC, '..', '..', '..', '..')
const API = join(REPO, 'server', 'host', 'src', 'shared', 'ApiServer.java')
const PAN_ROUTES = join(REPO, 'server', 'host', 'src', 'shared', 'routes', 'PanRoutes.java')
const IOS_WEBVIEW = join(REPO, 'client', 'apps', 'ios', 'Meow', 'WebView.swift')
const PLAY = join(SRC, 'views', 'PlayView.vue')
const SETTINGS = join(SRC, 'views', 'SettingsView.vue')
const DIALOG = join(SRC, 'components', 'common', 'PanLoginDialog.vue')

function read(p: string): string {
  return readFileSync(p, 'utf8')
}

describe('网盘扫码登录：后端路由与注入', () => {
  it('四条 /api/pan/* 路由在显式表里，且排在 webdav 之前（站点分派更后）', () => {
    const src = read(API)
    const idx = (s: string) => src.indexOf(s)
    const qr = idx('"/api/pan/qrcode".equals(path)')
    const poll = idx('"/api/pan/qrcode/poll".equals(path)')
    const cookie = idx('"/api/pan/cookie".equals(path)')
    const status = idx('"/api/pan/status".equals(path)')
    for (const [n, v] of [['qrcode', qr], ['poll', poll], ['cookie', cookie], ['status', status]] as const) {
      expect(v, `缺少显式路由 ${n}`).toBeGreaterThan(-1)
    }
    // webdav 是已知位于站点分派之前的锚点；/api/pan 必须在它之前，
    // 否则会被 /api/{site}/{action} 兜底吃掉（AGENTS §4.3）。
    expect(qr).toBeLessThan(idx('"/api/webdav".equals(path)'))
    expect(cookie).toBeLessThan(idx('"/api/webdav".equals(path)'))
    for (const p of ['"/api/pan/sms/send".equals(path)', '"/api/pan/sms/verify".equals(path)']) {
      expect(idx(p), `缺少显式路由 ${p}`).toBeGreaterThan(-1)
      expect(idx(p), `路由 ${p} 必须在 webdav 之前`).toBeLessThan(idx('"/api/webdav".equals(path)'))
    }
  })

  it('play 分支在调用 playerContent 之前注入 cookie', () => {
    const src = read(API)
    const play = src.indexOf('case "play": {')
    const inject = src.indexOf('routes.PanRoutes.ensureInjected();', play)
    const call = src.indexOf('"playerContent"', play)
    expect(play).toBeGreaterThan(-1)
    expect(inject, 'play 分支缺少 ensureInjected').toBeGreaterThan(play)
    expect(inject).toBeLessThan(call)
  })

  it('二维码成功结果幂等保留、并发轮询串行化（iOS 回前台补 poll 不丢登录）', () => {
    const src = read(PAN_ROUTES)
    expect(src).toContain('volatile boolean success;')
    expect(src).toContain('if (session.success)')
    expect(src).toContain('synchronized (session)')
    expect(src).toContain('session.success = true')
    // 成功后不再立刻删会话，否则响应丢失后的重试会看到「二维码已失效」
    expect(src).not.toContain('session.success = true;\n                            QR_SESSIONS.remove(token);')
  })
})

describe('网盘扫码登录：前端弹层与播放页联动', () => {
  it('播放页识别「未登录」并打开弹层，成功后重试当前线路', () => {
    const src = read(PLAY)
    expect(src).toContain('maybeOpenPanLogin(r.msg')
    expect(src).toContain('PanLoginDialog')
    expect(src).toContain("if (!/未登录/.test(msg)) return")
    // TV 壳有 jar 原生弹窗，不能再弹 Web 弹层（双弹）
    expect(src).toContain('if (isTvShell()) return')
    expect(src).toContain('void load()')
  })

  it('弹层自己取二维码并轮询，不把二维码逻辑散在页面里', () => {
    const src = read(DIALOG)
    expect(src).toContain('createPanQr')
    expect(src).toContain('createPanQr(site, currentShell())')
    expect(src).toContain('pollPanQr')
    // 轮询间隔必须 < 服务端 5 分钟有效期，且不能每帧都打
    expect(src).toMatch(/QR_POLL_INTERVAL_MS\s*=\s*1500/)
    // 串行 setTimeout 链 + 单次请求超时：旧的 setInterval + polling 锁在 iOS 切后台后
    // 一旦在飞请求悬挂就会永久停轮询（回前台不触发登录）。
    expect(src).toContain('schedulePoll(epoch)')
    expect(src).toContain('AbortController')
    expect(src).not.toContain('if (polling || myEpoch !== pollEpoch) return')
  })

  it('扫码轮询在 iOS 回前台会立即补 poll，且能识别墙上时间过期', () => {
    const src = read(DIALOG)
    for (const ev of ['visibilitychange', 'meow:ios-active', 'pageshow']) {
      expect(src).toContain(ev)
    }
    expect(src).toContain('qrDeadlineAt')
    expect(src).toContain('QR_RESUME_KICK_GAP_MS')
    // 原生 scenePhase == .active 的唤醒必须落到当前存活的 WKWebView
    const swift = read(IOS_WEBVIEW)
    expect(swift).toContain('WebViewRegistry.view = wv')
    expect(swift).toContain('WebViewRegistry.view = webView')
  })

  it('设置页入口全端显示（TV 也从设置管理全局账号），并挂载同一个弹层', () => {
    const src = read(SETTINGS)
    expect(src).toContain('panLoginSupported')
    expect(src).toContain('const panLoginSupported = true')
    expect(src).toContain('PanLoginDialog')
    // 入口文案是盘无关的「登录网盘」：弹层里再按盘切扫码/Cookie/Token/账号密码
    expect(src).toContain('登录网盘')
    expect(src).toContain('fetchPanStatus')
  })
})

/*
 * 多网盘弹层的渲染契约（真挂载，不是读源码字符串）。
 *
 * 为什么必须挂载：这一层最容易出的错是"列表渲染了但切盘没接上"，
 * 或者"某种 kind 落到空白面板"。只 grep 源码发现不了。
 */
// vi.mock 的工厂会被提升到文件顶部，引用普通 const 会踩 TDZ，必须用 vi.hoisted
const STATUS = vi.hoisted(() => ({
  ok: true,
  sites: [
    { id: 'quark', name: '夸克网盘', kind: 'qr', hint: '扫码或粘贴 Cookie', loggedIn: true },
    { id: 'baidu', name: '百度网盘', kind: 'cookie', hint: '粘贴 BDUSS', loggedIn: false },
    { id: 'cloud123', name: '123 云盘', kind: 'password', hint: '手机号 + 密码', loggedIn: false },
    { id: 'cloud189', name: '天翼云盘', kind: 'unsupported', hint: '要图形验证码', loggedIn: false },
  ],
}))

/*
 * 不打桩 '@/api/pan' 这个模块：组件里是按别名声明的，模块 mock 与别名解析
 * 对不上时会静默失效（列表一片空白，看起来像组件写错）。直接桩 fetch 更贴近
 * 真实调用链——api/pan.ts 本来就是薄薄一层 fetch。
 */
function stubPanApi(): string[] {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    const json = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })
    if (url.includes('/api/pan/status')) return json(STATUS)
    if (url.includes('/api/pan/qrcode/poll')) return json({ ok: true, state: 'pending' })
    if (url.includes('/api/pan/qrcode'))
      return json({ ok: true, site: 'quark', token: 'tk', qr: 'https://x', tip: '用夸克扫' })
    if (url.includes('/api/pan/paste/start'))
      return json({
        ok: true,
        token: 'ptk',
        url: 'http://192.168.1.10:45678/p/ptk',
        site: 'baidu',
        expiresIn: 240,
      })
    if (url.includes('/api/pan/paste/status')) return json({ ok: true, state: 'pending' })
    return json({ ok: true })
  }) as unknown as typeof fetch
  return calls
}

describe('网盘登录弹层：多网盘渲染与切换', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default

  /*
   * 弹层内部是 Teleport to body（避免被顶栏盖住），所以断言必须读 document.body，
   * 不能读 wrapper.text()——那里永远只有注释节点，看起来像"渲染失败"。
   */
  async function openAt(site?: string) {
    stubPanApi()
    const w = mount(Dialog, { props: { open: true, site } })
    // 等一轮 fetchPanStatus 落定（列表来自 /api/pan/status）
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    return w
  }

  it('列出后端给的全部网盘，并标出已登录', async () => {
    const w = await openAt('baidu')
    const text = document.body.textContent || ''
    for (const s of STATUS.sites) expect(text).toContain(s.name)
    expect(text).toContain('已登录') // 夸克那条
    w.unmount()
  })

  it('TV 方向键：左侧网盘栏和右侧登录区分别标成左右列', async () => {
    const w = await openAt('quark')
    const left = document.querySelector<HTMLElement>('[data-tv-col="left"]')
    const right = document.querySelector<HTMLElement>('[data-tv-col="right"]')
    expect(left?.textContent).toContain('选择网盘')
    expect(left?.querySelectorAll('button').length).toBeGreaterThan(0)
    expect(right?.querySelectorAll('button, textarea').length).toBeGreaterThan(0)
    w.unmount()
  })

  it('按调用方指定的网盘打开（播放页从报错里认出来的那个）', async () => {
    const w = await openAt('cloud123')
    // 123 是账号密码型：应该有手机号和密码输入框
    expect(document.querySelector('input[type="tel"]')).not.toBeNull()
    expect(document.querySelector('input[type="password"]')).not.toBeNull()
    w.unmount()
  })

  it('不支持的类型给出可读说明，不留空白面板', async () => {
    const w = await openAt('cloud189')
    expect(document.body.textContent || '').toContain('本端登录做不了')
    w.unmount()
  })

  it('Cookie/Token 型是粘贴框，夸克额外提供扫码与粘贴 Cookie 互切', async () => {
    const cookieW = await openAt('baidu')
    expect(document.querySelector('textarea')).not.toBeNull()
    // Cookie/Token 方式同时给出手机扫码粘贴页入口
    expect(document.body.textContent || '').toContain('手机扫码粘贴')
    expect(document.body.textContent || '').toContain('http://192.168.1.10:45678/p/ptk')
    cookieW.unmount()

    const qrW = await openAt('quark')
    const before = document.body.textContent || ''
    expect(before).toContain('粘贴 Cookie')
    expect(document.querySelector('textarea')).toBeNull()
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('粘贴 Cookie'),
    ) as HTMLButtonElement
    btn.click()
    await new Promise((r) => setTimeout(r, 10))
    await qrW.vm.$nextTick()
    expect(document.querySelector('textarea')).not.toBeNull()
    expect(document.body.textContent || '').toContain('手机扫码粘贴')
    qrW.unmount()
  })

  it('手机扫码粘贴只在大屏/横屏显示；竖屏移动端 TV / iOS 隐藏且不启动粘贴会话', async () => {
    const { refreshShellIdentity } = await import('../src/compat/deviceProfile')
    const win = window as unknown as { meowTv?: unknown; meowIos?: unknown }
    const setViewport = (w: number, h: number, shell?: 'tv' | 'ios') => {
      delete win.meowTv
      delete win.meowIos
      if (shell === 'tv') win.meowTv = { platform: 'android' }
      if (shell === 'ios') win.meowIos = { platform: 'ios' }
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: w })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: h })
      refreshShellIdentity()
    }
    const restore = () => {
      delete win.meowTv
      delete win.meowIos
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
      refreshShellIdentity()
    }
    try {
      for (const [name, w, h, shell] of [
        ['iOS 竖屏', 390, 844, 'ios'],
        ['iOS 平板横屏', 1180, 820, 'ios'],
        ['竖屏 TV 壳', 1080, 1920, 'tv'],
        ['手机横屏', 844, 390, 'ios'],
      ] as const) {
        setViewport(w, h, shell)
        const calls = stubPanApi()
        const dlg = mount(Dialog, { props: { open: true, site: 'baidu' } })
        await new Promise((r) => setTimeout(r, 20))
        await dlg.vm.$nextTick()
        expect(document.body.textContent || '', name).not.toContain('手机扫码粘贴')
        expect(document.querySelector('textarea'), `${name} 仍可直接粘贴`).not.toBeNull()
        expect(calls.some((u) => u.includes('/api/pan/paste/start')), `${name} 不应启动粘贴页`).toBe(false)
        dlg.unmount()
        document.body.innerHTML = ''
      }
      for (const [name, w, h, shell] of [
        ['TV 大屏横屏', 1920, 1080, 'tv'],
        ['PC 横屏', 1440, 900, undefined],
      ] as const) {
        setViewport(w, h, shell)
        const calls = stubPanApi()
        const dlg = mount(Dialog, { props: { open: true, site: 'baidu' } })
        await new Promise((r) => setTimeout(r, 20))
        await dlg.vm.$nextTick()
        expect(document.body.textContent || '', name).toContain('手机扫码粘贴')
        expect(document.body.textContent || '', name).toContain('http://192.168.1.10:45678/p/ptk')
        expect(calls.some((u) => u.includes('/api/pan/paste/start')), name).toBe(true)
        dlg.unmount()
        document.body.innerHTML = ''
      }
    } finally {
      restore()
      document.body.innerHTML = ''
    }
  })

  it('弹层打开时从大屏横屏转成竖屏移动端，会隐藏粘贴页并取消后端会话', async () => {
    const { refreshShellIdentity } = await import('../src/compat/deviceProfile')
    const win = window as unknown as { meowIos?: unknown }
    try {
      delete win.meowIos
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
      refreshShellIdentity()
      const calls = stubPanApi()
      const w = mount(Dialog, { props: { open: true, site: 'baidu' } })
      await new Promise((r) => setTimeout(r, 20))
      await w.vm.$nextTick()
      expect(document.body.textContent || '').toContain('手机扫码粘贴')
      expect(calls.some((u) => u.includes('/api/pan/paste/start'))).toBe(true)

      win.meowIos = { platform: 'ios' }
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
      refreshShellIdentity()
      window.dispatchEvent(new Event('resize'))
      await new Promise((r) => setTimeout(r, 220))
      await w.vm.$nextTick()
      expect(document.body.textContent || '').not.toContain('手机扫码粘贴')
      expect(calls.some((u) => u.includes('/api/pan/paste/cancel'))).toBe(true)
      w.unmount()
    } finally {
      delete win.meowIos
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
      refreshShellIdentity()
      document.body.innerHTML = ''
    }
  })

  it('粘贴页二维码请求在飞时转成竖屏移动端，旧响应会被回收且不重新显示', async () => {
    const { refreshShellIdentity } = await import('../src/compat/deviceProfile')
    const win = window as unknown as { meowIos?: unknown }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let resolveStart: ((v: any) => void) | null = null
    const calls: string[] = []
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) return json(STATUS)
      if (url.includes('/api/pan/paste/start')) {
        return await new Promise((resolve) => {
          resolveStart = () => resolve(json({ ok: true, token: 'ptk-late', url: 'http://192.168.1.10:45678/p/ptk-late', site: 'baidu', expiresIn: 240 }))
        })
      }
      if (url.includes('/api/pan/paste/status')) return json({ ok: true, state: 'pending' })
      return json({ ok: true })
    }) as unknown as typeof fetch)
    try {
      delete win.meowIos
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
      refreshShellIdentity()
      const w = mount(Dialog, { props: { open: true, site: 'baidu' } })
      await new Promise((r) => setTimeout(r, 20))
      expect(resolveStart).not.toBeNull()
      expect(calls.some((u) => u.includes('/api/pan/paste/start'))).toBe(true)

      win.meowIos = { platform: 'ios' }
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
      refreshShellIdentity()
      window.dispatchEvent(new Event('resize'))
      await new Promise((r) => setTimeout(r, 220))

      resolveStart!(null)
      await new Promise((r) => setTimeout(r, 20))
      await w.vm.$nextTick()
      expect(calls.some((u) => u.includes('/api/pan/paste/cancel'))).toBe(true)
      expect(calls.some((u) => u.includes('/api/pan/paste/status'))).toBe(false)
      expect(document.body.textContent || '').not.toContain('手机扫码粘贴')
      expect(document.body.textContent || '').not.toContain('ptk-late')
      w.unmount()
    } finally {
      delete win.meowIos
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
      refreshShellIdentity()
      document.body.innerHTML = ''
    }
  })

  it('已登录网盘显示退出登录，二次确认后调用 DELETE 并刷新状态', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) return json(STATUS)
      if (url.includes('/api/pan/qrcode/poll')) return json({ ok: true, state: 'pending' })
      if (url.includes('/api/pan/qrcode')) {
        return json({ ok: true, site: 'quark', token: 'tk', qr: 'https://x', tip: '用夸克扫' })
      }
      if (url.includes('/api/pan/cookie')) return json({ ok: true })
      return json({ ok: true })
    }) as unknown as typeof fetch
    const w = mount(Dialog, { props: { open: true, site: 'quark' } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const findBtn = () =>
      Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent || '').includes('退出登录') || (b.textContent || '').includes('再点一次确认退出'),
      ) as HTMLButtonElement | undefined
    const btn = findBtn()
    expect(btn?.textContent || '').toContain('退出登录')
    btn!.click()
    await w.vm.$nextTick()
    expect(findBtn()?.textContent || '').toContain('再点一次确认退出')
    findBtn()!.click()
    await new Promise((r) => setTimeout(r, 20))
    expect(calls.some((c) => c.startsWith('DELETE ') && c.includes('/api/pan/cookie'))).toBe(true)
    w.unmount()
  })
})

/*
 * 多登录方式与新扫码状态的渲染契约：methods 优先于旧 kind；百度二维码是
 * data:image 图片而不是文本；后端报 scanned 时提示用户去手机确认。
 */
const STATUS_MULTI = vi.hoisted(() => ({
  ok: true,
  sites: [
    { id: 'baidu', name: '百度网盘', kind: 'qr', methods: ['qr', 'cookie', 'token'], hint: '扫码或 Cookie', loggedIn: false },
    { id: 'cloud123', name: '123 云盘', kind: 'qr', methods: ['qr', 'password', 'token'], hint: '扫码 / 密码 / Token', loggedIn: false },
    { id: 'ali', name: '阿里云盘', kind: 'token', methods: ['token'], hint: '粘贴 Token', loggedIn: false },
    { id: 'quark', name: '夸克网盘', kind: 'qr', methods: ['qr', 'cookie', 'token'], hint: '扫码或 Cookie', loggedIn: false },
  ],
}))

function stubFetchMulti(pollState = 'pending', pollMsg = ''): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    const json = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })
    if (url.includes('/api/pan/status')) return json(STATUS_MULTI)
    if (url.includes('/api/pan/qrcode/poll')) return json({ ok: true, state: pollState, msg: pollMsg })
    if (url.includes('/api/pan/qrcode')) {
      return json({
        ok: true,
        site: url.includes('baidu') ? 'baidu' : 'cloud123',
        token: 'tk2',
        qr: 'data:image/png;base64,iVBORw0KGgo=',
        qrType: 'image',
        tip: '用手机扫',
      })
    }
    return json({ ok: true })
  }) as unknown as typeof fetch
}

describe('网盘登录弹层：多方式切换与扫码状态', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default

  async function openWith(site: string, pollState = 'pending', pollMsg = '') {
    stubFetchMulti(pollState, pollMsg)
    const w = mount(Dialog, { props: { open: true, site } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    return w
  }

  it('123 按 methods 显示四个方式并能切到账号密码', async () => {
    const w = await openWith('cloud123')
    const tabs = Array.from(document.querySelectorAll('button')).map((b) => b.textContent || '')
    expect(tabs.some((t) => t.includes('扫码登录'))).toBe(true)
    expect(tabs.some((t) => t.includes('账号密码'))).toBe(true)
    expect(tabs.some((t) => t.includes('粘贴 Token'))).toBe(true)
    expect(tabs.some((t) => t.trim() === 'OpenList Token')).toBe(true)
    expect(document.querySelector('img[alt="登录二维码"]')).not.toBeNull()
    const pwd = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('账号密码'),
    ) as HTMLButtonElement
    pwd.click()
    await w.vm.$nextTick()
    expect(document.querySelector('input[type="tel"]')).not.toBeNull()
    expect(document.querySelector('input[type="password"]')).not.toBeNull()
    w.unmount()
  })

  it('百度提供 OpenList Token 入口并提示粘贴完整 JSON', async () => {
    const w = await openWith('baidu')
    const tabs = Array.from(document.querySelectorAll('button')).map((b) => b.textContent || '')
    expect(tabs.some((t) => t.trim() === 'OpenList Token')).toBe(true)
    const tokenTab = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').trim() === 'OpenList Token',
    ) as HTMLButtonElement
    tokenTab.click()
    await w.vm.$nextTick()
    expect(document.querySelector('textarea')?.getAttribute('placeholder')).toContain('refresh_token')
    expect(document.body.textContent || '').toContain('OpenList Token 获取页')
    w.unmount()
  })

  it('各网盘同一登录形态的称呼、占位和指南一致', async () => {
    const w = await openWith('ali')
    const aliTabs = Array.from(document.querySelectorAll('button')).map((b) => (b.textContent || '').trim()).filter(Boolean)
    expect(aliTabs).toContain('粘贴 Token')
    expect(aliTabs).toContain('OpenList Token')
    expect(aliTabs).not.toContain('扫码登录')
    expect(aliTabs).not.toContain('粘贴 Cookie')
    const aliOpen = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').trim() === 'OpenList Token',
    ) as HTMLButtonElement
    aliOpen.click()
    await w.vm.$nextTick()
    const aliPlaceholder = document.querySelector('textarea')?.getAttribute('placeholder')
    const aliText = document.body.textContent || ''
    expect(aliPlaceholder).toBe('{"access_token":"...","refresh_token":"..."}')
    expect(aliText).toContain('获取 OpenList Token：')
    expect(aliText).toContain('风险自负，猫窝不承担相关责任')
    expect(aliText).not.toContain('含刷新令牌：片库访问时')
    expect(aliText).not.toContain('仅下载直链')
    w.unmount()

    const q = await openWith('quark')
    const quarkTabs = Array.from(document.querySelectorAll('button')).map((b) => (b.textContent || '').trim())
    expect(quarkTabs).toContain('扫码登录')
    expect(quarkTabs).toContain('粘贴 Cookie')
    expect(quarkTabs).toContain('OpenList Token')
    expect(quarkTabs).not.toContain('粘贴 Token')
    const qOpen = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').trim() === 'OpenList Token',
    ) as HTMLButtonElement
    qOpen.click()
    await q.vm.$nextTick()
    expect(document.querySelector('textarea')?.getAttribute('placeholder')).toBe(aliPlaceholder)
    const quarkOpenText = document.body.textContent || ''
    expect(quarkOpenText).toContain('获取 OpenList Token：')
    expect(quarkOpenText).toContain('仅下载直链')
    expect(quarkOpenText).toContain('0.1~0.2MB/s')
    q.unmount()
  })

  it('百度二维码用 img 渲染 data URL，scanned 时提示手机确认', async () => {
    const w = await openWith('baidu', 'scanned')
    const img = document.querySelector('img[alt="登录二维码"]') as HTMLImageElement | null
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toContain('data:image/png;base64,')
    await new Promise((r) => setTimeout(r, 1600))
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('已扫码，请在手机上确认登录')
    w.unmount()
  })

  it('扫码上游异常时展示后端原因并停止轮询', async () => {
    const w = await openWith('uc', 'error', 'UC 扫码服务异常，请重新获取二维码')
    await new Promise((r) => setTimeout(r, 1600))
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('UC 扫码服务异常，请重新获取二维码')
    expect(document.body.textContent || '').not.toContain('剩余 3:')
    w.unmount()
  })
})

describe('网盘登录弹层：真正的 Token 刷新按钮', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default

  it('仅 canRefresh 的网盘显示刷新令牌，点击调用 /api/pan/refresh 并回显结果', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method || 'GET'} ${url}`)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) {
        return json({
          ok: true,
          sites: [
            {
              id: 'quark',
              name: '夸克网盘',
              kind: 'qr',
              methods: ['qr', 'cookie'],
              hint: '扫码',
              loggedIn: true,
              hasRefreshToken: false,
              canRefresh: false,
            },
            {
              id: 'xunlei',
              name: '迅雷网盘',
              kind: 'token',
              methods: ['token'],
              hint: 'Token',
              loggedIn: true,
              hasRefreshToken: true,
              canRefresh: true,
            },
          ],
        })
      }
      if (url.includes('/api/pan/refresh')) return json({ ok: true, refreshed: true, msg: 'Token 已刷新' })
      return json({ ok: true })
    }) as unknown as typeof fetch

    // 夸克是 Cookie 登录，不能出现刷新令牌按钮
    const q = mount(Dialog, { props: { open: true, site: 'quark' } })
    await new Promise((r) => setTimeout(r, 20))
    await q.vm.$nextTick()
    expect(document.body.textContent || '').not.toContain('刷新令牌')
    q.unmount()

    const w = mount(Dialog, { props: { open: true, site: 'xunlei' } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('刷新令牌'),
    ) as HTMLButtonElement | undefined
    expect(btn).toBeTruthy()
    btn!.click()
    await new Promise((r) => setTimeout(r, 30))
    await w.vm.$nextTick()
    expect(calls.some((c) => c.startsWith('POST ') && c.includes('/api/pan/refresh'))).toBe(true)
    expect(document.body.textContent || '').toContain('Token 已刷新')
    w.unmount()
  })

  it('登录态被标记失效时显示「已失效」并提示重新登录', async () => {
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL) => {
      const url = String(input)
      const json = (body: unknown) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      })
      if (url.includes('/api/pan/status')) {
        return json({
          ok: true,
          sites: [
            {
              id: 'baidu',
              name: '百度网盘',
              kind: 'qr',
              methods: ['qr', 'cookie'],
              hint: '扫码',
              loggedIn: true,
              hasRefreshToken: false,
              canRefresh: false,
              invalid: true,
              invalidReason: 'Cookie 已失效',
            },
          ],
        })
      }
      return json({ ok: true })
    }) as unknown as typeof fetch)

    const w = mount(Dialog, { props: { open: true, site: 'baidu' } })
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const text = document.body.textContent || ''
    expect(text).toContain('已失效')
    expect(text).toContain('登录已失效：Cookie 已失效')
    expect(text).toContain('请重新登录')
    w.unmount()
  })
})

/* OpenList 同款登录补齐：天翼/移动/迅雷账号密码、139 风控补短信、光鸭短信两段式。 */
const STATUS_ALIGN = vi.hoisted(() => ({
  ok: true,
  sites: [
    { id: 'cloud189', name: '天翼云盘', kind: 'password', methods: ['password', 'cookie'], hint: '账号密码或 Cookie', loggedIn: false },
    { id: 'mobile139', name: '中国移动云盘', kind: 'password', methods: ['password', 'token'], hint: '账号密码或 Authorization', loggedIn: false },
    { id: 'xunlei', name: '迅雷网盘', kind: 'password', methods: ['password', 'token'], hint: '账号密码或 Token', loggedIn: false },
    { id: 'guangya', name: '光鸭网盘', kind: 'sms', methods: ['sms', 'token'], hint: '短信或 Token', loggedIn: false },
  ],
}))

function jsonResp(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

describe('网盘登录弹层：OpenList 同款登录补齐', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default
  const wrappers: Array<{ unmount: () => void }> = []
  function cleanup(): void {
    for (const old of wrappers.splice(0)) {
      try {
        old.unmount()
      } catch {
        /* 已手动卸载 */
      }
    }
    document.body.innerHTML = ''
  }
  afterEach(cleanup)

  async function open(site: string, handler?: (url: string, init?: RequestInit) => unknown) {
    cleanup()
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/pan/status')) return jsonResp(STATUS_ALIGN)
      if (handler) {
        const custom = handler(url, init)
        if (custom) return jsonResp(custom)
      }
      return jsonResp({ ok: true })
    }) as unknown as typeof fetch)
    const w = mount(Dialog, { props: { open: true, site } })
    wrappers.push(w)
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    return w
  }

  function clickButton(label: string): void {
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => (b.textContent || '').trim() === label,
    ) as HTMLButtonElement | undefined
    expect(btn, `找不到按钮：${label}`).toBeTruthy()
    btn!.click()
  }

  it('天翼/迅雷显示账号密码方式与各自占位提示', async () => {
    let w = await open('cloud189')
    expect(document.querySelector('input[type="text"]')?.getAttribute('placeholder')).toContain('天翼账号（手机号 / 邮箱）')
    expect(document.body.textContent || '').toContain('天翼')
    cleanup()

    w = await open('xunlei')
    expect(document.querySelector('input[type="text"]')?.getAttribute('placeholder')).toContain('迅雷账号（手机号 / 邮箱 / 用户名）')
    expect(document.body.textContent || '').toContain('账号密码')
    w.unmount()
    cleanup()
  })

  it('移动 139 触发风控后展示短信验证码输入框，二次提交带上 smsCode', async () => {
    const bodies: string[] = []
    let calls = 0
    const w = await open('mobile139', (url, init) => {
      if (url.includes('/api/pan/login')) {
        calls += 1
        bodies.push(String(init?.body || ''))
        if (calls === 1) {
          return { ok: false, needSms: true, msg: '139 邮箱触发短信验证，验证码已发送，请填写短信验证码后继续登录' }
        }
        return { ok: true }
      }
      return null
    })
    const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[]
    const account = inputs[0]
    const pwd = inputs[1]
    account.value = '13800000000'
    account.dispatchEvent(new Event('input', { bubbles: true }))
    pwd.value = 'secret'
    pwd.dispatchEvent(new Event('input', { bubbles: true }))
    await w.vm.$nextTick()
    clickButton('登录')
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('短信验证码')
    const codeInput = Array.from(document.querySelectorAll('input')).find((i) =>
      (i.getAttribute('placeholder') || '').includes('短信验证码'),
    ) as HTMLInputElement | undefined
    expect(codeInput).toBeTruthy()
    codeInput!.value = '123456'
    codeInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await w.vm.$nextTick()
    clickButton('登录')
    await new Promise((r) => setTimeout(r, 20))
    expect(bodies.length).toBe(2)
    expect(bodies[1]).toContain('"smsCode":"123456"')
    w.unmount()
  })

  it('迅雷触发人机验证自动发短信，应用内输入验证码带 smsFlowId 二次登录', async () => {
    const bodies: string[] = []
    let calls = 0
    const w = await open('xunlei', (url, init) => {
      if (url.includes('/api/pan/login')) {
        calls += 1
        bodies.push(String(init?.body || ''))
        if (calls === 1) {
          return {
            ok: false,
            needSms: true,
            smsFlowId: 'flow-abc',
            maskedPhone: '187****0189',
            msg: '短信验证码已发送到 187****0189，请填写 6 位验证码后登录',
          }
        }
        return { ok: true }
      }
      return null
    })
    const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[]
    const account = inputs[0]
    const pwd = inputs[1]
    account.value = '13800138000'
    account.dispatchEvent(new Event('input', { bubbles: true }))
    pwd.value = 'secret'
    pwd.dispatchEvent(new Event('input', { bubbles: true }))
    await w.vm.$nextTick()
    clickButton('登录')
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    const text = document.body.textContent || ''
    expect(text).toContain('187****0189')
    expect(text).toContain('重新发送')
    expect(text).not.toContain('打开验证页面')
    const codeInput = Array.from(document.querySelectorAll('input')).find((i) =>
      (i.getAttribute('placeholder') || '').includes('短信验证码'),
    ) as HTMLInputElement | undefined
    expect(codeInput).toBeTruthy()
    codeInput!.value = '654321'
    codeInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await w.vm.$nextTick()
    clickButton('登录')
    await new Promise((r) => setTimeout(r, 20))
    expect(bodies.length).toBe(2)
    expect(bodies[0]).toContain('"smsFlowId":""')
    expect(bodies[1]).toContain('"smsFlowId":"flow-abc"')
    expect(bodies[1]).toContain('"smsCode":"654321"')
    w.unmount()
  })

  it('TV 收到迅雷短信验证后把焦点移到应用内验证码输入框', async () => {
    const focused: Element[] = []
    const w = window as unknown as {
      __meowTvNav?: () => void
      __meowTvFocus?: (el: Element, pin?: boolean) => boolean
    }
    w.__meowTvNav = () => {}
    w.__meowTvFocus = (el) => {
      focused.push(el)
      return true
    }
    try {
      await open('xunlei', (url) => {
        if (url.includes('/api/pan/login')) {
          return {
            ok: false,
            needSms: true,
            smsFlowId: 'flow-tv',
            maskedPhone: '187****0189',
            msg: '短信验证码已发送到 187****0189，请填写 6 位验证码后登录',
          }
        }
        return null
      })
      const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[]
      inputs[0].value = '13800138000'
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
      inputs[1].value = 'secret'
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 0))
      clickButton('登录')
      await new Promise((r) => setTimeout(r, 20))
      const smsInput = document.querySelector('input[data-pan-sms-code]')
      expect(smsInput).toBeTruthy()
      expect(focused[focused.length - 1]).toBe(smsInput)
    } finally {
      delete w.__meowTvNav
      delete w.__meowTvFocus
    }
  })

  it('光鸭短信登录先发验证码再校验，请求带 client_id', async () => {
    const urls: string[] = []
    const bodies: string[] = []
    const w = await open('guangya', (url, init) => {
      if (url.includes('/api/pan/sms/')) {
        urls.push(url)
        bodies.push(String(init?.body || ''))
        if (url.includes('/send')) return { ok: true, msg: '验证码已发送' }
        return { ok: true }
      }
      return null
    })
    const inputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[]
    inputs[0].value = '13800000000'
    inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    inputs[1].value = 'client-123'
    inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
    await w.vm.$nextTick()
    clickButton('发送验证码')
    await new Promise((r) => setTimeout(r, 20))
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('验证码已发送')
    const codeInput = Array.from(document.querySelectorAll('input')).find((i) =>
      (i.getAttribute('placeholder') || '').includes('短信验证码'),
    ) as HTMLInputElement | undefined
    codeInput!.value = '654321'
    codeInput!.dispatchEvent(new Event('input', { bubbles: true }))
    await w.vm.$nextTick()
    clickButton('登录')
    await new Promise((r) => setTimeout(r, 20))
    expect(urls.some((u) => u.includes('/api/pan/sms/send'))).toBe(true)
    expect(urls.some((u) => u.includes('/api/pan/sms/verify'))).toBe(true)
    expect(bodies[0]).toContain('"clientId":"client-123"')
    expect(bodies[1]).toContain('"code":"654321"')
    w.unmount()
  })
})

/*
 * iOS 夸克扫码：截图 → 切夸克 App 导入图片确认 → 返回猫窝。
 * 期间 WKWebView 的 JS 定时器被挂起、在飞 fetch 可能悬挂；回前台必须立刻补 poll，
 * 且倒计时不能停在挂起时的剩余秒数。这里用真实挂载验证恢复链路，不只锁源码。
 */
describe('网盘登录弹层：iOS 回前台续扫码轮询', async () => {
  const { mount } = await import('@vue/test-utils')
  const Dialog = (await import('../src/components/common/PanLoginDialog.vue')).default
  const wrappers: Array<{ unmount: () => void }> = []
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  afterEach(() => {
    for (const old of wrappers.splice(0)) {
      try {
        old.unmount()
      } catch {
        /* 已卸载 */
      }
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  function stubQrFetch(
    poll: (url: string, init?: RequestInit) => Promise<unknown> | unknown,
  ): void {
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/pan/status')) {
        return jsonResp({
          ok: true,
          sites: [
            {
              id: 'quark',
              name: '夸克网盘',
              kind: 'qr',
              methods: ['qr', 'cookie'],
              hint: '扫码或 Cookie',
              loggedIn: false,
            },
          ],
        })
      }
      if (url.includes('/api/pan/qrcode/poll')) return jsonResp(await poll(url, init))
      if (url.includes('/api/pan/qrcode')) {
        return jsonResp({
          ok: true,
          site: 'quark',
          token: 'tk-ios',
          qr: 'https://x',
          tip: '请使用夸克 APP 扫码登录',
          expiresIn: 240,
        })
      }
      return jsonResp({ ok: true })
    }) as typeof fetch)
  }

  async function mountReady() {
    const w = mount(Dialog, { props: { open: true, site: 'quark' } })
    wrappers.push(w)
    await sleep(30)
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('请使用夸克 APP 扫码登录')
    return w
  }

  it('回前台事件立即补一次 poll，成功即完成登录，不用等 1.5s 定时器', async () => {
    let confirmed = false
    let polls = 0
    stubQrFetch(() => {
      polls += 1
      return { ok: true, state: confirmed ? 'success' : 'pending' }
    })
    const w = await mountReady()
    // 初始 poll 排在 1.5s 后；刚 ready 时还没发过
    expect(polls).toBe(0)
    confirmed = true
    window.dispatchEvent(new Event('meow:ios-active'))
    await sleep(30)
    expect(polls).toBe(1)
    expect(w.emitted('success')?.length).toBe(1)
    expect(w.emitted('close')?.length).toBe(1)
  })

  it('切后台前在飞的 poll 悬挂时，回前台放弃旧请求并立刻补发，不被旧 polling 锁卡死', async () => {
    let polls = 0
    const realNow = Date.now.bind(Date)
    let fakeNow = realNow()
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    stubQrFetch((_url, init) => {
      polls += 1
      if (polls === 1) {
        return new Promise((_resolve, reject) => {
          const sig = init?.signal
          const fail = () => reject(new DOMException('Aborted', 'AbortError'))
          if (!sig) return
          if (sig.aborted) fail()
          else sig.addEventListener('abort', fail, { once: true })
        })
      }
      return { ok: true, state: 'success' }
    })
    const w = await mountReady()
    // 第一次回前台立刻发出 poll，但这条请求挂住（模拟切后台后的悬挂连接）
    window.dispatchEvent(new Event('meow:ios-active'))
    await sleep(30)
    expect(polls).toBe(1)
    // 超过事件合并窗口后再回一次前台：旧请求被 abort，新请求拿到 success
    fakeNow += 1000
    window.dispatchEvent(new Event('meow:ios-active'))
    await sleep(30)
    expect(polls).toBe(2)
    expect(w.emitted('success')?.length).toBe(1)
  })

  it('后台停留超过二维码有效期，回前台直接显示过期，而不是停在旧倒计时', async () => {
    stubQrFetch(() => ({ ok: true, state: 'pending' }))
    const w = await mountReady()
    const future = Date.now() + 5 * 60_000
    vi.spyOn(Date, 'now').mockImplementation(() => future)
    window.dispatchEvent(new Event('meow:ios-active'))
    await sleep(20)
    await w.vm.$nextTick()
    expect(document.body.textContent || '').toContain('二维码已过期')
  })
})
