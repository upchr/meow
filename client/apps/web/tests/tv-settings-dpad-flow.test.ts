import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * 设置页右栏 TV 方向键回归：
 *   - 上下按视觉行稳定移动，不合并相邻行/不跳过直播源分区，上下路径按行对称；
 *   - 从设置页顶部搜索行按下应进入右栏，而不是掉到左导航；
 *   - 从右栏按 ← 回左导航后按 → 回同一分区，应回到刚才的控件而不是分区顶部。
 *
 * 加载 TV 壳真实的 tv-nav.js 到 jsdom，用合成设置页布局直接走键。
 */

const TV_NAV_SRC = readFileSync(
  join(__dirname, '..', '..', 'tv', 'app', 'src', 'main', 'assets', 'tv-nav.js'),
  'utf8',
)
const SETTINGS = readFileSync(join(__dirname, '..', 'src', 'views', 'SettingsView.vue'), 'utf8')

type Win = Window & {
  __meowTvNav?: (a: string) => boolean
  __meowTvFocus?: (t: Element | string, pin?: boolean) => boolean
  __meowTvDispose?: () => void
}

function bootTvNav(): Win {
  // eslint-disable-next-line no-new-func
  new Function(TV_NAV_SRC)()
  return window as Win
}

function giveBox(el: Element, left: number, top: number, width = 120, height = 40): void {
  ;(el as HTMLElement).getBoundingClientRect = () =>
    ({
      x: left,
      y: top,
      top,
      left,
      width,
      height,
      right: left + width,
      bottom: top + height,
      toJSON: () => ({}),
    }) as DOMRect
}

function focusId(): string {
  const el = document.querySelector('.meow-tv-focus')
  return el?.id || ''
}

beforeEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>'
  document.querySelectorAll('#meow-tv-focus-style').forEach((e) => e.remove())
})

afterEach(() => {
  try {
    ;(window as Win).__meowTvDispose?.()
  } catch {
    /* ignore */
  }
  delete (window as Win).__meowTvNav
  delete (window as Win).__meowTvFocus
  delete (window as Win).__meowTvDispose
})

