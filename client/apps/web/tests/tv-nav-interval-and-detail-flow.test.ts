import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * TV 方向键纵向顺序回归：
 *   1. 区间重叠时次轴距离必须为 0（首页「继续播放」↓ 应落到正下方第 1 张卡，
 *      而不是偏右的第 2 张）。
 *   2. 详情页左栏最后一项「去搜索」↓ 应进入演员行第 1 位，而不是跳到右对齐的
 *      「全部 6 位」再横跨整行；「全部 6 位」仍可通过演员行 ↑ 到达。
 */

const TV_NAV_SRC = readFileSync(
  join(__dirname, '..', '..', 'tv', 'app', 'src', 'main', 'assets', 'tv-nav.js'),
  'utf8',
)
const DETAIL = readFileSync(join(__dirname, '..', 'src', 'views', 'DetailView.vue'), 'utf8')

type Win = Window & {
  __meowTvNav?: (a: string) => boolean
  __meowTvFocus?: (t: Element | string, pin?: boolean) => boolean
  __meowTvDispose?: () => void
  __meowTvKeyOwner?: boolean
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
  return document.querySelector('.meow-tv-focus')?.id || ''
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
  delete (window as Win).__meowTvKeyOwner
})

describe('tv-nav 区间距离', () => {
  it('使用真实区间间距，不再把重叠起点差当距离', () => {
    expect(TV_NAV_SRC).toContain('function intervalGap(a1, a2, b1, b2)')
    expect(TV_NAV_SRC).toContain('intervalGap(a.top, a.bottom, b.top, b.bottom)')
    expect(TV_NAV_SRC).toContain('intervalGap(a.left, a.right, b.left, b.right)')
    expect(TV_NAV_SRC).not.toContain('gapTo(a.top, b.top, b.bottom)')
  })

  it('首页：继续播放 ↓ 落到正下方第一张卡，不再跳过它', () => {
    document.body.innerHTML = `
      <main>
        <button id="hero">继续播放</button>
        <button id="card1">我的房，我做主</button>
        <button id="card2">婚内AA之后</button>
      </main>`
    giveBox(document.getElementById('hero')!, 137, 271, 88, 32)
    giveBox(document.getElementById('card1')!, 24, 337, 168, 281)
    giveBox(document.getElementById('card2')!, 208, 337, 169, 281)

    const w = bootTvNav()
    expect(w.__meowTvFocus!(document.getElementById('hero')!, true)).toBe(true)
    expect(focusId()).toBe('hero')
    w.__meowTvNav!('down')
    expect(focusId()).toBe('card1')
  })
})

describe('横向滚动列表区间裁剪', () => {
  it('容器左侧被裁掉的卡片不会抢走紧邻的前一张', () => {
    document.body.innerHTML = `
      <div id="rail" style="overflow-x:auto; overflow-y:visible">
        <button id="far1">第一张</button>
        <button id="far2">第二张</button>
        <button id="far3">第三张</button>
        <button id="prev">第四张</button>
        <button id="cur">第五张</button>
        <button id="next">下一张</button>
      </div>`
    giveBox(document.getElementById('rail')!, 40, 100, 1056, 190)
    giveBox(document.getElementById('far1')!, -422, 100, 113, 190)
    giveBox(document.getElementById('far2')!, -295, 100, 113, 190)
    giveBox(document.getElementById('far3')!, -168, 100, 113, 190)
    // 第四张被容器左边界裁掉一小半，右缘仍可见（x=72）
    giveBox(document.getElementById('prev')!, -41, 100, 113, 190)
    giveBox(document.getElementById('cur')!, 86, 100, 113, 190)
    giveBox(document.getElementById('next')!, 213, 100, 113, 190)

    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('cur')!, true)
    w.__meowTvNav!('left')
    expect(focusId(), '向左应落到紧邻可见的第四张，而不是已裁掉的第一张').toBe('prev')
    w.__meowTvNav!('right')
    expect(focusId()).toBe('cur')
  })
})

describe('详情页演员行入口', () => {
  it('左栏最后一项挂 data-tv-vdown 指向演员行', () => {
    expect(DETAIL).toContain('data-tv-vdown=".detail-cast-rail"')
  })

  it('去搜索 ↓ 进首位演员；演员 ↑ 仍能到「全部 6 位」', () => {
    document.body.innerHTML = `
      <div data-tv-col="left">
        <button id="play">继续看 第1集</button>
        <button id="first">从第 1 集看</button>
        <button id="fav">收藏</button>
        <button id="search" data-tv-vdown=".detail-cast-rail">去搜索</button>
      </div>
      <div data-tv-col="right">
        <button id="ep01">01</button>
      </div>
      <section>
        <button id="allcast">全部 6 位</button>
        <div class="detail-cast-rail">
          <button id="actor1">演员1</button>
          <button id="actor2">演员2</button>
        </div>
      </section>`
    giveBox(document.getElementById('play')!, 241, 398, 187, 40)
    giveBox(document.getElementById('first')!, 241, 450, 110, 40)
    giveBox(document.getElementById('fav')!, 364, 450, 92, 40)
    giveBox(document.getElementById('search')!, 241, 502, 106, 40)
    giveBox(document.getElementById('ep01')!, 580, 306, 75, 52)
    giveBox(document.getElementById('allcast')!, 1027, 604, 68, 25)
    giveBox(document.getElementById('actor1')!, 43, 643, 80, 95)
    giveBox(document.getElementById('actor2')!, 138, 643, 80, 95)

    const w = bootTvNav()
    w.__meowTvFocus!(document.getElementById('search')!, true)
    w.__meowTvNav!('down')
    expect(focusId(), '去搜索 ↓ 应直接进演员行首位').toBe('actor1')

    w.__meowTvNav!('up')
    expect(focusId(), '演员行 ↑ 应仍能到全部演员按钮').toBe('allcast')
  })
})
