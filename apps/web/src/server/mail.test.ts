import { afterEach, describe, expect, it, vi } from 'vitest'
import { inviteMail, mailConfig, mailEnabled, sendMail, setSenderForTests } from './mail'

describe('mailConfig', () => {
  const file = (content: string) => () => content

  it('is off without an account or a password', () => {
    expect(mailConfig({})).toBeUndefined()
    expect(mailConfig({ SMTP_USER: 'me@example.com' })).toBeUndefined()
    expect(
      mailConfig({ SMTP_USER: 'me@example.com', SMTP_PASSWORD_FILE: '/x' }, file('  \n')),
    ).toBeUndefined()
    expect(mailConfig({ SMTP_PASSWORD: 'secret' })).toBeUndefined()
  })

  it('treats a missing password file as off', () => {
    const missing = () => {
      throw new Error('ENOENT')
    }
    expect(mailConfig({ SMTP_USER: 'me@example.com', SMTP_PASSWORD_FILE: '/x' }, missing)).toBe(
      undefined,
    )
  })

  it('reads the password file, drops spaces and defaults to TLS on 465', () => {
    expect(
      mailConfig(
        { SMTP_USER: 'me@example.com', SMTP_PASSWORD_FILE: '/x' },
        file('abcd efgh ijkl mnop\n'),
      ),
    ).toEqual({
      host: 'smtp.gmail.com',
      port: 465,
      user: 'me@example.com',
      password: 'abcdefghijklmnop',
      from: 'Hearthside <me@example.com>',
    })
  })

  it('takes host, port and sender from the environment', () => {
    expect(
      mailConfig({
        SMTP_USER: 'me@example.com',
        SMTP_PASSWORD: 'pw',
        SMTP_HOST: 'mail.example.com',
        SMTP_PORT: '587',
        MAIL_FROM: 'Home <home@example.com>',
      }),
    ).toMatchObject({ host: 'mail.example.com', port: 587, from: 'Home <home@example.com>' })
  })
})

describe('sendMail', () => {
  afterEach(() => setSenderForTests(undefined))

  it('returns false when email is off', async () => {
    vi.stubEnv('SMTP_USER', '')
    expect(mailEnabled()).toBe(false)
    expect(await sendMail(inviteMail('a@example.com', 'https://h.example/join/t'))).toBe(false)
    vi.unstubAllEnvs()
  })

  it('reports a failed send as false and logs no address', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    setSenderForTests(async () => {
      throw Object.assign(new Error('auth'), { code: 'EAUTH', responseCode: 535 })
    })
    expect(await sendMail(inviteMail('a@example.com', 'https://h.example/join/t'))).toBe(false)
    expect(errors).toHaveBeenCalledOnce()
    expect(String(errors.mock.calls[0]![0])).toContain('EAUTH')
    expect(String(errors.mock.calls[0]![0])).not.toContain('a@example.com')
    errors.mockRestore()
  })

  it('sends through the sender', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const sent: unknown[] = []
    setSenderForTests(async (mail) => {
      sent.push(mail)
    })
    expect(await sendMail(inviteMail('a@example.com', 'https://h.example/join/t'))).toBe(true)
    expect(sent).toHaveLength(1)
  })
})

describe('inviteMail', () => {
  it('carries the link in text and html, escaped', () => {
    const mail = inviteMail('a@example.com', 'https://h.example/join/a"b<c')
    expect(mail.to).toBe('a@example.com')
    expect(mail.text).toContain('https://h.example/join/a"b<c')
    expect(mail.html).toContain('https://h.example/join/a&#34;b&#60;c')
    expect(mail.html).not.toContain('a"b<c')
  })
})
