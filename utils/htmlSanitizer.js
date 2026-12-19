function decodeHtmlEntitiesForCheck(str) {
  return String(str || '')
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n');
}

function isSafeUrl(url, { allowEmpty = false, allowHash = true } = {}) {
  if (url === undefined || url === null) return allowEmpty;
  if (typeof url !== 'string') return false;
  if (/[\u0000-\u001F\u007F]/.test(url)) return false;

  const trimmed = url.trim();
  if (!trimmed) return allowEmpty;

  // Reject protocol-relative URLs (//evil.com)
  if (trimmed.startsWith('//')) return false;

  const normalizedForScheme = decodeHtmlEntitiesForCheck(trimmed)
    .replace(/[\s\u0000-\u001F\u007F]+/g, '')
    .toLowerCase();

  if (
    normalizedForScheme.startsWith('javascript:') ||
    normalizedForScheme.startsWith('vbscript:') ||
    normalizedForScheme.startsWith('data:') ||
    normalizedForScheme.startsWith('file:')
  ) {
    return false;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
    } catch (_) {
      return false;
    }
  }

  if (trimmed.startsWith('#')) {
    return allowHash;
  }

  // Allow relative paths (e.g., shop.html?category=..., ./blog.html, /deals.html)
  // Reject any explicit URI scheme before the first '/', '?', or '#'
  const beforeDelimiter = normalizedForScheme.split(/[/?#]/)[0];
  if (beforeDelimiter.includes(':')) {
    return false;
  }

  return true;
}

function isSafeCssColor(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/[;{}<>]|url\s*\(|expression\s*\(/i.test(trimmed)) return false;
  return (
    /^#[0-9a-fA-F]{3,8}$/.test(trimmed) ||
    /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(trimmed) ||
    /^[a-zA-Z]{3,20}$/.test(trimmed)
  );
}

function sanitizeAttributeUri(attrName, quote, rawVal) {
  const decoded = decodeHtmlEntitiesForCheck(rawVal);
  const compact = decoded.replace(/[\s\u0000-\u001F\u007F]+/g, '').toLowerCase();
  if (
    compact.startsWith('javascript:') ||
    compact.startsWith('vbscript:') ||
    compact.startsWith('data:') ||
    compact.startsWith('file:')
  ) {
    return attrName.toLowerCase() === 'href' ? ' href="#"' : '';
  }
  const q = quote || '"';
  return ` ${attrName}=${q}${rawVal}${q}`;
}

function sanitizeHtml(input) {
  if (!input || typeof input !== 'string') return '';

  let cleaned = input;
  let previous;
  const dangerousBlockTags = ['script', 'iframe', 'object', 'applet', 'style', 'form', 'template', 'svg'];
  const dangerousVoidTags = ['script', 'iframe', 'object', 'embed', 'applet', 'base', 'meta', 'link', 'form', 'style', 'template', 'svg'];

  // Iterate until stable to prevent nested bypasses like <scr<script>ipt>
  do {
    previous = cleaned;

    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, '');

    for (const tag of dangerousBlockTags) {
      const pairRegex = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
      cleaned = cleaned.replace(pairRegex, '');
    }

    for (const tag of dangerousVoidTags) {
      const openOrUnclosedRegex = new RegExp(`<\\/?${tag}\\b[^>]*>?`, 'gi');
      cleaned = cleaned.replace(openOrUnclosedRegex, '');
    }

    // Remove inline event handlers (quoted double, single, or unquoted) and srcdoc
    cleaned = cleaned.replace(
      /\s+(?:on[a-z0-9_-]+|srcdoc)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
      ''
    );
    cleaned = cleaned.replace(/\s+on[a-z0-9_-]+(?=[\s/>])/gi, '');

    // Sanitize dangerous URI schemes in href/src/action/formaction/poster/xlink:href
    cleaned = cleaned.replace(
      /\s+(href|src|action|formaction|poster|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
      (_match, attr, dq, sq, uq) => {
        const val = dq !== undefined ? dq : sq !== undefined ? sq : uq || '';
        const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
        return sanitizeAttributeUri(attr, quote, val);
      }
    );

    // Strip unsafe CSS expression/javascript/url() inside inline style attributes
    cleaned = cleaned.replace(
      /\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (_match, dq, sq) => {
        const val = dq !== undefined ? dq : sq || '';
        const decoded = decodeHtmlEntitiesForCheck(val);
        if (/(?:expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|url\s*\()/i.test(decoded)) {
          return '';
        }
        const quote = dq !== undefined ? '"' : "'";
        return ` style=${quote}${val}${quote}`;
      }
    );

    // Strip any remaining bare or obfuscated javascript:/vbscript: scheme strings
    cleaned = cleaned.replace(
      /(?:j[\s\u0000-\u001F]*a[\s\u0000-\u001F]*v[\s\u0000-\u001F]*a[\s\u0000-\u001F]*s[\s\u0000-\u001F]*c[\s\u0000-\u001F]*r[\s\u0000-\u001F]*i[\s\u0000-\u001F]*p[\s\u0000-\u001F]*t|v[\s\u0000-\u001F]*b[\s\u0000-\u001F]*s[\s\u0000-\u001F]*c[\s\u0000-\u001F]*r[\s\u0000-\u001F]*i[\s\u0000-\u001F]*p[\s\u0000-\u001F]*t)[\s\u0000-\u001F]*(?::|&colon;|&#0*58;|&#x0*3a;)/gi,
      ''
    );
  } while (cleaned !== previous);

  return cleaned.trim();
}

function stripHtmlTags(input) {
  if (input === undefined || input === null) return '';
  const safe = sanitizeHtml(String(input));
  return safe.replace(/<[^>]*>/g, '').trim();
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

module.exports = {
  isSafeUrl,
  isSafeCssColor,
  sanitizeHtml,
  stripHtmlTags,
  slugify
};
