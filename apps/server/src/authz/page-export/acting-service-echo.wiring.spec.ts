import 'reflect-metadata';
import { Controller, Module, OnModuleInit, Post, Res } from '@nestjs/common';
import { HttpAdapterHost, NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ClsModule } from 'nestjs-cls';
import type { FastifyReply } from 'fastify';
import { ACTING_SERVICE_APPLIED_HEADER, filterMentionTargets } from './mention-targets';
import { actingServiceEchoHook } from './acting-service-echo';

/**
 * End to end through Nest + Fastify, the way the exports run: `ClsModule` mounted as middleware (as app.module.ts
 * does), a handler that resolves mentions and sends the file itself through `@Res()` (as `ExportController` does),
 * and the `onSend` echo hook (as `PageExportModule` installs it). The echo must land on that response; a request
 * without the header gets none.
 */
const SA = '00000000-0000-4000-8000-0000000005a1';
const repo = {
  filterAccessiblePageIds: async ({ pageIds }: { pageIds: string[] }) => pageIds,
  filterAccessiblePageIdsForService: async (ids: string[]) => ids.slice(0, 1),
};

@Controller('probe')
class ProbeController {
  @Post('export')
  async export(@Res() res: FastifyReply): Promise<void> {
    const ids = await filterMentionTargets(repo as never, { pageIds: ['a', 'b'], userId: 'u' });
    res.headers({ 'Content-Type': 'text/markdown' });
    res.send(ids.join(','));
  }
}

@Module({
  imports: [ClsModule.forRoot({ global: true, middleware: { mount: true } })],
  controllers: [ProbeController],
})
class ProbeModule implements OnModuleInit {
  constructor(private readonly host: HttpAdapterHost) {}
  onModuleInit(): void {
    this.host.httpAdapter.getInstance().addHook('onSend', actingServiceEchoHook());
  }
}

describe('acting-service echo through Nest, CLS and a @Res() handler', () => {
  let app: NestFastifyApplication;
  let adapter: FastifyAdapter;
  beforeAll(async () => {
    adapter = new FastifyAdapter();
    app = await NestFactory.create<NestFastifyApplication>(ProbeModule, adapter, { logger: false });
    await app.init();
    await adapter.getInstance().ready();
  });
  afterAll(() => app.close());

  it('with the header: the service leg narrows the set and the response carries the echo', async () => {
    const r = await adapter.getInstance().inject({ method: 'POST', url: '/probe/export', headers: { 'x-ccc-acting-service': SA } });
    expect(r.statusCode).toBe(201);
    expect(r.body).toBe('a');
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBe(SA);
  });

  it('without the header: the user alone, and no echo', async () => {
    const r = await adapter.getInstance().inject({ method: 'POST', url: '/probe/export' });
    expect(r.body).toBe('a,b');
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBeUndefined();
  });

  it('a malformed header: 400, and no echo', async () => {
    const r = await adapter.getInstance().inject({ method: 'POST', url: '/probe/export', headers: { 'x-ccc-acting-service': 'x' } });
    expect(r.statusCode).toBe(400);
    expect(r.headers[ACTING_SERVICE_APPLIED_HEADER]).toBeUndefined();
  });
});
