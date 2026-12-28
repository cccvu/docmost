import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { HeadObjectCommand, NoSuchKey } from '@aws-sdk/client-s3';
import { S3Driver } from './s3.driver';

describe('S3Driver.copy', () => {
  const driver = new S3Driver({
    region: 'us-east-1',
    endpoint: 'https://s3.example.com',
    bucket: 'docmost',
  });
  const send = jest.fn().mockResolvedValue({});
  driver.getDriver().send = send;

  it.each([
    ['ws/files/id/image.png', 'ws/files/id/image.png'],
    [
      'ws/files/id/스크린샷.png',
      'ws/files/id/%EC%8A%A4%ED%81%AC%EB%A6%B0%EC%83%B7.png',
    ],
    ['ws/files/id/café.png', 'ws/files/id/caf%C3%A9.png'],
    ['ws/files/id/a+b%.png', 'ws/files/id/a%2Bb%25.png'],
    ['ws/files/id/a#b.png', 'ws/files/id/a%23b.png'],
    ['ws/files/id/a?b.png', 'ws/files/id/a%3Fb.png'],
    ['ws/files/id/a b.png', 'ws/files/id/a%20b.png'],
    [
      'ws/files/folder/中文 a+b%c#d?e.png',
      'ws/files/folder/%E4%B8%AD%E6%96%87%20a%2Bb%25c%23d%3Fe.png',
    ],
  ])('encodes %j as %j', async (filePath, encodedPath) => {
    await driver.copy(filePath, 'ws/files/new/image.png');

    expect(send.mock.lastCall[0].input.CopySource).toBe(
      `docmost/${encodedPath}`,
    );
  });

  it('leaves the destination key unencoded', async () => {
    await driver.copy('ws/files/id/image.png', 'ws/files/new/스크린샷.png');

    expect(send.mock.lastCall[0].input.Key).toBe('ws/files/new/스크린샷.png');
  });
});

// CCC #1628 (§426): the real SDK against a loopback stub, so the error shapes are the SDK's own
describe('S3Driver.exists against the SDK', () => {
  type Seen = { method: string; path: string; headers: IncomingHttpHeaders };
  let seen: Seen[] = [];
  let server: Server;
  let driver: S3Driver;

  const copies = () => seen.filter((r) => r.headers['x-amz-copy-source']);

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url!.split('?')[0];
      seen.push({ method: req.method!, path, headers: req.headers });
      if (req.method === 'PUT' && req.headers['x-amz-copy-source']) {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<CopyObjectResult><ETag>"etag"</ETag></CopyObjectResult>');
        return;
      }
      switch (path) {
        case '/b/present':
          res.writeHead(200, { 'Content-Length': '0', ETag: '"etag"' });
          break;
        case '/b/forbidden':
          res.writeHead(403);
          break;
        case '/b/broken':
          res.writeHead(500);
          break;
        case '/b/reset':
          req.socket.destroy();
          return;
        default:
          res.writeHead(404);
      }
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    driver = new S3Driver({
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'b',
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      maxAttempts: 1,
    });
  });

  beforeEach(() => {
    seen = [];
  });

  afterAll(async () => {
    driver?.getDriver().destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('gets NotFound (HTTP 404), not NoSuchKey, from HeadObject on a missing key', async () => {
    const err = await driver
      .getDriver()
      .send(new HeadObjectCommand({ Bucket: 'b', Key: 'missing' }))
      .then(
        () => null,
        (e) => e,
      );

    expect(err).toMatchObject({
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    });
    expect(err).not.toBeInstanceOf(NoSuchKey);
  });

  it('reports a missing key as absent', async () => {
    await expect(driver.exists('missing')).resolves.toBe(false);
  });

  it('reports a NoSuchKey error as absent', async () => {
    const send = jest.spyOn(driver.getDriver(), 'send') as jest.SpyInstance;
    send.mockRejectedValueOnce(new NoSuchKey({ message: 'missing', $metadata: {} }));

    await expect(driver.exists('present')).resolves.toBe(false);
    send.mockRestore();
  });

  it('reports a present key as existing', async () => {
    await expect(driver.exists('present')).resolves.toBe(true);
  });

  it.each([
    ['forbidden', { $metadata: { httpStatusCode: 403 } }],
    ['broken', { $metadata: { httpStatusCode: 500 } }],
    ['reset', { message: expect.stringContaining('socket hang up') }],
  ])('throws on a %s HeadObject', async (key, shape) => {
    await expect(driver.exists(key)).rejects.toMatchObject(shape);
    expect(seen.map((r) => r.path)).toEqual([`/b/${key}`]);
  });

  it('copies nothing from a missing source', async () => {
    await expect(driver.copy('missing', 'dest')).resolves.toBeUndefined();

    expect(seen.map((r) => [r.method, r.path])).toEqual([
      ['HEAD', '/b/missing'],
    ]);
    expect(copies()).toHaveLength(0);
  });

  it('sends exactly one CopyObject for a present source', async () => {
    await driver.copy('present', 'dest');

    expect(copies()).toHaveLength(1);
    expect(copies()[0]).toMatchObject({
      method: 'PUT',
      path: '/b/dest',
      headers: { 'x-amz-copy-source': 'b/present' },
    });
  });
});
