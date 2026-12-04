import { Hono } from "hono";
import { cors } from "hono/cors";
import { DurableObject } from "cloudflare:workers";
import { Browsable } from "@outerbase/browsable-durable-object";

// Authentication Durable Object.
// Meets mode: this object only handles identity sync, online presence,
// and chat membership. It does NOT handle calls.
// Calls live in the CallHandler (SFU) behind /call/session + /call/tracks.
// There is no ringing, no accept / decline, no missed call, no alarm here.
@Browsable()
export class Authentication extends DurableObject {
  private app: Hono = new Hono();
  public sql: SqlStorage;
  public connections = new Map<string, WebSocket>();
  private env: any;

  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.setup();
  }

  private async setup() {
    // Users synced from the auth provider (D1 -> DO key id).
    // Chats and chat membership. Nothing call-related.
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
        UNIQUE(chat_id, user_id)
      );
    `);
    this.setupRoutes();
  }

  // Register a user id synced from the auth provider.
  // Called once per user after sign-in. Idempotent.
  public async syncUserId(id: string) {
    this.sql.exec(`INSERT OR IGNORE INTO user_id (id) VALUES (?)`, id);
    return { success: true };
  }

  private setupRoutes() {
    this.app.use('*', cors());

    // Online users = currently connected sockets.
    this.app.get('/users/online', async (c) => {
      const onlineUserIds = Array.from(this.connections.keys());
      return c.json({ success: true, onlineUsers: onlineUserIds });
    });

    // Chats the requesting user belongs to.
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
      const formatted = chats.map((ch: any) => ({
        ...ch,
        member_ids: ch.member_ids ? ch.member_ids.split(',') : []
      }));
      return c.json({ success: true, chats: formatted });
    });

    // Create a chat. Private 1-1 chats reuse the existing chat if one exists.
    this.app.post('/chats', async (c) => {
      const userId = c.req.header('X-User-Id');
      if (!userId) return c.json({ success: false, error: 'No user ID' }, 401);
      const { name, description, is_private, member_ids } = await c.req.json();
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
      this.sql.exec(
        `INSERT INTO chat_user (id, chat_id, user_id) VALUES (?, ?, ?)`,
        crypto.randomUUID(), chatId, userId
      );
      if (member_ids && Array.isArray(member_ids)) {
        for (const mid of member_ids.filter((id: string) => id !== userId)) {
          this.sql.exec(
            `INSERT OR IGNORE INTO chat_user (id, chat_id, user_id) VALUES (?, ?, ?)`,
            crypto.randomUUID(), chatId, mid
          );
        }
      }
      return c.json({ success: true, chat_id: chatId, existing: false });
    });
  }

  // Broadcast a chat message to every member of the chat.
  // Meets mode: only NEW_MESSAGE goes through here. No CALL_* types.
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
    // Meets mode: this socket only receives presence + NEW_MESSAGE.
    // It never handles call signalling. No REJECT_CALL / CANCEL_CALL /
    // ACCEPT_CALL handlers here. Calls are HTTP to the SFU, not WS here.
    server.addEventListener('message', async (event) => {
      try {
        const data = JSON.parse(event.data as string);
        // Reserved for future chat-related client messages.
        // Unknown types are ignored on purpose.
        void data;
      } catch {}
    });
    server.addEventListener('close', async () => {
      this.connections.delete(userId);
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

  // No alarm() here. Alarms belonged to the old P2P missed-call timer.
  // Meets mode has no ringing, so there is nothing to expire.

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
