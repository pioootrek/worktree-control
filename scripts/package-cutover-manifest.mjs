// The literals of the cutover acceptance about schema history: what a database of schema 28, 49 or 64 records, and the
// indexes a schema 64 database needs. Written out here, never read from a package or from the source at run time.

/** The schema of 0.1.0 and 0.1.1, the released schema the explicit upgrade starts from, and the candidate's schema. */
export const PRE_FENCE_SCHEMA = 28;
export const FENCED_SCHEMA = 49;
export const CANDIDATE_SCHEMA = 64;

/**
 * Every step that records its name and checksum: 28 to 49 are released, 50 to 64 are the frozen transition. The same
 * rows as `schema-freeze-manifest.test.ts`; this module's test compares the two. A change needs new release evidence.
 */
export const RECORDED_STEPS = Object.freeze([
  [28, "record-migration-provenance", "e6423bbc81bfb2c6811cf5983cdcbe007bfd28e9c9890d6dcf02ce9fb0428b6d"],
  [29, "test-run-phase-summary-history", "ff13b035609db518d54852ba17f9d5559457de4bc3b6eb2359476cbe7d9cd144"],
  [30, "verification-only-projects-and-godot", "b4eb5a956dd8c7d48dfceeaf7b09f3fa969305b55859ee61dc8b0ffbc1e04f7b"],
  [31, "project-test-preset-timeouts", "c33f0c0ea4b1b7aabd97fb4298b611deb9f7184fbdfcee135766a3165da393eb"],
  [32, "connected-remote-verification", "a02cc0c27b28451f3194606acfcca78e8789a9b8b8c4a3893050604266a7c059"],
  [33, "knowledge-task-current-state", "5ad613c1f4be7164478a390deb1a13a822fe8016337b4f9c55518446d5212a63"],
  [34, "encrypted-dev-environment-vault", "f4b73ed20e6be43512d39d7ebc782f96740cead8ace484328f93f83dcc475824"],
  [35, "knowledge-scoped-role-bindings", "caf98cb33af770313935f183bedc9b12c973eb65a5da5d629361c27ff9c172ba"],
  [36, "scoped-agent-runtime-access", "7b99033b1661c490e24114ae6fd7641b722f7b71ee448035fc12a96ecd89724c"],
  [37, "project-configuration-revision", "4ccd035a264287429aaba6ce2d99b6a4878024b1369981763f9c59cfa2af7507"],
  [38, "authentication-provider-storage", "33c34c43967fb710a04a976eebc8638f6ea0ead1e320e71536fc2018d0eedae3"],
  [39, "provider-session-knowledge-history", "9ceb5de9d3b92456af9949bc1bf2ff46f79f490c893758de584df3ca6b254c50"],
  [40, "authentication-factor-storage", "66a61a2f56965d6004df5ff7b5be981194b85029599dde39f9db07a1f6785651"],
  [41, "authentication-session-issuance", "b816d8fecb31ed5709d3cfc01b62bf9702bcb812710615f880f084946fc70f94"],
  [42, "ordinary-human-principals", "634c6e5ccc2740a746f9e10fbdb7193ad5b046bc8004121ba14cee057b761cfd"],
  [43, "godot-web-runtime-preset", "ff79babfc2fd3bc2be4a36f903dc4cd1f2cc1677ff4d14a061c6dbd73b91e2c8"],
  [44, "test-run-requester", "820dd1893edba76533d60a2eab951cec2b9bac880ba07a139ba88257c5c5ad3f"],
  [45, "human-runtime-memberships", "7eaca5e6570853037aa42b777a8eb3c656e9d8b5f45f7c40a792fde98224bc6b"],
  [46, "provider-bound-human-runtime", "d4693bf7c9779f8ac4e290cacef4f2ca49325d03a1f8d1e196985b6688188721"],
  [47, "provider-bound-human-test-runs", "341867ece411b38b38fa2209477d17ef8024bd0b3568df5b5823b8c9fdb5e1ea"],
  [48, "provider-bound-human-configuration", "666f13a42118fc4d57379c3c1072f37c103e79f3f3f8ff156e781edf4f092d78"],
  [49, "external-security-checkpoint", "320f46981c17c44f4d14ee48298bd91f43d01ab78bf4162c607d2118f29486ae"],
  [50, "explicit-upgrade-marker", "3729afa0535eb5d867274036b1321511daaabb0221ca79d09904f3503b65aac3"],
  [51, "project-mapping-structure", "1c0afefd54f82635da94be7361bbe412ec76bbe49ff50a335ed8a248ea50bc85"],
  [52, "account-grants-structure", "8a65a27c2243118bd3f14dba323df6f00e3e6b608351c5c23463997a36115cff"],
  [53, "operation-idempotency-structure", "16db14856f49149a99d6fa0be85dda70a2e8ab8a2f9d530b6b251d751e53eae9"],
  [54, "security-fence-transaction-epoch", "73bc8f4a90dbe62d58f6e6f1f643d0c46175349bf73947b76b68e54cc2164443"],
  [55, "security-fence-operation-idempotency", "019f7c0afa60476beedf1881dbe4f3c5bef7dd9c5c00650865545f1aa6508d67"],
  [56, "reserved-operator-principal", "817410f310cf9f1d98057940f91f1b8d9ae3dfde7377cc10e898553b6635b68b"],
  [57, "owner-account-continuity", "ef0bb9a22bcd9c65f8d706b3b1f051038df333eca137a9217a01d1a65c39d6f9"],
  [58, "role-set-revisions", "00fc6106b06271ef28ae8e66a99390aa869c6e4c72a190e52defc459c9804d2a"],
  [59, "coordination-sessions", "e4874d783c5adf075e946f9fad1d53467d6f7aa69d89d568458fe6150337c937"],
  [60, "registration-claim-slots", "67bc0e4427581d234e6134461dad4de172a1d9b11b6f49ee6cc4748d031181e2"],
  [61, "claim-cutover", "41a634d15bb361ff08f7e9a1bd94dfff03b6a84c7db3d0f0d59d82a63b9a94e5"],
  [62, "test-run-origins", "628083d3e535b5089f74520ffce43f57c031fad0e9e6fce55c0f7da37d0ba77f"],
  [63, "remote-worker-registrations", "b1f006dcede69556198f69f91893ef59d0f4960f30aa9bd0aeb3a7cf170a5e5f"],
  [64, "knowledge-import-origins", "94c80f4d59c964f36b52d6af72767e151c2f971d7fa12add8d9a553c98e867af"],
].map(([version, name, checksum]) => Object.freeze({ version, name, checksum })));

