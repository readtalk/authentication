import { Hono } from "hono";
import { cors } from "hono/cors";
import { DurableObject } from "cloudflare:workers";
import { Browsable } from "@outerbase/browsable-durable-object";

@Browsable()
export class Authentication extends DurableObject {

  private app: Hono = new Hono();

  public sql: SqlStorage;

  public connections = new Map<string, WebSocket>();

  // Penyesuaian Call: /call/@B
  // roomId = /call/@B  ->  map userId -> info (joined, sessionId, trackName)
  // Ini roomState-nya Meets, versi khusus seseorang.
  public callRooms = new Map<string, Map<string, any>>();

  private env: any;


  constructor(ctx: DurableObjectState, env: any) {

    super(ctx, env);

    this.env = env;

    this.sql = ctx.storage.sql;

    this.setup();

  }


  private async setup() {

    this.sql.exec(`

      CREATE TABLE IF NOT EXISTS user_id (

        id TEXT PRIMARY KEY

      );

      CREATE TABLE IF NOT EXISTS chat (

        id TEXT PRIMARY KEY,

        name TEXT NOT NULL,

        description TEXT,

        is_private INTEGER DEFAULT 0,

        created_at INTEGER DEFAULT (unixepoch())

      );

      CREATE TABLE IF NOT EXISTS chat_user (

        id TEXT PRIMARY KEY,

        chat_id TEXT NOT NULL,

        user_id TEXT NOT NULL,

        created_at INTEGER DEFAULT (unixepoch()),

        role TEXT DEFAULT 'member' CHECK (role IN ('admin', 'moderator', 'member')),

        UNIQUE(chat_id, user_id)

      );

    `);

    this.setupRoutes();

  }


  public async syncUserId(id: string) {

    this.sql.exec(`INSERT OR IGNORE INTO user_id (id) VALUES (?)`, id);

    return { success: true };

  }


  private setupRoutes() {

    this.app.use('*', cors());


    this.app.get('/users/online', async (c) => {

      const onlineUserIds = Array.from(this.connections.keys());

      return c.json({ success: true, onlineUsers: onlineUserIds });

    });


    this.app.get('/chats', async (c) => {

      const userId = c.req.header('X-User-Id');

      if (!userId) return c.json({ success: false, error: 'No user ID' }, 401);

      const chats = this.sql.exec(`

        SELECT ch.*, COUNT(DISTINCT cu2.user_id) as member_count, GROUP_CONCAT(cu2.user_id) as member_ids

        FROM chat ch

        INNER JOIN chat_user cu ON ch.id = cu.chat_id

        LEFT JOIN chat_user cu2 ON ch.id = cu2.chat_id

        WHERE cu.user_id = ?

        GROUP BY ch.id

        ORDER BY ch.created_at DESC

      `, userId).toArray();

      // Return roles per member so the frontend can tell
      // admin / moderator / member apart.
      // The frontend decides the display label:
      // an admin inside the Communities tab is shown as super admin.
      // The backend never stores a super_admin role.

      const formatted = chats.map((ch: any) => {

        const members = this.sql.exec(`

          SELECT user_id, role

          FROM chat_user

          WHERE chat_id = ?

          ORDER BY created_at ASC

        `, ch.id).toArray();

        return {

          ...ch,

          member_ids: ch.member_ids ? ch.member_ids.split(',') : [],

          members,

          my_role: (members as any[]).find((m) => m.user_id === userId)?.role ?? null,

        };

      });

      return c.json({ success: true, chats: formatted });

    });


    this.app.post('/chats', async (c) => {

      const userId = c.req.header('X-User-Id');

      if (!userId) return c.json({ success: false, error: 'No user ID' }, 401);

      const { name, description, is_private, member_ids, moderator_ids } = await c.req.json();

      if (!name?.trim()) return c.json({ success: false, error: 'Chat name is required' }, 400);


      if (is_private && member_ids && member_ids.length === 1) {

        const targetUserId = member_ids[0];

        const existingChat = this.sql.exec(`

          SELECT ch.id FROM chat ch

          INNER JOIN chat_user cu1 ON ch.id = cu1.chat_id

          INNER JOIN chat_user cu2 ON ch.id = cu2.chat_id

          WHERE ch.is_private = 1 AND cu1.user_id = ? AND cu2.user_id = ? LIMIT 1

        `, userId, targetUserId).toArray();

        if (existingChat.length > 0) {

          return c.json({ success: true, chat_id: existingChat[0].id, existing: true });

        }

      }


      const chatId = crypto.randomUUID();

      this.sql.exec(

        `INSERT INTO chat (id, name, description, is_private) VALUES (?, ?, ?, ?)`,

        chatId, name, description || null, is_private ? 1 : 0

      );


      // The chat creator is always admin.
      // In the Communities tab the frontend shows this admin as super admin.

      this.sql.exec(

        `INSERT INTO chat_user (id, chat_id, user_id, role) VALUES (?, ?, ?, 'admin')`,

        crypto.randomUUID(), chatId, userId

      );


      // Moderators are picked by the creator at creation time.
      // Used by Communities. Empty for a normal group or a DM.

      const moderatorSet = new Set(

        Array.isArray(moderator_ids)

          ? moderator_ids.filter((id: string) => id !== userId)

          : []

      );

      if (member_ids && Array.isArray(member_ids)) {

        for (const mid of member_ids.filter((id: string) => id !== userId)) {

          const role = moderatorSet.has(mid) ? 'moderator' : 'member';

          this.sql.exec(

            `INSERT OR IGNORE INTO chat_user (id, chat_id, user_id, role) VALUES (?, ?, ?, ?)`,

            crypto.randomUUID(), chatId, mid, role

          );

        }

      }

      // Moderator ids sent without member_ids still get added as moderators.
      // This covers the case where the frontend only sends moderator_ids.

      for (const mid of moderatorSet) {

        if (!member_ids || !member_ids.includes(mid)) {

          this.sql.exec(

            `INSERT OR IGNORE INTO chat_user (id, chat_id, user_id, role) VALUES (?, ?, ?, 'moderator')`,

            crypto.randomUUID(), chatId, mid

          );

        }

      }

      return c.json({ success: true, chat_id: chatId, existing: false });

    });

  }


