/** Independent D3-12 catalogue expectations in operation ID order. */
export const EXPECTED_REMOTE_IDS = ["remote_verification.cancel", "remote_verification.get", "remote_verification.get_logs", "remote_verification.list", "remote_verification.submit", "worker.poll", "worker.register", "worker.report"];
/** The worker's own protocol: on its listener alone, and no tool. */
export const EXPECTED_WORKER_PROTOCOL_IDS = ["worker.poll", "worker.report"];
/** What every authority lists, after the registration tools and before the role tools. */
export const REMOTE_TOOLS = ["remote_verification_cancel", "remote_verification_get", "remote_verification_get_logs", "remote_verification_list", "remote_verification_submit"];
/** What full authority lists besides, at the end of the catalogue. */
export const WORKER_TOOLS = ["worker_register"];
