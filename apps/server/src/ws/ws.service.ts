import { Injectable } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { TREE_EVENTS, getSpaceRoomName, getUserRoomName } from './ws.utils';
// CCC integration seam (UPSTREAM_MODIFICATIONS.md #197, authz/route-guard/import-boundary.spec.ts).
import { pageEventRecipients } from '../authz/ws-connection/ws-event-recipients';
import { RealtimePageEvents } from '../authz/ws-connection/realtime-page-events';

@Injectable()
export class WsService {
  private server: Server;

  constructor(
    private readonly pagePermissionRepo: PagePermissionRepo,
    // CCC seam #197: who may relay and who receives a page event (authz/ws-connection/realtime-page-events.ts).
    private readonly realtimePageEvents: RealtimePageEvents,
  ) {}

  setServer(server: Server): void {
    this.server = server;
  }

  async handleTreeEvent(client: Socket, data: any): Promise<void> {
    const room = getSpaceRoomName(data.spaceId);

    if (!client.rooms.has(room)) {
      return;
    }

    // CCC seam #197: relay only an event the sender may edit, normalized and size-bounded; anything else is dropped.
    const admitted = await this.realtimePageEvents.admitTreeEvent(client, data);
    if (!admitted) {
      return;
    }

    if (admitted.operation === 'refetchRootTreeNodeEvent') {
      client.broadcast.to(room).emit('message', admitted.event);
      return;
    }

    const { pageId, event } = admitted;
    // CCC seam #197: decided by the page's own lineage (open → room, restricted → grant holders, unknown → no one).
    const audience = await this.realtimePageEvents.audienceFor(pageId);
    if (audience === 'room') {
      client.broadcast.to(room).emit('message', event);
      return;
    }
    if (audience === 'none') {
      return;
    }

    await this.broadcastToAuthorizedUsers(room, client.id, pageId, event);
  }

  async emitCommentEvent(
    spaceId: string,
    pageId: string,
    data: any,
  ): Promise<void> {
    // CCC seam #197: an event over the send bound goes to no one.
    if (!this.realtimePageEvents.admitCommentEvent(pageId, data)) return;

    const room = getSpaceRoomName(spaceId);

    // CCC seam #197: decided by the page's own lineage (open → room, restricted → grant holders, unknown → no one).
    const audience = await this.realtimePageEvents.audienceFor(pageId);
    if (audience === 'room') {
      this.server.to(room).emit('message', data);
      return;
    }
    if (audience === 'none') {
      return;
    }

    await this.broadcastToAuthorizedUsers(room, null, pageId, data);
  }

  async emitToUsers(userIds: string[], data: any): Promise<void> {
    if (userIds.length === 0) return;
    const rooms = userIds.map((id) => getUserRoomName(id));
    this.server.to(rooms).emit('message', data);
  }

  async emitToSpaceExceptUsers(
    spaceId: string,
    excludeUserIds: string[],
    data: any,
  ): Promise<void> {
    const room = getSpaceRoomName(spaceId);
    const sockets = await this.server.in(room).fetchSockets();
    const excludeSet = new Set(excludeUserIds);

    for (const socket of sockets) {
      const userId = socket.data.userId as string;
      if (userId && !excludeSet.has(userId)) {
        socket.emit('message', data);
      }
    }
  }

  isTreeEvent(data: any): boolean {
    return TREE_EVENTS.has(data?.operation) && !!data?.spaceId;
  }

  private async broadcastToAuthorizedUsers(
    room: string,
    excludeSocketId: string | null,
    pageId: string,
    data: any,
  ): Promise<void> {
    const sockets = await this.server.in(room).fetchSockets();

    // Exclude only the originating socket, not every socket of the originating
    // user. Excluding by userId silently dropped the originator's other tabs
    // from receiving restricted-space tree events.
    const otherSockets = excludeSocketId
      ? sockets.filter((s) => s.id !== excludeSocketId)
      : sockets;
    if (otherSockets.length === 0) return;

    const userSocketMap = new Map<string, typeof otherSockets>();
    for (const socket of otherSockets) {
      const userId = socket.data.userId as string;
      if (!userId) continue;
      const existing = userSocketMap.get(userId);
      if (existing) {
        existing.push(socket);
      } else {
        userSocketMap.set(userId, [socket]);
      }
    }

    const candidateUserIds = Array.from(userSocketMap.keys());
    if (candidateUserIds.length === 0) return;

    // CCC seam #197 (#716): a PDP outage sends the event to no one (logged), instead of an unhandled rejection.
    const authorizedUserIds = await pageEventRecipients(
      this.pagePermissionRepo,
      pageId,
      candidateUserIds,
    );
    // CCC seam #197: and only holders of a grant on the page in the fork's own rows (a failed read is no one).
    const recipientUserIds = await this.realtimePageEvents.grantHolders(
      pageId,
      authorizedUserIds,
    );

    const authorizedSet = new Set(recipientUserIds);
    for (const [userId, userSockets] of userSocketMap) {
      if (authorizedSet.has(userId)) {
        for (const socket of userSockets) {
          socket.emit('message', data);
        }
      }
    }
  }
}
