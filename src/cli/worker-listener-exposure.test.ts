import { expect, it } from "vitest";
import { assertWorkerListenerExposure, isLiteralLoopback, WORKER_LISTENER_EXPOSED, WorkerListenerExposureError } from "./worker-listener-exposure";

const LOOPBACK = ["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1", "0:0:0:0:0:0:0:1", "0000::0001"];
const EXPOSED = ["0.0.0.0", "10.0.0.2", "192.168.1.5", "126.255.255.255", "128.0.0.1", "::", "0:0:0:0:0:0:0:0", "::2", "2001:db8::1", "fe80::1", "fe80::1%eth0", "::1%lo",
  "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:127.0.0.1", "::ffff:10.0.0.2", "::127.0.0.1",
  "localhost", "LOCALHOST", "localhost.", "worker.example", "127.0.0.1.example", "127.1", "2130706433", "0x7f.0.0.1", "[::1]", "127.0.0.1:443", " 127.0.0.1", ""];

it("takes only a literal address of 127.0.0.0/8 or ::1 for loopback", () => {
  expect(LOOPBACK.filter(host => !isLiteralLoopback(host))).toEqual([]);
  expect(EXPOSED.filter(isLiteralLoopback)).toEqual([]);
});

it("refuses an exposed listener in open mode only, unless the operator acknowledged it", () => {
  for (const mode of ["open", "token", "better-auth"] as const) {
    for (const host of LOOPBACK) for (const acknowledgeOpenModeExposure of [false, true]) {
      expect(assertWorkerListenerExposure({ host, acknowledgeOpenModeExposure }, mode), `${mode} ${host}`).toBe("closed");
    }
    for (const host of EXPOSED) {
      const check = (acknowledgeOpenModeExposure: boolean) => assertWorkerListenerExposure({ host, acknowledgeOpenModeExposure }, mode);
      if (mode === "open") {
        expect(() => check(false), host).toThrow(WorkerListenerExposureError);
        expect(check(true), host).toBe("acknowledged");
      } else expect([check(false), check(true)], `${mode} ${host}`).toEqual(["closed", "closed"]);
    }
  }
});

it("names the field and the alternatives in one fixed message without the address", () => {
  const error = (() => { try { assertWorkerListenerExposure({ host: "10.0.0.2", acknowledgeOpenModeExposure: false }, "open"); } catch (cause) { return cause as WorkerListenerExposureError; } })();
  expect(error).toMatchObject({ code: WORKER_LISTENER_EXPOSED });
  for (const part of [WORKER_LISTENER_EXPOSED, "listener.host", "127.0.0.1", "::1", "token or better-auth", "listener.acknowledgeOpenModeExposure: true"]) expect(error!.message).toContain(part);
  expect(error!.message).not.toContain("10.0.0.2");
});
