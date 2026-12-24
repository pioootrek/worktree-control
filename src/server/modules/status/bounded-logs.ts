/** Known controller credential formats/fields only. Application log secrets require explicit consent. The oldest lines go first. */
export function boundedLogs(input: readonly string[], limit: number, priorTruncation = false, maxBytes = 15 * 1024) {
  const lines = input.slice(-limit).map(line => line.slice(0, 4000)
    .replace(/\b(?:wsi|wts)_[0-9a-f-]{36}_[0-9a-f]{1,64}\b/gi, "[controller-credential]")
    .replace(/((?:["']?)(?:authorization|cookie|set-cookie|signingSecret|verifierHash|__Secure-wtc\.(?:session_token|two_factor|passkey_challenge)|WORKTREE_(?:CONTROL|SWITCHER)_[A-Z_]*TOKEN)["']?\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi, "$1[redacted]")
    // A replacement can be longer than what it hides.
    .slice(0, 4000));
  let first = lines.length;
  for (let bytes = 2; first > 0; first--) {
    bytes += Buffer.byteLength(JSON.stringify(lines[first - 1])) + 1;
    if (bytes > maxBytes) break;
  }
  const truncated = priorTruncation || input.length > lines.length || first > 0 || input.some(line => line.length > 4000);
  return { lines: lines.slice(first), truncated, observedAt: new Date().toISOString() };
}
