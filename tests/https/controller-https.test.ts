import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createConnection, createServer } from "node:net";
import type { TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { chromium, expect as pwExpect } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { translate } from "../../src/i18n/messages";
import { mainNavigation } from "../ui/shell-actions";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const caddyBinary = process.env.CADDY_BIN!;
const syntheticMarker = "https-fixture-marker-not-a-credential";

interface RunningProcess {
  child: ChildProcess;
  output(): string;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a fixture port.");
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

async function portOpen(port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (open: boolean) => { socket.destroy(); resolveProbe(open); };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitFor<T>(read: () => Promise<T | null>, message: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null) return value;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(message);
}

function startProcess(executable: string, args: string[], environment: NodeJS.ProcessEnv): RunningProcess {
  let output = "";
  const child = spawn(executable, args, {
    cwd: repositoryRoot,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

async function stopProcess(process: RunningProcess | null): Promise<void> {
  if (!process || process.child.exitCode !== null || process.child.signalCode !== null) return;
  process.child.kill("SIGTERM");
  await waitFor(async () => process.child.exitCode !== null || process.child.signalCode !== null ? true : null, "Fixture process did not stop.");
}

async function createCertificateAuthority(directory: string): Promise<{ certificate: string; key: string }> {
  const certificate = join(directory, "fixture-ca.crt");
  const key = join(directory, "fixture-ca.key");
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", certificate, "-days", "2", "-sha256", "-subj", "/CN=Worktree Control HTTPS Fixture CA",
  ]);
  return { certificate, key };
}

async function createServerCertificate(
  directory: string,
  ca: { certificate: string; key: string },
  name: string,
  serial: number,
  days: number,
): Promise<{ certificate: string; key: string }> {
  const certificate = join(directory, `${name}.crt`);
  const key = join(directory, `${name}.key`);
  const request = join(directory, `${name}.csr`);
  const extensions = join(directory, `${name}.ext`);
  await writeFile(extensions, "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:switcher.localhost\n");
  await execFileAsync("openssl", [
    "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", request, "-sha256", "-subj", "/CN=switcher.localhost",
  ]);
  await execFileAsync("openssl", [
    "x509", "-req", "-in", request, "-CA", ca.certificate, "-CAkey", ca.key,
    "-set_serial", String(serial), "-out", certificate, "-days", String(days), "-sha256", "-extfile", extensions,
  ]);
  return { certificate, key };
}

function caddyfile(options: {
  publicPort: number;
  backendPort: number;
  certificate: string;
  key: string;
  accessLog: string;
}): string {
  return `{
  admin off
  auto_https disable_redirects
  log default {
    format filter {
      request>headers>X-Worktree-Control-Token delete
      request>headers>X-Worktree-Switcher-Token delete
    }
  }
}

https://switcher.localhost:${options.publicPort} {
  tls ${options.certificate} ${options.key}
  log {
    output file ${options.accessLog}
    format filter {
      request>headers>X-Worktree-Control-Token delete
      request>headers>X-Worktree-Switcher-Token delete
    }
  }
  reverse_proxy 127.0.0.1:${options.backendPort}
}
`;
}

async function secureRequest(options: {
  port: number;
  ca?: Buffer;
  servername?: string;
  path?: string;
  method?: string;
  token?: string;
  origin?: string;
  body?: string;
}): Promise<{ status: number; body: string; fingerprint: string }> {
  return new Promise((resolveRequest, reject) => {
    const request = httpsRequest({
      hostname: "127.0.0.1",
      port: options.port,
      servername: options.servername ?? "switcher.localhost",
      path: options.path ?? "/",
      method: options.method ?? "GET",
      ca: options.ca,
      headers: {
        Host: `switcher.localhost:${options.port}`,
        ...(options.token ? { "X-Worktree-Control-Token": options.token } : {}),
        ...(options.origin ? { Origin: options.origin } : {}),
        ...(options.body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(options.body) } : {}),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      const peer = (response.socket as TLSSocket).getPeerCertificate();
      const fingerprint = peer.raw ? createHash("sha256").update(peer.raw).digest("hex") : "";
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        resolveRequest({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          fingerprint,
        });
      });
    });
    request.once("error", reject);
    request.end(options.body);
  });
}

/** One `events.subscribe` request: a stream answers with its first frame while it is still open, a refusal with its body. */
async function openEventStream(options: { port: number; ca: Buffer; token: string; origin: string }): Promise<{ status: number; text: string; open: boolean; close(): void }> {
  return new Promise((resolveStream, reject) => {
    const body = "{}";
    const request = httpsRequest({
      hostname: "127.0.0.1",
      port: options.port,
      servername: "switcher.localhost",
      path: "/api/operations/events.subscribe",
      method: "POST",
      agent: false,
      ca: options.ca,
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Host: `switcher.localhost:${options.port}`,
        Origin: options.origin,
        "X-Worktree-Control-Token": options.token,
      },
    }, (response) => {
      let text = "";
      const answer = () => {
        // A held stream must stay open until its client closes it.
        request.setTimeout(0);
        resolveStream({ status: response.statusCode ?? 0, text, open: !response.complete, close: () => request.destroy() });
      };
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
        if (text.includes("\n\n")) answer();
      });
      response.once("end", answer);
      response.once("error", reject);
    });
    request.setTimeout(10_000, () => request.destroy(new Error("The event stream sent nothing through the proxy.")));
    // After the stream is resolved this only absorbs the reset that `close` causes.
    request.on("error", reject);
    request.end(body);
  });
}

