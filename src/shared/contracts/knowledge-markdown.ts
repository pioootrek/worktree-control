/**
 * Spellings shared by the Markdown export of a task context
 * (`modules/knowledge/knowledge-memory-service.ts`) and its release
 * projection (`modules/operations/knowledge-memory-projection.ts`), so both
 * check the same text.
 *
 * Record IDs come from imports and may hold almost any string: line breaks,
 * Markdown or HTML, `&knowledgeProject=` or unbalanced parentheses. These
 * helpers make an ID inert where the export writes it outside quoted prose.
 * Ordinary IDs keep their exact spelling.
 */

/** Percent-encoding of one character as UTF-8 bytes, `!'()*~` included. Throws `URIError` on a lone surrogate, as `encodeURIComponent` does. */
const percent = (char: string) => encodeURIComponent(char).replace(/[!'()*~]/g, mark => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * A record ID as a line of the export spells it. Every character outside the
 * record ID alphabet (`A-Z a-z 0-9 . _ : -`) is percent-encoded as UTF-8, `%`
 * included, so the text holds no line break, markup, `&`, `;` or parenthesis.
 * Two spellings of the alphabet are encoded as well: a `_` without a letter or
 * digit on both sides (it could open or close emphasis) and the dot of every
 * `www.` (a renderer autolinks it). `decodeURIComponent` returns the exact ID;
 * an ordinary ID (no such `_` or `www.`) reads as itself.
 */
export function knowledgeMarkdownId(id: string): string {
  return id.replace(/[^A-Za-z0-9._:-]/gu, percent)
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "%5F")
    .replace(/(www)\./gi, "$1%2E");
}

/**
 * A link target the export writes between `](` and `)`: an in-app href that
 * `knowledgeSourceHref` built. `encodeURIComponent` leaves `!'()*` in record
 * IDs, and a `)` would end the Markdown link early; those characters (and any
 * other outside the unreserved set, `%`, `?`, `&` and `=`) are percent-encoded.
 * Query values decode to the same project, tab and record.
 */
export function knowledgeMarkdownLinkTarget(href: string): string {
  return href.replace(/[^A-Za-z0-9._~%?&=-]/gu, percent);
}
