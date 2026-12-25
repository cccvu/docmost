import { Injectable } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { TREE_EVENTS, getSpaceRoomName, getUserRoomName } from './ws.utils';
// CCC integration seam (UPSTREAM_MODIFICATIONS.md #197, authz/route-guard/import-boundary.spec.ts).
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
      // CCC seam #197: at most one per space per window; the last request in a window is sent at its end.
      this.realtimePageEvents.coalesceRootRefetch(admitted.event.spaceId, () =>
        client.broadcast.to(room).emit('message', admitted.event),
      );
      return;
    }

    await this.broadcastToAuthorizedUsers(room, client.id, admitted.pageId, admitted.event);
  }

  async emitCommentEvent(
    spaceId: string,
    pageId: string,
    data: any,
  ): Promise<void> {
    // CCC seam #197: an event over the send bound goes to no one.
    if (!this.realtimePageEvents.admitCommentEvent(pageId, data)) return;

    const room = getSpaceRoomName(spaceId);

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
    // CCC seam #197: the page's own lineage decides (authz/ws-connection/realtime-page-events.ts `recipients`):
    // the whole room, or the room's sockets whose users may see the page; the sockets are fetched only for the latter.
    const recipients = await this.realtimePageEvents.recipients(pageId, async () => {
      const sockets = await this.server.in(room).fetchSockets();
      // Exclude only the originating socket, not every socket of the originating
      // user. Excluding by userId silently dropped the originator's other tabs
      // from receiving restricted-space tree events.
      return excludeSocketId
        ? sockets.filter((s) => s.id !== excludeSocketId)
        : sockets;
    });
    if (recipients === 'room') {
      const target = this.server.to(room);
      (excludeSocketId ? target.except(excludeSocketId) : target).emit('message', data);
      return;
    }

    for (const socket of recipients) {
      socket.emit('message', data);
    }
  }
}
