import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import http from "http";
import { AddressInfo } from "net";
import { io as ioClient, Socket } from "socket.io-client";
import { signAppToken } from "../src/developer/tokens";

/**
 * Developer-app sockets in long calls: a token bound to a device gives the socket a stable device id
 * (reconnects / reloads keep the call), and "auth:refresh" replaces the token of a live connection so
 * it is not closed when the first token expires. Token state checks (app, grant, user) are stubbed:
 * signatures, claims and the socket lifecycle are real.
 */
vi.mock("../src/developer/app.service", async (orig) => {
    const real: any = await orig();
    const { verifyAppTokenSignature } = await import("../src/developer/tokens");
    return {
        ...real,
        recordUsage: () => undefined,
        verifyUserToken: async (token: string) => {
            const c = verifyAppTokenSignature(token);
            return { userId: c.sub, tenantId: null, role: "member", app: { appId: c.app, scopes: c.scp, quotas: { maxConnections: 100 } } };
        },
    };
});

const APP = "64b000000000000000000001";
const SCOPES = ["realtime:connect", "calls:read", "calls:write"];
function token(opts: { sub?: string; dev?: string; expiresInS?: number; scopes?: string[] } = {}) {
    const ttl = 60;
    const now = Date.now() - (ttl - (opts.expiresInS ?? ttl)) * 1000;
    return signAppToken({ sub: opts.sub ?? "64b0000000000000000000aa", app: APP, env: "development", tid: null, scp: opts.scopes ?? SCOPES, tv: 1, gid: "64b0000000000000000000bb", gv: 1, ...(opts.dev ? { dev: opts.dev } : {}) }, ttl, now).token;
}

let server: http.Server, port = 0, ioServer: any;
const open: Socket[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const connect = (tok: string, deviceId?: string) => new Promise<Socket>((resolve, reject) => {
    const s = ioClient(`http://localhost:${port}`, { auth: { token: tok, ...(deviceId ? { deviceId } : {}) }, transports: ["websocket"], forceNew: true, reconnection: false });
    open.push(s);
    s.once("connect", () => resolve(s));
    s.once("connect_error", reject);
});
const serverSide = (s: Socket) => ioServer.sockets.sockets.get(s.id);
const ack = (s: Socket, event: string, payload: unknown) =>
    Promise.race([new Promise<any>((resolve) => s.emit(event, payload, resolve)), sleep(1500).then(() => ({ noAnswer: true }))]);

beforeAll(async () => {
    const { startRealtime } = await import("../src/realtime");
    server = http.createServer();
    ioServer = startRealtime(server, "*");
    await new Promise<void>((r) => server.listen(0, r));
    port = (server.address() as AddressInfo).port;
});
// The server allows 5 sockets per app user: close each test's sockets
afterEach(async () => {
    open.splice(0).forEach((s) => s.close());
    await sleep(100);
});
afterAll(async () => {
    open.forEach((s) => s.close());
    ioServer?.close();
});

describe("app socket device id", () => {
    it("comes from the token's device claim, namespaced by app", async () => {
        const s = await connect(token({ dev: "phone-1234abcd" }));
        expect(serverSide(s).data.deviceId).toBe(`app:${APP}:phone-1234abcd`);
    });
    it("stays the same across reconnects of that device", async () => {
        const a = await connect(token({ dev: "phone-1234abcd" }));
        const id = serverSide(a).data.deviceId;
        a.close();
        const b = await connect(token({ dev: "phone-1234abcd" }));
        expect(serverSide(b).data.deviceId).toBe(id);
    });
    it("falls back to a valid handshake deviceId, else the socket id", async () => {
        const a = await connect(token(), "tab-abcdefgh");
        expect(serverSide(a).data.deviceId).toBe(`app:${APP}:tab-abcdefgh`);
        const b = await connect(token(), "bad id!");
        expect(serverSide(b).data.deviceId).toBe(serverSide(b).id);
    });
    it("rejects a malformed device claim at signature level", async () => {
        await expect(connect(token({ dev: "x" }))).rejects.toThrow();
    });
});

describe("token refresh on a live connection", () => {
    it("without a refresh the socket is closed when its token expires", async () => {
        const s = await connect(token({ expiresInS: 2 }));
        const closed = new Promise<string>((r) => s.once("disconnect", r));
        expect(await Promise.race([closed, sleep(4000).then(() => "still open")])).toBe("io server disconnect");
    });
    it("a refresh with a new token keeps it open past the first token's expiry", async () => {
        const s = await connect(token({ dev: "phone-1234abcd", expiresInS: 2 }));
        let closed = false;
        s.on("disconnect", () => (closed = true));
        const r = await ack(s, "auth:refresh", { token: token({ dev: "phone-1234abcd" }) });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        await sleep(3500);
        expect(closed).toBe(false);
        expect(s.connected).toBe(true);
    });
    it("refuses a token for another user, device or scope set (and the old expiry still applies)", async () => {
        const s = await connect(token({ dev: "phone-1234abcd", expiresInS: 3 }));
        const answers = await Promise.all([
            ack(s, "auth:refresh", { token: token({ dev: "phone-1234abcd", sub: "64b0000000000000000000cc" }) }),
            ack(s, "auth:refresh", { token: token({ dev: "laptop-99999999" }) }),
            ack(s, "auth:refresh", { token: token({ dev: "phone-1234abcd", scopes: ["realtime:connect"] }) }),
            ack(s, "auth:refresh", { token: "nonsense" }),
        ]);
        answers.forEach((a) => expect(a.error, JSON.stringify(a)).toBeTruthy());
        const closed = new Promise<string>((r) => s.once("disconnect", r));
        expect(await Promise.race([closed, sleep(4000).then(() => "still open")])).toBe("io server disconnect");
    });
});