describe("controller HTTPS through Caddy", () => {
  let directory = "";
  let controller: RunningProcess | null = null;
  let caddy: RunningProcess | null = null;

  beforeAll(async () => {
    const version = await execFileAsync(caddyBinary, ["version"]);
    expect(version.stdout.trim()).toMatch(/^v2\.11\.3(?:\s|$)/);
    directory = await mkdtemp(join(tmpdir(), "worktree-control-https-"));
  });

  afterAll(async () => {
    await stopProcess(caddy);
    await stopProcess(controller);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("keeps the access page, API, SSE and local CLI available without plaintext downgrade or secret logging", async () => {
    const backendPort = await freePort();
    const publicPort = await freePort();
    const unusedPort = await freePort();
    const data = join(directory, "data");
    const state = join(directory, "state");
    const caddyData = join(directory, "caddy-data");
    const caddyConfig = join(directory, "Caddyfile");
    const accessLog = join(directory, "caddy-access.log");
    await Promise.all([mkdir(data, { mode: 0o700 }), mkdir(state, { mode: 0o700 }), mkdir(caddyData)]);
    const ca = await createCertificateAuthority(directory);
    const firstCertificate = await createServerCertificate(directory, ca, "server-first", 101, 2);
    const replacementCertificate = await createServerCertificate(directory, ca, "server-replacement", 102, 2);
    const expiredCertificate = await createServerCertificate(directory, ca, "server-expired", 103, 0);
    const publicOrigin = `https://switcher.localhost:${publicPort}`;
    const controlledEnvironment: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production" };
    const controllerArguments = [
      join(repositoryRoot, "dist/cli/index.js"), "start", "--service-mode", "--no-open", "--no-mcp",
      "--host", "127.0.0.1", "--port", String(backendPort),
      "--data-dir", data, "--state-dir", state, "--browse-root", directory, "--web-root", join(repositoryRoot, "out"),
    ];
    const generated = await execFileAsync(process.execPath, [
      join(repositoryRoot, "dist/cli/index.js"), "auth", "token", "generate", "--data-dir", data, "--state-dir", state,
    ], { env: controlledEnvironment });
    const token = (JSON.parse(generated.stdout) as { token: string }).token;
    controller = startProcess(process.execPath, controllerArguments, controlledEnvironment);
    const directAccess = await waitFor(async () => {
      try {
        return JSON.parse(await readFile(join(state, "service-access.json"), "utf8")) as { accessUrl: string };
      } catch {
        return null;
      }
    }, "Direct controller did not publish its access record.");
    expect(new URL(directAccess.accessUrl).origin).toBe(`http://127.0.0.1:${backendPort}`);
    await stopProcess(controller);
    controller = startProcess(process.execPath, [...controllerArguments, "--public-url", publicOrigin], controlledEnvironment);
    const access = await waitFor(async () => {
      try {
        const current = JSON.parse(await readFile(join(state, "service-access.json"), "utf8")) as {
          pid: number; accessUrl: string; localDashboardEndpoint: string; publicDashboardEndpoint: string;
        };
        return current.publicDashboardEndpoint === publicOrigin ? current : null;
      } catch {
        if (controller?.child.exitCode !== null) throw new Error(`Controller exited early.\n${controller?.output()}`);
        return null;
      }
    }, "Controller did not publish its access record.");
    expect(access.localDashboardEndpoint).toBe(`http://127.0.0.1:${backendPort}`);
    expect(access.publicDashboardEndpoint).toBe(publicOrigin);
    expect((await stat(join(state, "service-access.json"))).mode & 0o777).toBe(0o600);
    // Token mode never publishes a secret in the access record.
    expect(new URL(access.accessUrl).hash).toBe("");

    await expect(secureRequest({ port: publicPort })).rejects.toThrow();
    expect(await fetch(`http://127.0.0.1:${backendPort}/`).then((response) => response.status)).toBe(200);

    const startCaddy = async (backend: number, certificate = firstCertificate) => {
      await writeFile(caddyConfig, caddyfile({ publicPort, backendPort: backend, certificate: certificate.certificate, key: certificate.key, accessLog }));
      await execFileAsync(caddyBinary, ["validate", "--config", caddyConfig, "--adapter", "caddyfile"], {
        env: { ...controlledEnvironment, XDG_DATA_HOME: caddyData, XDG_CONFIG_HOME: join(directory, "caddy-config") },
      });
      caddy = startProcess(caddyBinary, ["run", "--config", caddyConfig, "--adapter", "caddyfile"], {
        ...controlledEnvironment,
        XDG_DATA_HOME: caddyData,
        XDG_CONFIG_HOME: join(directory, "caddy-config"),
      });
      await waitFor(async () => {
        try {
          await secureRequest({ port: publicPort, ca: await readFile(ca.certificate) });
          return true;
        } catch {
          if (caddy?.child.exitCode !== null) throw new Error(`Caddy exited early.\n${caddy?.output()}`);
          return null;
        }
      }, "Caddy did not become ready.");
    };

    await startCaddy(backendPort);
    const caContents = await readFile(ca.certificate);
    const landing = await secureRequest({ port: publicPort, ca: caContents, path: `/?marker=${syntheticMarker}` });
    expect(landing.status).toBe(200);
    expect(landing.body).toContain("Worktree Control");

    const projectList = { port: publicPort, ca: caContents, path: "/api/operations/project.list", method: "POST", token, origin: publicOrigin, body: "{}" };
    const listed = await secureRequest(projectList);
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toEqual({ items: [], nextCursor: null });
    const foreignRead = await secureRequest({ ...projectList, origin: "https://attacker.invalid" });
    expect(foreignRead.status).toBe(403);
    const mutation = await secureRequest({
      port: publicPort,
      ca: caContents,
      path: "/api/operations/capacity.set",
      method: "POST",
      token,
      origin: publicOrigin,
      body: JSON.stringify({ enabled: true, limit: 2 }),
    });
    expect(mutation.status).toBe(200);
    // The first frame passes the proxy while the stream stays open. The installation may hold 16 streams, so the next
    // one is refused until the controller saw one client leave through the proxy.
    const subscribe = () => openEventStream({ port: publicPort, ca: caContents, token, origin: publicOrigin });
    const streams = await Promise.all(Array.from({ length: 16 }, subscribe));
    for (const stream of streams) {
      expect(stream).toMatchObject({ status: 200, open: true });
      expect(stream.text).toMatch(/^event: ready\n/);
    }
    const refused = await subscribe();
    expect([refused.status, JSON.parse(refused.text)]).toMatchObject([503, { error: { reason: "too_many_streams" } }]);
    streams.pop()!.close();
    const reopened = await waitFor(async () => {
      const stream = await subscribe();
      return stream.status === 200 ? stream : null;
    }, "Closing a client did not end its event stream behind the proxy.");
    expect(reopened.text).toMatch(/^event: ready\n/);
    for (const stream of [...streams, reopened]) stream.close();

    // The local CLI behind the public HTTPS origin: `projects list` and doctor's project reads both go through the
    // controller's private socket, without any token.
    const cli = await execFileAsync(process.execPath, [
      join(repositoryRoot, "dist/cli/index.js"), "projects", "list", "--data-dir", data, "--state-dir", state,
    ], { env: controlledEnvironment });
    expect(JSON.parse(cli.stdout)).toEqual({ items: [], nextCursor: null });
    const doctor = await execFileAsync(process.execPath, [
      join(repositoryRoot, "dist/cli/index.js"), "doctor", "--data-dir", data, "--state-dir", state,
    ], { env: controlledEnvironment });
    expect(doctor.stdout).toContain("OK  Application state (controller); registered projects: 0");
    // The legacy `project list` is removed without an alias, also with a token in the environment.
    const removed = await execFileAsync(process.execPath, [
      join(repositoryRoot, "dist/cli/index.js"), "project", "list", "--json", "--data-dir", data, "--state-dir", state,
    ], { env: { ...controlledEnvironment, WORKTREE_CONTROL_TOKEN: token } }).then(() => null, (error: { code?: number; stdout?: string; stderr?: string }) => error);
    expect(removed).toMatchObject({ code: 1, stdout: "" });
    expect(removed?.stderr?.trim()).toBe("project list was removed. Use: projects list");

    await expect(secureRequest({ port: publicPort, ca: caContents, servername: "wrong.localhost" })).rejects.toThrow();
    await expect(secureRequest({ port: publicPort })).rejects.toThrow();
    const plaintext = await fetch(`http://127.0.0.1:${publicPort}/`);
    expect(plaintext.status).toBe(400);
    expect(await plaintext.text()).not.toContain("Worktree Control");

    const firstFingerprint = listed.fingerprint;
    await stopProcess(caddy);
    caddy = null;
    await expect(secureRequest({ port: publicPort, ca: caContents })).rejects.toThrow();
    expect(controller.child.exitCode).toBeNull();
    await startCaddy(backendPort, replacementCertificate);
    const replacement = await secureRequest(projectList);
    expect(replacement.status).toBe(200);
    expect(replacement.fingerprint).not.toBe(firstFingerprint);
    expect(access.pid).toBe(controller.child.pid);

    await stopProcess(caddy);
    caddy = null;
    await startCaddy(unusedPort, replacementCertificate);
    const unavailableBackend = await secureRequest(projectList);
    expect(unavailableBackend.status).toBe(502);
    await stopProcess(caddy);
    caddy = null;

    await writeFile(caddyConfig, caddyfile({
      publicPort,
      backendPort,
      certificate: expiredCertificate.certificate,
      key: expiredCertificate.key,
      accessLog,
    }));
    await execFileAsync(caddyBinary, ["validate", "--config", caddyConfig, "--adapter", "caddyfile"], {
      env: { ...controlledEnvironment, XDG_DATA_HOME: caddyData, XDG_CONFIG_HOME: join(directory, "caddy-config") },
    });
    caddy = startProcess(caddyBinary, ["run", "--config", caddyConfig, "--adapter", "caddyfile"], {
      ...controlledEnvironment,
      XDG_DATA_HOME: caddyData,
      XDG_CONFIG_HOME: join(directory, "caddy-config"),
    });
    await waitFor(async () => {
      if (await portOpen(publicPort)) return true;
      if (caddy?.child.exitCode !== null) throw new Error(`Caddy rejected the expired fixture unexpectedly.\n${caddy?.output()}`);
      return null;
    }, "Expired-certificate fixture did not start.");
    await expect(secureRequest({ port: publicPort, ca: caContents })).rejects.toThrow();
    const expiredPlaintext = await fetch(`http://127.0.0.1:${publicPort}/`);
    expect(expiredPlaintext.status).toBe(400);
    expect(await expiredPlaintext.text()).not.toContain("Worktree Control");
    await stopProcess(caddy);
    caddy = null;
    await startCaddy(backendPort, replacementCertificate);

    const certificate = new X509Certificate(await readFile(replacementCertificate.certificate));
    const spki = certificate.publicKey.export({ type: "spki", format: "der" });
    const spkiHash = createHash("sha256").update(spki).digest("base64");
    let browserConsole = "";
    const browser = await chromium.launch({
      args: [
        `--ignore-certificate-errors-spki-list=${spkiHash}`,
        "--host-resolver-rules=MAP switcher.localhost 127.0.0.1",
      ],
    });
    try {
      const page = await browser.newPage();
      const requests: Array<{ url: string; headers: string; body: string }> = [];
      page.on("request", (request) => {
        requests.push({ url: request.url(), headers: JSON.stringify(request.headers()), body: request.postData() ?? "" });
      });
      page.on("console", (message) => { browserConsole += `${message.text()}\n`; });
      page.on("pageerror", (error) => { browserConsole += `${error.message}\n`; });
      const dashboard = page.getByRole("heading", { name: translate("en", "empty.title"), exact: true });
      const field = page.getByLabel(translate("en", "access.token"), { exact: true });

      // A sign-in link of an earlier version, with a token the controller accepts, signs nobody in.
      await page.goto(`${publicOrigin}/#token=${encodeURIComponent(token)}`);
      await page.getByRole("heading", { name: translate("en", "access.title"), exact: true }).waitFor({ state: "visible" });
      await pwExpect(page.locator("[data-retired-link]")).toHaveText(translate("en", "access.retiredLink"));
      await pwExpect(field).toHaveValue("");
      await pwExpect(page).toHaveURL(`${publicOrigin}/`);
      await pwExpect(dashboard).toHaveCount(0);
      await pwExpect(mainNavigation(page)).toHaveCount(0);
      expect(await page.content()).not.toContain(token);
      expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]))).not.toContain(token);
      // The page asked the controller what it needs, and no request carried the token of the link.
      expect(requests.map(({ url }) => new URL(url).pathname)).toContain("/api/operations/session.describe");
      expect(requests.filter((request) => Object.values(request).some((part) => part.includes(token)))).toEqual([]);

      // Typing the token is not enough; submitting it signs in through the proxy.
      await field.fill(token);
      await pwExpect(dashboard).toHaveCount(0);
      expect(requests.filter((request) => request.headers.includes(token))).toEqual([]);
      await page.getByRole("button", { name: translate("en", "access.submit"), exact: true }).click();
      await dashboard.waitFor({ state: "visible" });
      await pwExpect(mainNavigation(page)).toBeVisible();
      await pwExpect(field).toHaveCount(0);
      const browserUrl = new URL(page.url());
      expect(browserUrl.origin).toBe(publicOrigin);
      expect(browserUrl.hash).toBe("");
      expect(browserUrl.href).not.toContain(token);
      // The token travels in the authorization header alone, never in an address or a body.
      expect(requests.some((request) => request.headers.includes(`Bearer ${token}`))).toBe(true);
      expect(requests.filter(({ url, body }) => url.includes(token) || body.includes(token))).toEqual([]);
    } finally {
      await browser.close();
    }

    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    const diagnostics = `${controller.output()}\n${caddy!.output()}\n${await readFile(accessLog, "utf8")}`;
    expect(diagnostics).toContain(syntheticMarker);
    expect(diagnostics).not.toContain(token);
    expect(browserConsole).not.toContain(token);
  });
});
