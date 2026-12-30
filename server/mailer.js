// Envio de e-mails transacionais (código de confirmação de cadastro) via API HTTPS.
// Usamos APIs HTTP (Brevo ou Resend) em vez de SMTP porque o plano gratuito do Render
// bloqueia as portas SMTP de saída (25/465/587).
//
// Variáveis de ambiente suportadas:
//   BREVO_API_KEY   -> https://www.brevo.com (300 e-mails/dia grátis, aceita remetente Gmail verificado)
//   RESEND_API_KEY  -> https://resend.com (exige domínio próprio verificado para enviar a qualquer e-mail)
//   MAIL_FROM       -> e-mail remetente (ex: ricardinhospeak@gmail.com) — obrigatório
//   MAIL_FROM_NAME  -> nome exibido do remetente (padrão: "Ricardinho Speak")

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createMailer(env = process.env) {
  const brevoKey = String(env.BREVO_API_KEY || '').trim();
  const resendKey = String(env.RESEND_API_KEY || '').trim();
  const fromEmail = String(env.MAIL_FROM || '').trim();
  const fromName = String(env.MAIL_FROM_NAME || 'Ricardinho Speak').trim() || 'Ricardinho Speak';

  let provider = null;
  if (brevoKey && fromEmail) provider = 'brevo';
  else if (resendKey && fromEmail) provider = 'resend';

  async function send({ to, subject, html, text }) {
    if (provider === 'brevo') {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          'api-key': brevoKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          sender: { name: fromName, email: fromEmail },
          to: [{ email: to }],
          subject,
          htmlContent: html,
          textContent: text
        })
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Brevo HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      return true;
    }

    if (provider === 'resend') {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: `${fromName} <${fromEmail}>`,
          to: [to],
          subject,
          html,
          text
        })
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Resend HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      return true;
    }

    throw new Error('Nenhum provedor de e-mail configurado.');
  }

  return {
    configured: Boolean(provider),
    provider,
    send
  };
}

export function buildVerificationEmail({ code, nickname, minutes = 10 }) {
  const safeNick = escapeHtml(nickname || 'jogador');
  const subject = `${code} é o seu código de confirmação do Ricardinho Speak`;
  const text =
    `Olá, ${nickname || 'jogador'}!\n\n` +
    `Seu código de confirmação do Ricardinho Speak é: ${code}\n\n` +
    `Ele expira em ${minutes} minutos. Se você não tentou criar uma conta, ignore este e-mail.`;
  const html = `
  <div style="font-family:Segoe UI,Arial,sans-serif;background:#0b0f17;padding:28px;color:#e2e8f0">
    <div style="max-width:460px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:14px;padding:26px">
      <h2 style="margin:0 0 6px;color:#c084fc">Ricardinho Speak</h2>
      <p style="margin:0 0 18px;color:#94a3b8">Confirmação de cadastro</p>
      <p style="margin:0 0 14px">Olá, <strong>${safeNick}</strong>! Use o código abaixo para confirmar seu e-mail:</p>
      <div style="font-size:32px;letter-spacing:10px;font-weight:700;text-align:center;background:#0b0f17;border:1px solid #334155;border-radius:10px;padding:14px 0;color:#22d3ee">${escapeHtml(code)}</div>
      <p style="margin:18px 0 0;font-size:13px;color:#94a3b8">O código expira em ${minutes} minutos. Se você não tentou criar uma conta, ignore este e-mail.</p>
    </div>
  </div>`;
  return { subject, text, html };
}
