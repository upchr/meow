import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 回归：macOS 桌面端在 boot_info 到达前调用 currentPlatform()，不能把
 * 「Windows 兜底值」写进模块缓存；boot_info 到达后必须切到 macOS，
 * 并因此取 packages-macos-<arch>.json，而不是 Windows 的 packages.json。
 */
describe('桌面端启动时序：平台识别与 macOS 更新清单', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('__APP_VERSION__', '1.6.2')
    localStorage.clear()
    document.documentElement.dataset.shell = 'tauri'
    document.documentElement.removeAttribute('data-os')
  })

  async function loadWithMacBoot(bootPlatform: 'darwin-x64' | 'darwin-arm64') {
    const arch = bootPlatform.endsWith('arm64') ? 'arm64' : 'x64'
    const seen: string[] = []
    const invoke = async (cmd: string, args?: { url?: string }) => {
      if (cmd !== 'app_update_manifest_text') return ''
      const url = String(args?.url || '')
      seen.push(url)
      if (url.includes(`packages-macos-${arch}.json`)) {
        return JSON.stringify({
          packages: {
            [`meow-pc-macos-${arch}`]: {
              version: '99.0.0',
              url: `https://github.com/upchr/meow/releases/download/release-v99/MeowTV_05_macos_${arch}_1.6.3.dmg`,
              sha256: 'a'.repeat(64),
              size: 123,
              platform: [bootPlatform],
            },
          },
        })
      }
      return JSON.stringify({
        packages: {
          'meow-pc': {
            version: '99.0.0',
            url: 'https://github.com/upchr/meow/releases/download/release-v99/MeowTV_04_win_setup_1.6.3.exe',
            sha256: 'b'.repeat(64),
            size: 123,
            platform: ['windows-x64'],
          },
        },
      })
    }
    ;(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke }
    const m = await import('../src/api/appUpdate')
    // 模拟 main.ts 在 boot_info 之前提前问平台
    expect(m.currentPlatform()).toBe('windows-x64')
    expect(m.manifestAssetName()).toBe('packages.json')
    m.recordBootPlatform(bootPlatform)
    return { m, seen }
  }

  it('x64：boot_info 后切到 macOS，取 macOS 清单，选 dmg 而不是 exe', async () => {
    const { m, seen } = await loadWithMacBoot('darwin-x64')
    expect(m.currentPlatform()).toBe('darwin-x64')
    expect(m.manifestAssetName()).toBe('packages-macos-x64.json')
    expect(m.packageIdFor(m.currentPlatform())).toBe('meow-pc-macos-x64')
    expect(await m.getUpdateSource()).toBe(
      'https://github.com/upchr/meow/releases/latest/download/packages-macos-x64.json',
    )

    const up = await m.checkAppUpdate()
    expect(up).not.toBeNull()
    expect(up?.packageId).toBe('meow-pc-macos-x64')
    expect(up?.url.endsWith('.dmg')).toBe(true)
    expect(up?.url).toContain('MeowTV_05_macos_x64')
    expect(seen.some((u) => u.includes('packages-macos-x64.json'))).toBe(true)
  })

  it('arm64：同样切到 macOS 并取 arm64 清单', async () => {
    const { m } = await loadWithMacBoot('darwin-arm64')
    expect(m.currentPlatform()).toBe('darwin-arm64')
    expect(m.manifestAssetName()).toBe('packages-macos-arm64.json')
    expect(m.packageIdFor(m.currentPlatform())).toBe('meow-pc-macos-arm64')
    expect(await m.getUpdateSource()).toBe(
      'https://github.com/upchr/meow/releases/latest/download/packages-macos-arm64.json',
    )

    const up = await m.checkAppUpdate()
    expect(up).not.toBeNull()
    expect(up?.packageId).toBe('meow-pc-macos-arm64')
    expect(up?.url.endsWith('.dmg')).toBe(true)
  })

  it('已缓存的 Windows 平台在 boot_info 到达后也会失效', async () => {
    document.documentElement.dataset.shell = 'tauri'
    const m = await import('../src/api/appUpdate')
    m.recordBootPlatform('windows-x64')
    expect(m.currentPlatform()).toBe('windows-x64')
    m.recordBootPlatform('darwin-arm64')
    expect(m.currentPlatform()).toBe('darwin-arm64')
    expect(m.manifestAssetName()).toBe('packages-macos-arm64.json')
  })
})