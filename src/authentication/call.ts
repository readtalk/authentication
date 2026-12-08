import { Hono } from "hono";
import { cors } from "hono/cors";

// CallHandler — meets mode.
// This is a thin proxy to Cloudflare Calls (SFU + TURN).
// It only handles: credentials, session, tracks, renegotiate.
// It does NOT handle telephone-style calls: no create / accept /
// decline / end, no ringing, no call history. Ringing + roomState
// hidup di auth.ts (DATA_DO /ws), bukan di sini.
// Ada 2 mode di file ini:
//  - Mirror: POST /call/session -> POST /call/tracks (local) -> pull diri sendiri.
//  - Remote-mirror (/call/@B): POST /call/session -> POST /call/tracks
//    (local + remote) -> pull track lawan dari CALL_ROOM_STATE.
// Ending a mirror / call is local: close the PeerConnection, no server call.
// Penyesuaian: file ini gak diubah logikanya, cuma ditegasin biar
// frontend bisa kirim track remote (location: 'remote') + roomId.
export class CallHandler {
  private app: Hono = new Hono();
  private env: any;

  constructor(env: any) {
    this.env = env;
    this.setupRoutes();
  }

  // Read the user id from the Bearer token (OpenAuth session).
  // The token is already verified by the guard in front of this worker.
  // This only decodes the payload to know who is calling.
  private getUserId(c: any): string {
    const authHeader = c.req.header("Authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) return "";
    const token = authHeader.replace("Bearer ", "");
    try {
      const payload = JSON.parse(atob(token.split(".")[1]));
      return payload.properties?.id || payload.sub || "";
    } catch {
      return "";
    }
  }

  private requireUser(c: any): string | null {
    const userId = this.getUserId(c);
    if (!userId) {
      return null;
    }
    return userId;
  }

  private requireCallConfig(c: any): { appId: string; appSecret: string } | null {
    const appId = this.env.CALL_APP_ID;
    const appSecret = this.env.CALL_APP_ID_TOKEN;
    if (!appId || !appSecret) return null;
    return { appId, appSecret };
  }

  private setupRoutes() {
    this.app.use("*", cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["Content-Type", "Authorization"] }));

