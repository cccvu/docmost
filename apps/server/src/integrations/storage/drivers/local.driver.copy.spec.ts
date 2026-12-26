import * as fs from 'fs-extra';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { LocalDriver } from './local.driver';

jest.mock('fs-extra', () => {
  const actual = jest.requireActual('fs-extra');
  return {
    ...actual,
    copy: jest.fn((...args) => actual.copy(...args)),
    rename: jest.fn((...args) => actual.rename(...args)),
  };
});

const copyMock = fs.copy as unknown as jest.Mock;
const renameMock = fs.rename as unknown as jest.Mock;

describe('LocalDriver.copy', () => {
  let root: string;
  let driver: LocalDriver;

  const read = (path: string) => fs.readFile(join(root, path), 'utf8');
  const list = async (path: string) =>
    (await fs.readdir(join(root, path))).sort();

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'local-driver-copy-'));
    driver = new LocalDriver({ storagePath: root });
    await fs.outputFile(join(root, 'files/source'), 'new bytes');
    await fs.outputFile(join(root, 'files/dest'), 'original bytes');
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await fs.remove(root);
  });

  it('leaves the destination intact when the copy fails part-way', async () => {
    // As fs-extra overwrites: unlink the target, then write into it.
    copyMock.mockImplementationOnce(async (_from: string, to: string) => {
      await fs.remove(to);
      await fs.writeFile(to, 'part');
      throw new Error('ENOSPC: no space left on device');
    });

    await expect(driver.copy('files/source', 'files/dest')).rejects.toThrow(
      'Failed to copy file: ENOSPC',
    );

    expect(await read('files/dest')).toBe('original bytes');
    expect(await list('files')).toEqual(['dest', 'source']);
  });

  it('leaves the destination intact when the rename fails', async () => {
    renameMock.mockRejectedValueOnce(new Error('EIO: i/o error'));

    await expect(driver.copy('files/source', 'files/dest')).rejects.toThrow(
      'Failed to copy file: EIO',
    );

    const [tmpPath] = renameMock.mock.calls[0];
    expect(dirname(tmpPath)).toBe(join(root, 'files'));
    expect(await read('files/dest')).toBe('original bytes');
    expect(await list('files')).toEqual(['dest', 'source']);
  });

  it('overwrites the destination and leaves no temp file', async () => {
    await driver.copy('files/source', 'files/dest');

    expect(await read('files/dest')).toBe('new bytes');
    expect(await list('files')).toEqual(['dest', 'source']);
  });

  it('creates missing parent directories of the destination', async () => {
    await driver.copy('files/source', 'a/b/c/dest');

    expect(await read('a/b/c/dest')).toBe('new bytes');
    expect(await list('a/b/c')).toEqual(['dest']);
  });

  it('does nothing when the source is missing', async () => {
    await expect(
      driver.copy('files/missing', 'files/dest'),
    ).resolves.toBeUndefined();

    expect(copyMock).not.toHaveBeenCalled();
    expect(await read('files/dest')).toBe('original bytes');
    expect(await list('files')).toEqual(['dest', 'source']);
  });
});
