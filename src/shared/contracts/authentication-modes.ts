/** Installation authentication modes, for code that needs no other part of the authorization contract. Imports nothing. */

/** Target modes. The former `legacy` mode is not part of the contract and accepts nothing. */
export const authenticationModes = Object.freeze(["open", "token", "better-auth"] as const);
export type AuthenticationMode = typeof authenticationModes[number];