/** The registry of a database at `schema`. Steps 1 to 27 predate the two columns and record neither. */
export function expectedRegistry(schema) {
  return [
    ...Array.from({ length: RECORDED_STEPS[0].version - 1 }, (_, index) => ({ version: index + 1, name: null, checksum: null })),
    ...RECORDED_STEPS.filter(step => step.version <= schema).map(step => ({ ...step })),
  ];
}
/** The structural steps an upgrade plan from `source` must hold: 15 from 49, and none once the fence act ran them. */
export const transitionSteps = source => RECORDED_STEPS.filter(step => step.version > source).map(step => ({ ...step }));

/**
 * The indexes that request history, claim history and claim ownership depend on, by name. An `sql` is the exact stored
 * text; the older ones without it only have to exist, unique where stated.
 */
export const REQUIRED_INDEXES = Object.freeze([
  { name: "remote_verification_requests_history", sql: "CREATE INDEX remote_verification_requests_history ON remote_verification_requests(project_id, identity_project_id, created_at, id)" },
  { name: "remote_verification_requests_history_submitter", sql: "CREATE INDEX remote_verification_requests_history_submitter ON remote_verification_requests(project_id, identity_project_id, requested_by, created_at, id)" },
  { name: "remote_verification_requests_history_worker", sql: "CREATE INDEX remote_verification_requests_history_worker ON remote_verification_requests(project_id, identity_project_id, worker_id, created_at, id)" },
  { name: "remote_verification_requests_history_worker_submitter", sql: "CREATE INDEX remote_verification_requests_history_worker_submitter ON remote_verification_requests(project_id, identity_project_id, worker_id, requested_by, created_at, id)" },
  { name: "remote_project_identities_parent", sql: "CREATE INDEX remote_project_identities_parent ON remote_project_identities(parent_project_id, id)" },
  { name: "claim_audit_history", sql: "CREATE INDEX claim_audit_history ON audit_events(project_id,id DESC) WHERE event_type GLOB 'claim.*'" },
  { name: "registration_claim_slots_claim", sql: "CREATE UNIQUE INDEX registration_claim_slots_claim ON registration_claim_slots(claim_id) WHERE claim_id IS NOT NULL" },
  { name: "registration_claim_slots_expiry", sql: "CREATE INDEX registration_claim_slots_expiry ON registration_claim_slots(expires_at) WHERE claim_id IS NOT NULL" },
  { name: "one_active_reservation_per_project", unique: true },
  { name: "remote_verification_requests_queue", unique: false },
  { name: "remote_verification_attempts_request", unique: false },
].map(index => Object.freeze(index)));

/** The older tables that the transition rebuilds with one exact text, whatever release created them. */
export const REBUILT_TABLES = Object.freeze(["remote_principals", "knowledge_history", "knowledge_import_batches",
  "remote_workers", "remote_verification_requests", "remote_verification_attempts"]);