  // Penyesuaian Call: kirim ke 1 user doank, bukan broadcast.
  // Dipake buat ringing: A -> B doank.
  private sendToUser(targetUserId: string, payload: any) {
    const socket = this.connections.get(targetUserId);
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      this.connections.delete(targetUserId);
      return false;
    }
  }

  // Penyesuaian Call: broadcast roomState ke anggota room yang sama doank.
  // roomId = /call/@B. Anggota-nya cuma A + B.
  private broadcastCallRoom(roomId: string) {
    const members = this.callRooms.get(roomId);
    if (!members) return;
    const roomState = {
      type: 'CALL_ROOM_STATE',
      roomId,
      members: Array.from(members.entries()).map(([userId, info]) => ({ userId, ...info })),
    };
    for (const userId of members.keys()) {
      this.sendToUser(userId, roomState);
    }
  }

  // Penyesuaian Call: handle pesan signaling dari /ws.
  // BEFORE-nya: void data (dibuang). Sekarang: diterusin ke target.
  private handleCallMessage(fromUserId: string, data: any) {
    if (!data || typeof data !== 'object') return;
    const type = data.type as string;

    // Ringing: A -> B doank. Payload: { type, roomId, fromUserId, toUserId, kind: 'audio'|'video' }
    if (type === 'CALL_INCOMING' || type === 'CALL_RINGING') {
      const toUserId = data.toUserId || data.targetUserId || data.calleeId || data.to;
      if (!toUserId) return;
      this.sendToUser(toUserId, { ...data, type: 'CALL_INCOMING', fromUserId, toUserId });
      return;
    }

    // B Accept / Decline / End: B -> A doank.
    if (type === 'CALL_ACCEPTED' || type === 'CALL_DECLINED' || type === 'CALL_ENDED' || type === 'CALL_CANCELLED') {
      const toUserId = data.toUserId || data.targetUserId || data.callerId || data.to;
      if (!toUserId) return;
      this.sendToUser(toUserId, { ...data, fromUserId, toUserId });
      return;
    }

    // Masuk room: A + B pegang roomId yang sama (/call/@B).
    // Payload: { type: 'CALL_JOIN', roomId, sessionId?, trackName? }
    if (type === 'CALL_JOIN') {
      const roomId = data.roomId || data.callId;
      if (!roomId) return;
      if (!this.callRooms.has(roomId)) this.callRooms.set(roomId, new Map());
      const members = this.callRooms.get(roomId)!;
      members.set(fromUserId, {
        joined: true,
        sessionId: data.sessionId || null,
        trackName: data.trackName || null,
        kind: data.kind || null,
      });
      this.broadcastCallRoom(roomId);
      return;
    }

    // Update track / session di dalem room: broadcast roomState lagi.
    if (type === 'CALL_USER_UPDATE') {
      const roomId = data.roomId || data.callId;
      if (!roomId) return;
      const members = this.callRooms.get(roomId);
      if (!members) return;
      const prev = members.get(fromUserId) || { joined: true };
      members.set(fromUserId, { ...prev, ...data, userId: undefined });
      this.broadcastCallRoom(roomId);
      return;
    }

    // Keluar room: hapus dari room, broadcast sisanya.
    if (type === 'CALL_LEAVE') {
      const roomId = data.roomId || data.callId;
      if (!roomId) return;
      const members = this.callRooms.get(roomId);
      if (!members) return;
      members.delete(fromUserId);
      if (members.size === 0) this.callRooms.delete(roomId);
      else this.broadcastCallRoom(roomId);
      return;
    }
  }

  public async notify(chatId: string, message: any) {

    const users = this.sql.exec(

      `SELECT user_id FROM chat_user WHERE chat_id = ?`,

      chatId

    ).toArray() as { user_id: string }[];

    const notification = JSON.stringify({ type: 'NEW_MESSAGE', chatId, message });

    for (const { user_id } of users) {

      const socket = this.connections.get(user_id);

      if (socket && socket.readyState === 1) {

        try {

          socket.send(notification);

        } catch {

          this.connections.delete(user_id);

        }

      }

    }

  }


  public async clientConnected(userId?: string) {

    const [client, server] = Object.values(new WebSocketPair());

    if (!userId) {

      server.close(1008, 'User ID is required');

      return new Response('User ID is required', { status: 400 });

    }

    this.connections.set(userId, server);

    await this.broadcastUserPresence(userId, true);

    server.accept();

    server.addEventListener('message', async (event) => {

      try {

        const data = JSON.parse(event.data as string);

        // Penyesuaian Call: jangan dibuang, terusin ke handleCallMessage.
        this.handleCallMessage(userId, data);

      } catch {}

    });

    server.addEventListener('close', async () => {

      this.connections.delete(userId);

      // Penyesuaian Call: keluarin dari semua room, broadcast sisanya.
      for (const [roomId, members] of this.callRooms.entries()) {
        if (members.has(userId)) {
          members.delete(userId);
          if (members.size === 0) this.callRooms.delete(roomId);
          else this.broadcastCallRoom(roomId);
        }
      }

      await this.broadcastUserPresence(userId, false);

    });

    return new Response(null, { status: 101, webSocket: client });

  }


  private async broadcastUserPresence(userId: string, isOnline: boolean) {

    const notification = JSON.stringify({ type: isOnline ? 'USER_CONNECTED' : 'USER_DISCONNECTED', userId });

    for (const [cid, socket] of this.connections.entries()) {

      if (cid !== userId && socket.readyState === 1) {

        try {

          socket.send(notification);

        } catch {

          this.connections.delete(cid);

        }

      }

    }

  }


  async fetch(request: Request): Promise<Response> {

    const url = new URL(request.url);

    if (url.pathname === '/ws') {

      if (request.headers.get('upgrade') === 'websocket') {

        const userId = url.searchParams.get('userId') ?? '';

        return this.clientConnected(userId);

      }

      return new Response('Expected WebSocket', { status: 400 });

    }

    return this.app.fetch(request);

  }

}
