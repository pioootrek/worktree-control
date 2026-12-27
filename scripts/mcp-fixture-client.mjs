// Owned fixture client, not a proxy. Only private IPC carries session identity.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
let client, transport, sessionId, operations;
async function connect() {
  transport = new StreamableHTTPClientTransport(new URL(process.env.MCP_FIXTURE_ENDPOINT), {
    sessionId, requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_FIXTURE_TOKEN}` } },
  });
  client = new Client({ name: 'owned-resource-fixture', version: '1' });
  // A tool call is the session's first use; without one it would expire before the measurement ends.
  await client.connect(transport); await client.callTool({ name: 'session_describe', arguments: {} }); sessionId = transport.sessionId;
}
process.on('message', message => { void (async () => {
  let result;
  if (message.command === 'disconnect') await client.close();
  else if (message.command === 'reconnect') await connect();
  else if (message.command === 'delete') { await transport.terminateSession(); await client.close(); }
  else if (message.command === 'open-operations') {
    // The crash must drop both clients. Only the parent keeps their handles for DELETE.
    const connection = new StreamableHTTPClientTransport(new URL(process.env.MCP_FIXTURE_ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_FIXTURE_TOKEN}` } },
    });
    operations = new Client({ name: 'owned-resource-operations', version: '1' });
    await operations.connect(connection);
    result = connection.sessionId;
  }
  else if (message.command === 'operation') result = await operations.callTool(message.args);
  else if (message.command === 'list') result = await client.listTools();
  else return;
  process.send?.({ id: message.id, result });
})().catch(() => process.send?.({ id: message.id, error: 'Fixture operation failed.' })); });
await connect();
process.send?.({ ready: true, sessionId });
