// nodemailer ships no types and @types/nodemailer is not an allowed dependency; this covers what imap-real.ts uses.
declare module 'nodemailer' {
  interface Transport {
    sendMail(mail: { envelope: { from: string; to: string[] }; raw: Buffer }): Promise<{ messageId: string }>
    close(): void
  }
  const nodemailer: {
    createTransport(options: {
      host: string
      port: number
      secure: boolean
      auth: { user: string; pass: string }
    }): Transport
  }
  export default nodemailer
}
