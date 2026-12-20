const https = require('https');
const nodemailer = require('nodemailer');

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const DEFAULT_BREVO_TIMEOUT_MS = 12000;

function firstNonEmptyString(values) {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function redactSecret(text, secret) {
  const safeText = String(text || '');
  if (!secret) return safeText;
  return safeText.split(secret).join('[REDACTED]');
}

function parseEmailAddressEntry(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const email = typeof entry.email === 'string' ? entry.email.trim() : '';
    if (!email) return [];
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    return [name ? { email, name } : { email }];
  }

  if (typeof entry !== 'string') return [];

  return entry
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const angleMatch = /^([^<>]*)<([^<>@\s]+@[^<>@\s]+)>$/.exec(part);
      if (!angleMatch) return { email: part };
      const name = angleMatch[1].trim().replace(/^["']|["']$/g, '');
      const email = angleMatch[2].trim();
      return name ? { email, name } : { email };
    });
}

function normalizeRecipients(toInput) {
  const rawList = Array.isArray(toInput) ? toInput : [toInput];
  const normalized = [];
  const seen = new Set();

  for (const entry of rawList) {
    for (const recipient of parseEmailAddressEntry(entry)) {
      const key = recipient.email.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        normalized.push(recipient);
      }
    }
  }

  if (normalized.length === 0) {
    throw new Error('Email recipient is required');
  }

  return normalized;
}

function normalizeEmailContent(options) {
  const hasHtml = typeof options?.html === 'string' && options.html.trim().length > 0;
  const hasMessage = typeof options?.message === 'string' && options.message.trim().length > 0;
  const hasText = typeof options?.text === 'string' && options.text.trim().length > 0;

  const htmlContent = hasHtml ? options.html : hasMessage ? options.message : undefined;
  const textContent = hasText
    ? options.text
    : hasHtml && hasMessage
      ? options.message
      : undefined;

  if (!htmlContent && !textContent) {
    throw new Error('Email content (html, message, or text) is required');
  }

  return { htmlContent, textContent };
}

function normalizeBrevoAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return undefined;
  }

  return attachments.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Each email attachment must be an object');
    }

    const name = firstNonEmptyString([item.filename, item.name]);
    if (!name) {
      throw new Error('Email attachment filename is required');
    }

    if (Buffer.isBuffer(item.content)) {
      return { name, content: item.content.toString('base64') };
    }
    if (ArrayBuffer.isView(item.content)) {
      const buf = Buffer.from(
        item.content.buffer,
        item.content.byteOffset,
        item.content.byteLength
      );
      return { name, content: buf.toString('base64') };
    }
    if (item.content instanceof ArrayBuffer) {
      return { name, content: Buffer.from(item.content).toString('base64') };
    }
    if (typeof item.content === 'string') {
      const encoding = typeof item.encoding === 'string' ? item.encoding.trim() : '';
      const base64Content =
        encoding.toLowerCase() === 'base64'
          ? item.content
          : Buffer.from(item.content, encoding || 'utf8').toString('base64');
      return { name, content: base64Content };
    }
    if (typeof item.url === 'string' && item.url.trim()) {
      return { name, url: item.url.trim() };
    }

    throw new Error(`Attachment "${name}" must include Buffer or string content`);
  });
}

function postJsonViaHttps(url, headers, jsonBody, signal) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'content-length': Buffer.byteLength(jsonBody, 'utf8'),
        },
        signal,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text: async () => rawText,
          });
        });
      }
    );

    req.on('error', reject);
    req.write(jsonBody);
    req.end();
  });
}

async function parseResponseBody(res) {
  if (!res) return { rawText: '', data: null };

  if (typeof res.text === 'function') {
    const rawText = await res.text();
    if (!rawText) return { rawText: '', data: null };
    try {
      return { rawText, data: JSON.parse(rawText) };
    } catch (_) {
      return { rawText, data: null };
    }
  }

  if (typeof res.json === 'function') {
    try {
      const data = await res.json();
      return { rawText: '', data };
    } catch (_) {
      return { rawText: '', data: null };
    }
  }

  return { rawText: '', data: null };
}

