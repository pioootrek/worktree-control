/** Independent D3-7 catalogue expectations in operation ID order. */
export const EXPECTED_TEST_RUN_IDS = [
  "test_queue.read", "test_queue.set", "test_run.admin_inspect", "test_run.admin_stop",
  "test_run.cancel", "test_run.compare", "test_run.enqueue", "test_run.history_list",
  "test_run.logs", "test_run.lookup_intent", "test_run.metrics", "test_run.read", "test_run.summary", "test_run.wait",
];
export const TEST_RUN_TOOLS = EXPECTED_TEST_RUN_IDS.map(id => id.replace(".", "_"));
