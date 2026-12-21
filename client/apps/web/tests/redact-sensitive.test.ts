import { describe, expect, it } from 'vitest'
import { redactSensitive } from '@/utils/redact'

describe('统一日志脱敏', () => {
  it('URL 去掉 query 与 userinfo，但保留普通路径', () => {
    expect(redactSensitive('GET http://user:pass@example.com:8080/api/play?id=1&token=abc 200')).toBe(
      'GET http://example.com:8080/api/play 200',
    )
    expect(redactSensitive('打开 https://example.com/a/b#token=xx')).toBe('打开 https://example.com/a/b')
  })

  it('去掉常见请求头与键值凭据', () => {
    const out = redactSensitive(
      'Authorization: Bearer abcdefghijklmnop\nX-Meow-Token: t0ken\napi_key=sk-1234567890abcdefghij\npassword: hunter2',
    )
    expect(out).not.toContain('abcdefghijklmnop')
    expect(out).not.toContain('t0ken')
    expect(out).not.toContain('1234567890')
    expect(out).not.toContain('hunter2')
    expect(out).toContain('Authorization: ***')
  })

  it('脱敏常见令牌前缀且幂等', () => {
    const raw = 'ghp_abcdefghijklmnopqrstuvwxyz123456 sk-abcdefghijklmnopqrstuvwx eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'
    const once = redactSensitive(raw)
    expect(once).not.toMatch(/ghp_|sk-|eyJ/)
    expect(redactSensitive(once)).toBe(once)
  })

  it('普通中文与模块标签不受影响', () => {
    expect(redactSensitive('播放失败：线路 1 超时（site=foo）')).toBe('播放失败：线路 1 超时（site=foo）')
  })
})