    // TURN credentials for NAT traversal.
    this.app.post("/call/credentials", async (c) => {
      const userId = this.requireUser(c);
      if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
      try {
        const keyId = this.env.CALL_TURN_KEY_ID;
        const apiToken = this.env.CALL_APP_ID_TOKEN;
        if (!keyId || !apiToken) {
          return c.json({ success: false, error: "Call service not configured" }, 500);
        }
        const response = await fetch(
          `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ ttl: 86400 }),
          }
        );
        if (!response.ok) throw new Error(`Cloudflare RTC error: ${response.status}`);
        const data: any = await response.json();
        const iceServers = data.result?.iceServers || data.iceServers || [];
        return c.json({ success: true, iceServers });
      } catch (e) {
        console.error("Call credentials error:", e);
        return c.json({ success: false, error: "Failed to generate call credentials" }, 500);
      }
    });

    // Create an SFU session. Accepts an offer SDP, returns a sessionId.
    this.app.post("/call/session", async (c) => {
      const userId = this.requireUser(c);
      if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
      try {
        const config = this.requireCallConfig(c);
        if (!config) return c.json({ success: false, error: "Call service not configured" }, 500);
        const body: any = await c.req.json().catch(() => ({}));
        // Frontend sends: { sdp: offerSDP } or { sessionDescription: { type, sdp } }
        const sdp = body.sdp || body.sessionDescription?.sdp || body.offer || "";
        const sessionBody: any = sdp
          ? { sessionDescription: { type: "offer", sdp } }
          : {};
        const res = await fetch(
          `https://rtc.live.cloudflare.com/v1/apps/${config.appId}/sessions/new`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${config.appSecret}`, "Content-Type": "application/json" },
            body: JSON.stringify(sessionBody),
          }
        );
        if (!res.ok) throw new Error(`Session error: ${res.status}`);
        const data: any = await res.json();
        const sessionId = data.result?.sessionId || data.sessionId;
        const session = data.result || data;
        return c.json({ success: true, sessionId, session });
      } catch (e) {
        console.error(e);
        return c.json({ success: false, error: "Failed to create session" }, 500);
      }
    });

    // Push local tracks + pull remote tracks in one SFU session.
    // Mirror: push kamera sendiri, pull balik dari SFU (location: 'local').
    // Remote-mirror (/call/@B): push kamera sendiri + pull track lawan
    // (location: 'remote', sessionId: sessionId lawan, trackName: trackName lawan).
    // sessionId + trackName lawan didapat dari CALL_ROOM_STATE di auth.ts.
    // roomId / callId cuma penanda (/call/@B), diterusin apa adanya, gak dipake CF.
    this.app.post("/call/tracks", async (c) => {
      const userId = this.requireUser(c);
      if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
      try {
        const config = this.requireCallConfig(c);
        if (!config) return c.json({ success: false, error: "Call service not configured" }, 500);
        const body: any = await c.req.json().catch(() => ({}));
        const sessionId = body.sessionId;
        const tracks = body.tracks || [];
        const sdp = body.sdp || body.sessionDescription?.sdp || null;
        const roomId = body.roomId || body.callId || null;
        if (!sessionId || !tracks.length) {
          return c.json({ success: false, error: "sessionId and tracks required" }, 400);
        }
        // Penyesuaian /call/@B: track remote wajib bawa sessionId + trackName lawan.
        // Klo gak ada, CF bakal nolak, jadi gagal cepet di sini biar ketauan.
        for (const t of tracks) {
          if (t?.location === 'remote' && (!t.sessionId || !t.trackName)) {
            return c.json({ success: false, error: "remote track requires sessionId and trackName" }, 400);
          }
        }
        void roomId;
        const cfBody: any = { tracks };
        if (sdp) cfBody.sessionDescription = { type: "offer", sdp };
        const res = await fetch(
          `https://rtc.live.cloudflare.com/v1/apps/${config.appId}/sessions/${sessionId}/tracks/new`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${config.appSecret}`, "Content-Type": "application/json" },
            body: JSON.stringify(cfBody),
          }
        );
        if (!res.ok) throw new Error(`Tracks error: ${res.status}`);
        const data: any = await res.json();
        return c.json({ success: true, ...(data.result || data) });
      } catch (e) {
        console.error(e);
        return c.json({ success: false, error: "Failed to create tracks" }, 500);
      }
    });

    // Renegotiate an existing SFU session with a new answer SDP.
    this.app.post("/call/renegotiate", async (c) => {
      const userId = this.requireUser(c);
      if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
      try {
        const config = this.requireCallConfig(c);
        if (!config) return c.json({ success: false, error: "Call service not configured" }, 500);
        const body: any = await c.req.json().catch(() => ({}));
        const sessionId = body.sessionId;
        const sdp = body.sdp || body.sessionDescription?.sdp || "";
        if (!sessionId || !sdp) {
          return c.json({ success: false, error: "sessionId and sdp required" }, 400);
        }
        const res = await fetch(
          `https://rtc.live.cloudflare.com/v1/apps/${config.appId}/sessions/${sessionId}/renegotiate`,
          {
            method: "PUT",
            headers: { Authorization: `Bearer ${config.appSecret}`, "Content-Type": "application/json" },
            body: JSON.stringify({ sessionDescription: { type: "answer", sdp } }),
          }
        );
        if (!res.ok) throw new Error(`Renegotiate error: ${res.status}`);
        const data: any = await res.json();
        return c.json({ success: true, ...(data.result || data) });
      } catch (e) {
        console.error(e);
        return c.json({ success: false, error: "Failed to renegotiate" }, 500);
      }
    });
  }

  public getApp(): Hono { return this.app; }
}
