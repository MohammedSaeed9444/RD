import { Logger } from '@nestjs/common';
import { OnGatewayConnection, OnGatewayInit, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { Server, Socket } from 'socket.io';
import { verifyAgentToken } from '../auth/agent-token';
import { sha256 } from '../common/crypto';
import { config } from '../config';
import { Db } from '../db/db.service';

/**
 * One socket.io endpoint at /rt for both the widget and the agent inbox.
 * Rooms: ws:<workspace> (agents), customer:<id> (that customer's widgets),
 * session:<id> (one widget session, so it can be cut off on revoke).
 * Events are emitted only after the database transaction commits.
 */
@WebSocketGateway({ path: '/rt', cors: { origin: true } })
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection {
  @WebSocketServer() server!: Server;
  private readonly log = new Logger('Realtime');

  constructor(private db: Db) {}

  afterInit(server: Server) {
    if (config.redisUrl) {
      const pub = new Redis(config.redisUrl);
      server.adapter(createAdapter(pub, pub.duplicate()));
      this.log.log('Using Redis adapter: events fan out across instances');
    }
  }

  async handleConnection(socket: Socket) {
    const auth = (socket.handshake.auth ?? {}) as { sessionToken?: string; agentToken?: string };
    try {
      if (auth.agentToken) {
        const agent = verifyAgentToken(auth.agentToken);
        if (!agent) return socket.disconnect(true);
        socket.data = { kind: 'agent', ...agent };
        await socket.join([`ws:${agent.workspaceId}`, `agent:${agent.userId}`]);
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

  disconnectSessions(sessionIds: string[]) {
    for (const id of sessionIds) this.server.in(`session:${id}`).disconnectSockets(true);
  }

  async isCustomerOnline(customerId: string): Promise<boolean> {
    return (await this.server.in(`customer:${customerId}`).fetchSockets()).length > 0;
  }
}
