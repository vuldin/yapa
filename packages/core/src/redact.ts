/** Redact anything that looks like a JWT from text that may be shown or logged. */
export function redactTokens(text: string): string {
  return text.replace(/[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]*)?/g, '<token>');
}

/** Redact credentials embedded in URLs (userinfo and password query/DSN fields). */
export function redactUrlCredentials(text: string): string {
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1***@')
    .replace(/(^|[\s("'=:,;[{])([^\s/@:]+):([^\s/@]+)@/g, '$1***@')
    .replace(/([?&](?:password|pass|pwd)=)[^&\s]*/gi, '$1***')
    .replace(/(\b(?:password|passwd|pwd)['"]?\s*[:=]\s*)(['"]?)([^\s,;'"&]+)\2/gi, '$1***')
    .replace(/(\b(?:password|passwd|pwd)\s+)(?!(?:authentication|required|must|should|failed|missing|invalid|expired|for|is|was|policy|check|reset|rotation|changed|error|too|short|long)\b)(['"]?)([^\s,;'"&]+)\2/gi, '$1***');
}
