import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * #16 macOS 「已损坏」排查文档门禁（2027-01-01 群反馈）。
 *
 * 用户反馈：Mac mini 安装 1.8.1 提示「文件损坏」，重新下载仍一样。
 * 实际是未签名应用 + 浏览器 quarantine 被 Gatekeeper 拦（安装包校验和完整），
 * 不是普遍安装故障；排查步骤必须在 macOS 指南和 FAQ 都能找到，避免以后改丢。
 */
const REPO = join(__dirname, '..', '..', '..', '..')
function read(...parts: string[]): string {
  return readFileSync(join(REPO, ...parts), 'utf8').replace(/\r\n/g, '\n')
}

const macos = read('site', 'docs', 'guide', 'macos.md')
const faq = read('site', 'docs', 'guide', 'faq.md')

describe('macOS quarantine 排查文档', () => {
  it('macOS 指南解释「已损坏」不是安装包真坏，并给出 xattr 命令', () => {
    expect(macos).toContain('已损坏，无法打开')
    expect(macos).toContain('quarantine')
    expect(macos).toContain('xattr -dr com.apple.quarantine /Applications/猫窝.app')
    expect(macos).toContain('不要反复重新下载')
  })

  it('FAQ 的 macOS 条目保留 quarantine 处理命令和芯片架构区分', () => {
    expect(faq).toContain('### macOS 提示「已损坏」')
    expect(faq).toContain('xattr -dr com.apple.quarantine /Applications/猫窝.app')
    expect(faq).toContain('uname -m')
    expect(faq).toContain('arm64')
    expect(faq).toContain('x64')
  })
})
