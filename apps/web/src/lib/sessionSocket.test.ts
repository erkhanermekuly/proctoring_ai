import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refresh = vi.fn(async () => true);
let expiresAt = Date.now() + 10 * 60_000;

vi.mock("../api", () => ({
  API_BASE: "/api/v1",
  auth: { getAccessToken: () => "token", getAccessExpiresAt: () => expiresAt },
  refreshAccessToken: () => refresh(),
}));

import { resetServerClock, serverClockOffsetMs } from "../proctoring/clock";
import { connectSessionSocket, type SocketStatus } from "./sessionSocket";

class FakeSocket {
  static instances: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    /* noop */
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  refresh.mockClear();
  expiresAt = Date.now() + 10 * 60_000;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("window", { location: { protocol: "http:", host: "localhost" } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetServerClock();
});

describe("session socket", () => {
  it("does not refresh the token when access is denied with a fresh token", () => {
    const statuses: SocketStatus[] = [];
    const dispose = connectSessionSocket("s1", { onMessage: vi.fn(), onStatus: (status) => statuses.push(status) });
    const [socket] = FakeSocket.instances;
    socket.onopen?.();
    socket.onclose?.({ code: 4401 });
    expect(refresh).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toBe("unauthorized");
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    dispose();
  });

  it("refreshes once after an authorised socket is closed with 4401 and syncs the clock", async () => {
    const onMessage = vi.fn();
    const dispose = connectSessionSocket("s1", { onMessage });
    const [socket] = FakeSocket.instances;
    socket.onopen?.();
    const serverTime = new Date(Date.now() - 120_000).toISOString();
    socket.onmessage?.({ data: JSON.stringify({ type: "auth.ok", server_time: serverTime }) });
    expect(Math.round(serverClockOffsetMs() / 1000)).toBe(-120);
    socket.onmessage?.({ data: JSON.stringify({ type: "ping", server_time: serverTime }) });
    expect(onMessage).not.toHaveBeenCalled();
    socket.onclose?.({ code: 4401 });
    await vi.advanceTimersByTimeAsync(300);
    expect(refresh).toHaveBeenCalledOnce();
    expect(FakeSocket.instances).toHaveLength(2);
    FakeSocket.instances[1].onopen?.();
    FakeSocket.instances[1].onclose?.({ code: 4401 });
    await vi.advanceTimersByTimeAsync(300);
    expect(refresh).toHaveBeenCalledOnce();
    dispose();
  });
});
