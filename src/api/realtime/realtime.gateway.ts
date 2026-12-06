import { Logger } from '@nestjs/common';
import {
  ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, SubscribeMessage, WebSocketGateway, WebSocketServer,
} from '@nestjs/websockets';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { Server, Socket } from 'socket.io';
import { currentMembership, verifyAgentToken } from '../auth/agent-token';
import { sha256 } from '../common/crypto';
import { config } from '../config';
import { Db } from '../db/db.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One socket.io endpoint at /rt for both the widget and the agent inbox.
 * Rooms: ws:<workspace> (agents), customer:<id> (that customer's widgets),
 * session:<id> (one widget session, so it can be cut off on revoke).
 * Events are emitted only after the database transaction commits.
 */
@WebSocketGateway({ path: '/rt', cors: { origin: true } })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server!: Server;
  private readonly log = new Logger('Realtime');

  constructor(private db: Db) {}

  afterInit(server: Server) {
    if (config.redisUrl) {
      const pub = new Redis(config.redisUrl);
      server.adapter(createAdapter(pub, pub.duplicate()));
      this.log.log('Using Redis adapter: events fan out across instances');
    } else {
      // One instance: every inbox connection died with the previous run, so close them.
      this.closeStalePresence().catch((err) => this.log.error('presence clean-up failed', err as Error));
    }
  }

  // ------------------------------------------------------------------ inbox presence (Log in / Log out)

  private async closeStalePresence() {
    await this.db.system(async (tx) => {
      await tx.query(
        `insert into member_presence_events (workspace_id, user_id, online)
         select workspace_id, user_id, false from (
           select distinct on (workspace_id, user_id) workspace_id, user_id, online
           from member_presence_events order by workspace_id, user_id, id desc) last
         where online`);
    });
  }

  /** How many inbox tabs this member has open in this workspace, on any instance. */
  private async openTabs(workspaceId: string, userId: string) {
    return (await this.server.in(`agent:${userId}`).fetchSockets()).filter((s) => s.data?.workspaceId === workspaceId).length;
  }

  private async recordPresence(workspaceId: string, userId: string, online: boolean) {
    await this.db.tenant(workspaceId, async (tx) => {
      const last = (await tx.query(
        `select id, online, created_at > now() - interval '2 minutes' as recent
         from member_presence_events where user_id = $1 order by id desc limit 1`,
        [userId])).rows[0];
      if (last && last.online === online) return;
      // Reconnecting straight after a reload or a dropped connection: keep the session going.
      if (online && last && last.recent) {
        await tx.query('delete from member_presence_events where id = $1', [last.id]);
        return;
      }
      await tx.query('insert into member_presence_events (workspace_id, user_id, online) values ($1, $2, $3)', [workspaceId, userId, online]);
    });
  }

  async handleDisconnect(socket: Socket) {
    const d = socket.data as { kind?: string; workspaceId?: string; userId?: string };
    if (d?.kind !== 'agent' || !d.workspaceId || !d.userId) return;
    try {
      if ((await this.openTabs(d.workspaceId, d.userId)) === 0) await this.recordPresence(d.workspaceId, d.userId, false);
    } catch (err) {
      this.log.error('presence failed', err as Error);
    }
  }

  async handleConnection(socket: Socket) {
    const auth = (socket.handshake.auth ?? {}) as { sessionToken?: string; agentToken?: string };
    try {
      if (auth.agentToken) {
        const claims = verifyAgentToken(auth.agentToken);
        const agent = claims ? await currentMembership(this.db, claims) : null;
        if (!agent) return socket.disconnect(true);
        socket.data = { kind: 'agent', ...agent };
        await socket.join([`ws:${agent.workspaceId}`, `agent:${agent.userId}`]);
        if ((await this.openTabs(agent.workspaceId, agent.userId)) === 1) await this.recordPresence(agent.workspaceId, agent.userId, true);
        return;
      }
      if (auth.sessionToken) {
        const s = await this.db.global(async (tx) =>
          (await tx.query('select * from lookup_widget_session($1)', [sha256(auth.sessionToken!)])).rows[0]);
        if (!s) return socket.disconnect(true);
        socket.data = { kind: 'widget', workspaceId: s.workspace_id, customerId: s.customer_id, sessionId: s.session_id };
        await socket.join([`customer:${s.customer_id}`, `session:${s.session_id}`]);
        return;
      }
      socket.disconnect(true);
    } catch (err) {
      this.log.error('connection failed', err as Error);
      socket.disconnect(true);
    }
  }

  /**
   * Typing indicator. A customer's typing goes to the agents; an agent's goes
   * to the customer and the other agents (so two agents don't both reply).
   * Each socket may only signal on conversations it is allowed to see.
   * Payload: { conversationId, typing: boolean }.
   */
  @SubscribeMessage('typing')
  async onTyping(@ConnectedSocket() socket: Socket, @MessageBody() body: { conversationId?: unknown; typing?: unknown }) {
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : null;
    if (!conversationId || !UUID.test(conversationId)) return;
    const typing = body.typing !== false;
    const d = socket.data as { kind: 'agent' | 'widget'; workspaceId: string; customerId?: string; userId?: string; allowed?: Map<string, string> };
    if (!d?.kind) return;

    // Cache which conversations this socket may signal on, and their customer.
    d.allowed ??= new Map();
    let customerId = d.allowed.get(conversationId);
    if (!customerId) {
      const row = await this.db.tenant(d.workspaceId, async (tx) => (await tx.query(
        'select customer_id from conversations where id = $1', [conversationId])).rows[0]);
      if (!row || (d.kind === 'widget' && row.customer_id !== d.customerId)) return;
      customerId = row.customer_id as string;
      if (d.allowed.size > 200) d.allowed.clear();
      d.allowed.set(conversationId, customerId);
    }

    if (d.kind === 'widget') {
      socket.to(`ws:${d.workspaceId}`).emit('typing', { conversationId, who: 'customer', typing });
    } else {
      const payload = { conversationId, who: 'agent', userId: d.userId, typing };
      socket.to(`customer:${customerId}`).emit('typing', { conversationId, who: 'agent', typing });
      socket.to(`ws:${d.workspaceId}`).emit('typing', payload);
    }
  }

  /** A message goes to every agent in the workspace, and to the customer unless it is an internal note. */
  messageCreated(workspaceId: string, customerId: string, message: Record<string, any>) {
    this.server.to(`ws:${workspaceId}`).emit('message.created', message);
    if (!message.isInternal) this.server.to(`customer:${customerId}`).emit('message.created', message);
  }

  conversationUpdated(workspaceId: string, customerId: string, conversation: Record<string, any>) {
    this.server.to(`ws:${workspaceId}`).emit('conversation.updated', conversation);
    this.server.to(`customer:${customerId}`).emit('conversation.updated', {
      id: conversation.id, status: conversation.status,
    });
  }

  ticketUpdated(workspaceId: string, ticket: Record<string, any>) {
    this.server.to(`ws:${workspaceId}`).emit('ticket.updated', ticket);
  }

  notifyAgents(userIds: string[], payload: Record<string, any>) {
    for (const id of userIds) this.server.to(`agent:${id}`).emit('notification', payload);
  }

  /** Cuts off a removed agent's open inbox connections in that workspace. */
  async disconnectAgent(workspaceId: string, userId: string) {
    const sockets = await this.server.in(`agent:${userId}`).fetchSockets();
    for (const s of sockets) if (s.data?.workspaceId === workspaceId) s.disconnect(true);
  }

  disconnectSessions(sessionIds: string[]) {
    for (const id of sessionIds) this.server.in(`session:${id}`).disconnectSockets(true);
  }

  async isCustomerOnline(customerId: string): Promise<boolean> {
    return (await this.server.in(`customer:${customerId}`).fetchSockets()).length > 0;
  }
}
