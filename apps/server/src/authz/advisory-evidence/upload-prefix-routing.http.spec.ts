/**
 * Routing property: a request target under `/api/files/upload/` reaches the upload route or nothing. Dot segments
 * (`..`, `%2e%2e`, `%2E%2E`, `..%2f`, ...) after the upload path never reach a sibling handler, because the
 * router matches the raw path and nothing in front of it collapses dot segments.
 *
 * Boots Nest on a real Fastify with the adapter options main.ts passes (read from main.ts's own
 * `new FastifyAdapter({...})` literal, so a new router option or a `rewriteUrl` cannot slip past this spec), the
 * engine's `api` prefix, and stub controllers for the upload route and its siblings. Requests go over a raw
 * socket, so no client normalizes the target on the way in.
 */
import { Controller, HttpCode, Post } from '@nestjs/common';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import * as ts from 'typescript';

const MAIN_TS = join(__dirname, '..', '..', 'main.ts');

/** Evaluates a literal (object, array, string, number, boolean); anything else throws, naming the property. */
function literal(node: ts.Expression, path: string): unknown {
  if (ts.isObjectLiteralExpression(node)) {
    const out: Record<string, unknown> = {};
    for (const prop of node.properties) {
      if (
        !ts.isPropertyAssignment(prop) ||
        !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
      ) {
        throw new Error(
          `main.ts adapter option ${path}: unsupported property shape; review this routing test`,
        );
      }
      out[prop.name.text] = literal(
        prop.initializer,
        `${path}.${prop.name.text}`,
      );
    }
    return out;
  }
  if (ts.isArrayLiteralExpression(node))
    return node.elements.map((el, i) => literal(el, `${path}[${i}]`));
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  throw new Error(
    `main.ts adapter option ${path} is not a literal; review this routing test before accepting it`,
  );
}

/** The options object main.ts passes to `new FastifyAdapter(...)`, as data. */
export function mainAdapterOptions(text: string): Record<string, unknown> {
  const sf = ts.createSourceFile('main.ts', text, ts.ScriptTarget.Latest, true);
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'FastifyAdapter'
    ) {
      found.push(
        node.arguments?.[0] ?? ts.factory.createObjectLiteralExpression(),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (found.length !== 1)
    throw new Error(
      `expected one new FastifyAdapter(...) in main.ts, found ${found.length}`,
    );
  return literal(found[0], 'options') as Record<string, unknown>;
}

const hits: string[] = [];

@Controller()
class FilesStubController {
  @Post('files/upload')
  @HttpCode(200)
  upload() {
    hits.push('upload');
    return { route: 'upload' };
  }

  @Post('files/info')
  @HttpCode(200)
  info() {
    hits.push('files/info');
    return { route: 'files/info' };
  }

  @Post('pages/create')
  @HttpCode(200)
  create() {
    hits.push('pages/create');
    return { route: 'pages/create' };
  }
}

let app: NestFastifyApplication;
let port: number;

function post(target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () =>
      resolve(Number(Buffer.concat(chunks).toString('latin1').split(' ')[1])),
    );
    socket.write(
      [
        `POST ${target} HTTP/1.1`,
        'Host: wiki.example.com',
        'Content-Length: 0',
        'Connection: close',
        '',
        '',
      ].join('\r\n'),
    );
  });
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [FilesStubController],
  }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(mainAdapterOptions(readFileSync(MAIN_TS, 'utf8'))),
  );
  app.setGlobalPrefix('api');
  await app.init();
  await app
    .getHttpAdapter()
    .getInstance()
    .listen({ port: 0, host: '127.0.0.1' });
  port = (app.getHttpServer().address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  hits.length = 0;
});

describe('the harness uses main.ts as it is', () => {
  it("reads main.ts's adapter options, including its router options", () => {
    const options = mainAdapterOptions(readFileSync(MAIN_TS, 'utf8'));
    expect(options.routerOptions).toMatchObject({
      ignoreTrailingSlash: true,
      ignoreDuplicateSlashes: true,
    });
    expect(options).not.toHaveProperty('rewriteUrl');
  });

  it('refuses a non-literal adapter option, such as a rewriteUrl function', () => {
    const text =
      'new FastifyAdapter({ trustProxy: true, rewriteUrl: (req) => req.url });';
    expect(() => mainAdapterOptions(text)).toThrow(
      /options\.rewriteUrl is not a literal/,
    );
  });
});

describe('anti-vacuity: each stub route is reachable by its own path', () => {
  it.each([
    ['/api/files/upload', 'upload'],
    ['/api/files/info', 'files/info'],
    ['/api/pages/create', 'pages/create'],
  ])('POST %s', async (target, route) => {
    expect(await post(target)).toBe(200);
    expect(hits).toEqual([route]);
  });
});

describe('a target under /api/files/upload/ never reaches a sibling route', () => {
  const VARIANTS = [
    '/api/files/upload/../info',
    '/api/files/upload/%2e%2e/info',
    '/api/files/upload/%2E%2E/info',
    '/api/files/upload/..%2finfo',
    '/api/files/upload/..%2Finfo',
    '/api/files/upload/%2e%2e%2finfo',
    '/api/files/upload/.%2e/info',
    '/api/files/upload/%2e./info',
    '/api/files/upload/./../info',
    '/api/files/upload/../info/',
    '/api/files/upload//../info',
    '//api/files/upload/../info',
    '/api/files/upload/..\\info',
    '/api/files/upload/..%5cinfo',
    '/api/files/upload/..;/info',
    '/api/files/upload%2f..%2finfo',
    '/api/files/upload/../../pages/create',
    '/api/files/upload/%2e%2e/%2e%2e/pages/create',
    '/api/files/upload/..%2f..%2fpages/create',
  ];

  it.each(VARIANTS)('POST %s', async (target) => {
    const status = await post(target);
    expect(hits).toEqual([]);
    expect(status).toBe(404);
  });
});