function buildSettingsDom(): void {
  document.body.innerHTML = `
    <div id="top-search" data-tv-hrow="settings-search" data-tv-vdown="[data-tv-vflow='rows']">
      <button id="search-help">指南</button>
      <input id="search-input" data-tv-input-owner />
    </div>
    <aside data-tv-col="settings-nav">
      <button id="set-nav-source" data-tv-right="section[data-sec=source]">04 搜索与源</button>
      <button id="set-nav-live" data-tv-right="section[data-sec=live]">05 直播源</button>
      <button id="set-nav-play" data-tv-right="section[data-sec=play]">06 播放</button>
    </aside>
    <div id="content" data-tv-col="settings-content" data-tv-vflow="rows" data-tv-left="#set-nav-live" style="overflow-y:auto">
      <section data-sec="runtime">
        <button id="earlier-offscreen">运行时分区的旧控件</button>
      </section>
      <section data-sec="source">
        <button id="src-guide">看《源包》说明</button>
        <input id="cfg-url" data-tv-input-owner />
        <button id="cfg-history">源配置历史</button>
        <button id="cfg-read">读取</button>
        <div>
          <button id="src-check">检查源更新</button>
          <button id="src-refresh">刷新源地址</button>
          <button id="src-more">更多源操作</button>
        </div>
        <div><button id="src-adv">高级搜索设置</button></div>
      </section>
      <section data-sec="live">
        <button id="live-guide">看《直播》说明</button>
        <label><input id="live-merge" type="checkbox" /></label>
        <div><button id="live-step">鼠标步伐 标准</button></div>
        <div>
          <button id="live-test-1">测试</button>
          <button id="live-edit-1">编辑</button>
          <button id="live-del-1">删除</button>
        </div>
        <div>
          <button id="live-test-2">测试</button>
          <button id="live-edit-2">编辑</button>
          <button id="live-del-2">删除</button>
        </div>
        <div>
          <button id="live-test-3">测试</button>
          <button id="live-edit-3">编辑</button>
          <button id="live-del-3">删除</button>
        </div>
        <div>
          <input id="live-name" data-tv-input-owner />
          <input id="live-url" data-tv-input-owner />
          <button id="live-add">添加</button>
        </div>
        <div>
          <button id="live-c1">央视</button>
          <button id="live-c2">卫视</button>
          <button id="live-c3">地方</button>
          <button id="live-more">更多国家/地区 ▾</button>
        </div>
      </section>
      <section data-sec="play">
        <button id="play-guide">看《播放》说明</button>
        <div>
          <button id="play-fit">画面缩放</button>
          <button id="play-auto">自动连播</button>
          <button id="play-count">连播倒计时</button>
        </div>
        <div><button id="play-skip">跳过片头</button></div>
      </section>
    </div>`

  const content = document.getElementById('content')!
  giveBox(content, 280, 130, 1100, 500)
  Object.defineProperty(content, 'scrollHeight', { value: 2400, configurable: true })
  Object.defineProperty(content, 'clientHeight', { value: 500, configurable: true })

  // 顶部搜索行：与右栏同属 settings-content，但不在行流容器内。
  giveBox(document.getElementById('search-help')!, 160, 90, 80, 30)
  giveBox(document.getElementById('search-input')!, 250, 90, 700, 30)
  giveBox(document.getElementById('set-nav-source')!, 40, 150, 160, 32)
  giveBox(document.getElementById('set-nav-live')!, 40, 190, 160, 32)
  giveBox(document.getElementById('set-nav-play')!, 40, 230, 160, 32)

  // 内容已经滚到「搜索与源」时，前面运行时分区的控件滚出了视口顶部。
  // 顶部搜索行按 ↓ 必须落到当前视口最上面一行，不能被滚出视口的旧行投影抢走。
  giveBox(document.getElementById('earlier-offscreen')!, 300, -80, 100, 24)
  // 视觉行 0..14（故意用紧凑间距，覆盖原来 gap 容差把相邻行合并的问题）。
  giveBox(document.getElementById('src-guide')!, 500, 150, 100, 24)
  giveBox(document.getElementById('cfg-url')!, 300, 196, 400, 32)
  giveBox(document.getElementById('cfg-history')!, 720, 196, 120, 32)
  giveBox(document.getElementById('cfg-read')!, 860, 196, 80, 32)
  giveBox(document.getElementById('src-check')!, 300, 250, 100, 28)
  giveBox(document.getElementById('src-refresh')!, 420, 250, 100, 28)
  giveBox(document.getElementById('src-more')!, 540, 250, 100, 28)
  giveBox(document.getElementById('src-adv')!, 300, 300, 700, 36)
  // 直播源区：行中心间距仅 30~34px，旧算法会把多行当成同一候选带。
  giveBox(document.getElementById('live-guide')!, 520, 356, 120, 22)
  giveBox(document.getElementById('live-merge')!, 300, 400, 18, 18)
  giveBox(document.getElementById('live-step')!, 300, 438, 200, 52)
  giveBox(document.getElementById('live-test-1')!, 900, 512, 50, 29)
  giveBox(document.getElementById('live-edit-1')!, 960, 512, 50, 29)
  giveBox(document.getElementById('live-del-1')!, 1020, 512, 50, 29)
  giveBox(document.getElementById('live-test-2')!, 900, 548, 50, 29)
  giveBox(document.getElementById('live-edit-2')!, 960, 548, 50, 29)
  giveBox(document.getElementById('live-del-2')!, 1020, 548, 50, 29)
  giveBox(document.getElementById('live-test-3')!, 900, 584, 50, 29)
  giveBox(document.getElementById('live-edit-3')!, 960, 584, 50, 29)
  giveBox(document.getElementById('live-del-3')!, 1020, 584, 50, 29)
  giveBox(document.getElementById('live-name')!, 300, 634, 150, 30)
  giveBox(document.getElementById('live-url')!, 460, 634, 440, 30)
  giveBox(document.getElementById('live-add')!, 910, 634, 60, 30)
  giveBox(document.getElementById('live-c1')!, 300, 686, 60, 29)
  giveBox(document.getElementById('live-c2')!, 370, 686, 60, 29)
  giveBox(document.getElementById('live-c3')!, 440, 686, 60, 29)
  giveBox(document.getElementById('live-more')!, 520, 686, 100, 29)
  giveBox(document.getElementById('play-guide')!, 520, 738, 120, 22)
  giveBox(document.getElementById('play-fit')!, 300, 782, 200, 52)
  giveBox(document.getElementById('play-auto')!, 520, 782, 200, 52)
  giveBox(document.getElementById('play-count')!, 740, 782, 200, 52)
  giveBox(document.getElementById('play-skip')!, 300, 850, 200, 32)
}

