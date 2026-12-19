import { readFileSync } from 'node:fs'
import { createTransport, type Transporter } from 'nodemailer'

// Outgoing email, used for invite links. Off unless the server owner sets an SMTP account
// (docs/self-hosting.md). The password lives in a Compose secret file; an empty file or an
// unset SMTP_USER keeps email off, and every caller then falls back to "copy the link".

export interface MailConfig {
  host: string
  port: number
  user: string
  password: string
  from: string
}

export interface Mail {
  to: string
  subject: string
  text: string
  html: string
}

type ReadFile = (path: string) => string

export function mailConfig(
  env: Record<string, string | undefined> = process.env,
  readFile: ReadFile = (path) => readFileSync(path, 'utf8'),
): MailConfig | undefined {
  const user = env.SMTP_USER?.trim()
  let password = env.SMTP_PASSWORD?.trim() ?? ''
  if (!password && env.SMTP_PASSWORD_FILE) {
    try {
      password = readFile(env.SMTP_PASSWORD_FILE).trim()
    } catch {
      password = ''
    }
  }
  if (!user || !password) return undefined
  const port = Number(env.SMTP_PORT) || 465
  return {
    host: env.SMTP_HOST?.trim() || 'smtp.gmail.com',
    port,
    user,
    // App passwords are shown in groups of four; spaces are only for reading.
    password: password.replace(/\s+/g, ''),
    from: env.MAIL_FROM?.trim() || `Hearthside <${user}>`,
  }
}

export type Sender = (mail: Mail) => Promise<void>

let cached: { key: string; transport: Transporter } | undefined

function smtpSender(config: MailConfig): Sender {
  const key = `${config.host}:${config.port}:${config.user}:${config.password}`
  if (cached?.key !== key) {
    cached = {
      key,
      transport: createTransport({
        host: config.host,
        port: config.port,
        // 465 is TLS from the start; other ports upgrade with STARTTLS, which is required.
        secure: config.port === 465,
        requireTLS: config.port !== 465,
        auth: { user: config.user, pass: config.password },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      }),
    }
  }
  const transport = cached.transport
  return async (mail) => {
    await transport.sendMail({ from: config.from, ...mail })
  }
}

let override: Sender | undefined

/** Tests swap in a fake sender. Pass undefined to go back to the real one. */
export function setSenderForTests(sender: Sender | undefined) {
  override = sender
}

export function mailEnabled() {
  return Boolean(override) || Boolean(mailConfig())
}

/**
 * Sends one email. Never throws: returns false when email is off or the send failed, so the
 * caller can show the link to copy instead. Failures are logged without the address.
 */
export async function sendMail(mail: Mail): Promise<boolean> {
  const config = override ? undefined : mailConfig()
  const send = override ?? (config && smtpSender(config))
  if (!send) return false
  try {
    await send(mail)
    console.log(JSON.stringify({ level: 'info', msg: 'email sent', subject: mail.subject }))
    return true
  } catch (err) {
    const code = (err as { code?: string; responseCode?: number }) ?? {}
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'email failed',
        code: code.code,
        responseCode: code.responseCode,
      }),
    )
    return false
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** The invite email sent when the server admin answers a "Request an invite". */
export function inviteMail(to: string, url: string): Mail {
  const text = [
    'Hi,',
    '',
    'Thanks for asking about Hearthside. Here is your invite to set up your own home:',
    '',
    url,
    '',
    'Open the link on your phone in Safari or Chrome. It works once, for 7 days.',
    '',
    'If you didn’t ask for this, you can ignore this email.',
  ].join('\n')
  const link = escapeHtml(url)
  const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#3b2a1a;line-height:1.5">
<p>Hi,</p>
<p>Thanks for asking about Hearthside. Here is your invite to set up your own home:</p>
<p><a href="${link}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#ff8a3d;color:#2a1a0c;text-decoration:none;font-weight:600">Set up my home</a></p>
<p style="font-size:14px;color:#6b5a48">Or open this link: <a href="${link}">${link}</a></p>
<p style="font-size:14px;color:#6b5a48">Open it on your phone in Safari or Chrome. It works once, for 7 days. If you didn’t ask for this, you can ignore this email.</p>
</body></html>`
  return { to, subject: 'Your Hearthside invite', text, html }
}
