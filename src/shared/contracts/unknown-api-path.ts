/**
 * The whole answer of an API path that does not exist. It is one text for
 * every path, method, language and caller: anything that varied would say
 * something about the request, its credential or what is stored.
 */
export const UNKNOWN_API_PATH = Object.freeze({
  code: "not_found",
  error: "This API path does not exist. Operations are at /api/operations/{id}.",
});