const ROW_OF: Record<string, number> = {
  'src-guide': 0,
  'cfg-url': 1,
  'cfg-history': 1,
  'cfg-read': 1,
  'src-check': 2,
  'src-refresh': 2,
  'src-more': 2,
  'src-adv': 3,
  'live-guide': 4,
  'live-merge': 5,
  'live-step': 6,
  'live-test-1': 7,
  'live-edit-1': 7,
  'live-del-1': 7,
  'live-test-2': 8,
  'live-edit-2': 8,
  'live-del-2': 8,
  'live-test-3': 9,
  'live-edit-3': 9,
  'live-del-3': 9,
  'live-name': 10,
  'live-url': 10,
  'live-add': 10,
  'live-c1': 11,
  'live-c2': 11,
  'live-c3': 11,
  'live-more': 11,
  'play-guide': 12,
  'play-fit': 13,
  'play-auto': 13,
  'play-count': 13,
  'play-skip': 14,
}

describe('TV 设置页方向键行流与左右进出', () => {
  it('右栏上下逐行移动：直播源区每个视觉行都可达，且上下按行对称', () => {
    buildSettingsDom()
    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('src-guide')!, true)
    expect(focusId()).toBe('src-guide')

    const downRows = [ROW_OF[focusId()]]
    for (let i = 0; i < 14; i++) {
      w.__meowTvNav!('down')
      const id = focusId()
      expect(ROW_OF[id], `down 后焦点落到了未知元素 ${id}`).toBeTypeOf('number')
      downRows.push(ROW_OF[id])
    }
    expect(downRows).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])
    // 必须真的经过直播源区的每一行（包括 10 个直播源条目所在行）。
    expect(new Set(downRows)).toEqual(new Set(Array.from({ length: 15 }, (_, i) => i)))

    const upRows = [ROW_OF[focusId()]]
    for (let i = 0; i < 14; i++) {
      w.__meowTvNav!('up')
      upRows.push(ROW_OF[focusId()])
    }
    expect(upRows).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0])
  })

  it('紧凑行距下不会因为下一行控件靠右就跨行跳到更下面（旧几何算法会跳过整行）', () => {
    document.body.innerHTML = `
      <div id="content" data-tv-col="settings-content" data-tv-vflow="rows" style="overflow-y:auto">
        <button id="r0">当前行</button>
        <button id="r1">下一行（只有右侧按钮）</button>
        <button id="r2">再下一行（左侧按钮）</button>
      </div>`
    const content = document.getElementById('content')!
    giveBox(content, 280, 380, 1100, 500)
    Object.defineProperty(content, 'scrollHeight', { value: 900, configurable: true })
    Object.defineProperty(content, 'clientHeight', { value: 500, configurable: true })
    giveBox(document.getElementById('r0')!, 300, 400, 100, 20)
    giveBox(document.getElementById('r1')!, 930, 428, 50, 12)
    giveBox(document.getElementById('r2')!, 300, 448, 100, 18)

    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('r0')!, true)
    w.__meowTvNav!('down')
    expect(focusId(), '不能跳过只有右侧按钮的下一行').toBe('r1')
    w.__meowTvNav!('down')
    expect(focusId()).toBe('r2')
    w.__meowTvNav!('up')
    expect(focusId()).toBe('r1')
    w.__meowTvNav!('up')
    expect(focusId()).toBe('r0')
  })

  it('设置页顶部搜索行按 ↓ 进入右栏当前视口首行，不会落到左导航或跳回滚出视口的旧分区', () => {
    buildSettingsDom()
    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('search-input')!, true)
    expect(focusId()).toBe('search-input')
    w.__meowTvNav!('down')
    expect(focusId()).toBe('src-guide')

    // 搜索行内左右只在本行移动（按 ← 停在「指南」，不会掉到左导航）。
    w.__meowTvFocus!(document.getElementById('search-help')!, true)
    w.__meowTvNav!('left')
    expect(focusId()).toBe('search-help')
  })

  it('右栏最左列按 ← 回左导航，再按 → 回同一分区时还原原控件', () => {
    buildSettingsDom()
    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('live-merge')!, true)
    expect(focusId()).toBe('live-merge')

    w.__meowTvNav!('left')
    expect(focusId()).toBe('set-nav-live')

    w.__meowTvNav!('right')
    expect(focusId()).toBe('live-merge')

    // 换到另一个分区再 → 仍应进入该分区首项，不误用旧记忆。
    w.__meowTvNav!('left')
    expect(focusId()).toBe('set-nav-live')
    w.__meowTvFocus!(document.getElementById('set-nav-source')!, true)
    w.__meowTvNav!('right')
    expect(focusId()).toBe('src-guide')
  })

  it('内部滚动区（展开的国家/地区列表）作为连续块：不被下方播放分区穿插，逐行可达', () => {
    document.body.innerHTML = `
      <div id="content" data-tv-col="settings-content" data-tv-vflow="rows" style="overflow-y:auto">
        <button id="live-more">更多国家/地区 ▾</button>
        <div id="country-grid" data-tv-vflow-scroll style="overflow-y:auto">
          <button id="c0">中国</button><button id="c1">美国</button>
          <button id="c2">日本</button><button id="c3">英国</button>
          <button id="c4">韩国</button><button id="c5">法国</button>
          <button id="c6">德国</button><button id="c7">巴西</button>
        </div>
        <button id="play-guide">看《播放》说明</button>
        <button id="play-skip">跳过片头</button>
      </div>`
    const content = document.getElementById('content')!
    giveBox(content, 280, 380, 1100, 500)
    Object.defineProperty(content, 'scrollHeight', { value: 1200, configurable: true })
    Object.defineProperty(content, 'clientHeight', { value: 500, configurable: true })
    const grid = document.getElementById('country-grid')!
    giveBox(grid, 300, 560, 300, 60)
    Object.defineProperty(grid, 'scrollHeight', { value: 200, configurable: true })
    Object.defineProperty(grid, 'clientHeight', { value: 60, configurable: true })
    giveBox(document.getElementById('live-more')!, 300, 520, 110, 24)
    // 滚动区只显示前两行；后两行原始 rect 已溢出到下方播放分区的位置（640）。
    const rows = [564, 588, 612, 636]
    for (let r = 0; r < rows.length; r++) {
      giveBox(document.getElementById(`c${r * 2}`)!, 300, rows[r], 80, 20)
      giveBox(document.getElementById(`c${r * 2 + 1}`)!, 390, rows[r], 80, 20)
    }
    giveBox(document.getElementById('play-guide')!, 300, 644, 120, 22)
    giveBox(document.getElementById('play-skip')!, 300, 690, 120, 32)

    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('live-more')!, true)
    const down: string[] = []
    for (let i = 0; i < 6; i++) {
      w.__meowTvNav!('down')
      down.push(focusId())
    }
    expect(down).toEqual(['c0', 'c2', 'c4', 'c6', 'play-guide', 'play-skip'])

    const up: string[] = []
    for (let i = 0; i < 6; i++) {
      w.__meowTvNav!('up')
      up.push(focusId())
    }
    expect(up).toEqual(['play-guide', 'c6', 'c4', 'c2', 'c0', 'live-more'])

    // 同一行左右选列后，再按下继续沿该列走，而不是被溢出 rect 带偏。
    w.__meowTvFocus!(document.getElementById('c0')!, true)
    w.__meowTvNav!('right')
    expect(focusId()).toBe('c1')
    w.__meowTvNav!('down')
    expect(focusId()).toBe('c3')
  })

  it('源码锚点：右栏标注行流，顶部搜索行有显式向下入口且横向分组', () => {
    expect(SETTINGS).toMatch(
      /data-tv-col="settings-content"[\s\S]{0,120}data-tv-vflow="rows"/,
    )
    expect(SETTINGS).toMatch(
      /data-tv-hrow="settings-search"\s+data-tv-vdown="\[data-tv-vflow='rows'\]"/,
    )
    expect(SETTINGS).toMatch(/data-tv-inset-focus\s+data-tv-vflow-scroll/)
    expect(TV_NAV_SRC).toContain('[data-tv-vflow="rows"]')
    expect(TV_NAV_SRC).toContain('data-tv-vflow-scroll')
    expect(TV_NAV_SRC).toContain('data-tv-vdown')
  })
})
