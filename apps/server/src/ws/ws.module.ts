import { Global, Module } from '@nestjs/common';
import { WsGateway } from './ws.gateway';
import { WsService } from './ws.service';
import { WsTreeService } from './ws-tree.service';
import { TokenModule } from '../core/auth/token.module';
import { BaseRealtimeBridge } from './base-realtime.bridge';
// CCC seam (UPSTREAM_MODIFICATIONS.md, #386): WsService's realtime page-event decisions (authz/ws-connection).
import { RealtimePageEvents } from '../authz/ws-connection/realtime-page-events';

@Global()
@Module({
  imports: [TokenModule],
  providers: [
    WsGateway,
    WsService,
    WsTreeService,
    BaseRealtimeBridge,
    RealtimePageEvents,
  ],
  exports: [WsGateway, WsService, WsTreeService],
})
export class WsModule {}