function getBrevoTimeoutMs() {
  const raw = Number(process.env.BREVO_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BREVO_TIMEOUT_MS;
}

/**
 * Send transactional email via Brevo HTTPS API v3 with an AbortController timeout guard.
 */
async function sendViaBrevo(options, brevoApiKey) {
  const senderEmail = firstNonEmptyString([
    process.env.BREVO_SENDER_EMAIL,
    process.env.SMTP_MAIL,
    process.env.EMAIL_USER,
  ]);
  if (!senderEmail) {
    throw new Error(
      'Brevo sender email is not configured (set BREVO_SENDER_EMAIL or SMTP_MAIL)'
    );
  }

  const senderName =
    firstNonEmptyString([
      process.env.BREVO_SENDER_NAME,
      process.env.SMTP_FROM_NAME,
    ]) || 'ZionBazaar Support';

  const to = normalizeRecipients(options?.to ?? options?.email);
  const subject = typeof options?.subject === 'string' ? options.subject.trim() : '';
  if (!subject) {
    throw new Error('Email subject is required');
  }

  const { htmlContent, textContent } = normalizeEmailContent(options);
  const attachment = normalizeBrevoAttachments(options?.attachments);

  const payload = {
    sender: { name: senderName, email: senderEmail },
    to,
    subject,
    ...(htmlContent !== undefined ? { htmlContent } : {}),
    ...(textContent !== undefined ? { textContent } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
  };

  const timeoutMs = getBrevoTimeoutMs();
  const controller = new AbortController();
  const jsonBody = JSON.stringify(payload);
  const headers = {
    'api-key': brevoApiKey,
    'content-type': 'application/json',
    'accept': 'application/json',
  };

  const fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
  let timeoutId;
  const timeoutError = new Error(`Brevo email request timed out after ${timeoutMs}ms`);
  timeoutError.name = 'TimeoutError';

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  const requestPromise = (async () => {
    const res = fetchImpl
      ? await fetchImpl(BREVO_API_URL, {
          method: 'POST',
          headers,
          body: jsonBody,
          signal: controller.signal,
        })
      : await postJsonViaHttps(BREVO_API_URL, headers, jsonBody, controller.signal);
    const parsed = await parseResponseBody(res);
    return { res, ...parsed };
  })();
  // Avoid unhandled rejection if the underlying request settles after timeoutPromise rejects.
  requestPromise.catch(() => {});

  let res;
  let rawText;
  let data;
  try {
    ({ res, rawText, data } = await Promise.race([requestPromise, timeoutPromise]));
  } catch (err) {
    const isTimeout =
      controller.signal.aborted ||
      err?.name === 'AbortError' ||
      err?.name === 'TimeoutError';
    if (isTimeout) {
      throw new Error(`Brevo email request timed out after ${timeoutMs}ms`);
    }
    const safeMsg = redactSecret(err?.message || 'Network error', brevoApiKey);
    throw new Error(`Brevo email request failed: ${safeMsg}`);
  } finally {
    clearTimeout(timeoutId);
  }

  const isSuccess =
    typeof res?.ok === 'boolean'
      ? res.ok
      : Number(res?.status) >= 200 && Number(res?.status) < 300;

  if (!isSuccess) {
    const status = res?.status ?? 'unknown';
    const brevoCode =
      data && typeof data.code === 'string' ? redactSecret(data.code.trim(), brevoApiKey) : '';
    const brevoMessage =
      data && typeof data.message === 'string'
        ? redactSecret(data.message.trim(), brevoApiKey)
        : '';
    const fallbackDetail = rawText
      ? redactSecret(rawText.replace(/\s+/g, ' ').trim().slice(0, 200), brevoApiKey)
      : 'Request failed';
    const detail = brevoMessage || fallbackDetail;
    const summary = `Brevo API error (${status})${brevoCode ? ` [${brevoCode}]` : ''}: ${detail}`;
    console.error(summary);
    const error = new Error(summary);
    error.statusCode = res?.status;
    error.provider = 'brevo';
    if (brevoCode) error.code = brevoCode;
    throw error;
  }

  const messageId =
    (data && typeof data.messageId === 'string' && data.messageId) ||
    (data && Array.isArray(data.messageIds) && data.messageIds[0]) ||
    null;

  return { messageId, provider: 'brevo' };
}

/**
 * Fallback Nodemailer SMTP transport for local development when BREVO_API_KEY is unset.
 */
async function sendViaSmtp(options) {
  const smtpUser = firstNonEmptyString([
    process.env.SMTP_MAIL,
    process.env.EMAIL_USER,
    process.env.SMTP_USER,
  ]);
  const smtpPass =
    process.env.SMTP_PASSWORD ||
    process.env.EMAIL_PASS ||
    process.env.SMTP_PASS ||
    '';

  if (!smtpUser || !String(smtpPass).trim()) {
    throw new Error('SMTP credentials are not configured');
  }

  const smtpHost = firstNonEmptyString([process.env.SMTP_HOST]) || 'smtp.gmail.com';
  const rawPort = Number(process.env.SMTP_PORT);
  const smtpPort = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 465;
  const smtpService =
    firstNonEmptyString([process.env.SMTP_SERVICE]) ||
    (smtpHost === 'smtp.gmail.com' ? 'gmail' : '');

  const transportConfig = {
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  };

  if (smtpService) {
    transportConfig.service = smtpService;
  }

  const transporter = nodemailer.createTransport(transportConfig);

  const fromName = firstNonEmptyString([process.env.SMTP_FROM_NAME]) || 'ZionBazaar';
  const fromEmail = firstNonEmptyString([process.env.SMTP_FROM_EMAIL]) || smtpUser;
  const recipients = normalizeRecipients(options?.to ?? options?.email);
  const { htmlContent, textContent } = normalizeEmailContent(options);
  const subject = typeof options?.subject === 'string' ? options.subject.trim() : '';
  if (!subject) {
    throw new Error('Email subject is required');
  }

  const mailOptions = {
    from: `${fromName} <${fromEmail}>`,
    to:
      recipients.length === 1 && !recipients[0].name
        ? recipients[0].email
        : recipients.map((r) => (r.name ? { name: r.name, address: r.email } : r.email)),
    subject,
  };

  if (htmlContent !== undefined) {
    mailOptions.html = htmlContent;
  }
  if (textContent !== undefined) {
    mailOptions.text = textContent;
  }
  if (Array.isArray(options?.attachments) && options.attachments.length > 0) {
    mailOptions.attachments = options.attachments;
  }

  const info = await transporter.sendMail(mailOptions);
  return {
    messageId: info?.messageId || null,
    provider: 'smtp',
  };
}

/**
 * Send email via Brevo HTTPS API when BREVO_API_KEY is configured,
 * falling back to Nodemailer SMTP with explicit fast timeouts otherwise.
 */
const sendEmail = async (options = {}) => {
  const brevoApiKey = firstNonEmptyString([process.env.BREVO_API_KEY]);
  if (brevoApiKey) {
    return sendViaBrevo(options, brevoApiKey);
  }
  return sendViaSmtp(options);
};

module.exports = sendEmail;
