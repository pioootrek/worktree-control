/**
 * Notice shown on the sign-in screen after the session ends: an enrollment, a self-disable or a recovery of one's own
 * password that ended every session, or a plain session loss.
 * Each key needs a tone in the sign-in form; only a confirmed effect is presented as a success.
 */
export type SessionLostNotice = "account.sessionLost" | "account.totpEnrolled" | "account.passkeyEnrolled" | "accountAdmin.selfDisabled"
  | "accountAdmin.selfDisableUncertain" | "accountAdmin.provider.selfRecovered" | "accountAdmin.provider.selfRecoverUncertain";
