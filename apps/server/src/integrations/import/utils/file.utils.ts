import * as yauzl from 'yauzl';
import * as path from 'path';
import * as fs from 'node:fs';

export enum FileTaskType {
  Import = 'import',
  Export = 'export',
}

export enum FileImportSource {
  Generic = 'generic',
  Notion = 'notion',
  Confluence = 'confluence',
}

export enum FileTaskStatus {
  Processing = 'processing',
  Success = 'success',
  Failed = 'failed',
}

export function getFileTaskFolderPath(
  type: FileTaskType,
  workspaceId: string,
): string {
  switch (type) {
    case FileTaskType.Import:
      return `${workspaceId}/imports`;
    case FileTaskType.Export:
      return `${workspaceId}/exports`;
  }
}

const COMPRESSION_HEADROOM = 10;
const MIN_EXTRACTED_BYTES = 256 * 1024 * 1024;
// CCC #1035 (UPSTREAM_MODIFICATIONS §336): 250,000 → 50,000, a literal (this file imports no fork code); the fork pins
// it equal to MAX_IMPORT_METADATA_ENTRIES and words the refusal for the user (import-limits.ts)
export const MAX_ENTRIES = 50_000;

type SizeBudget = { used: number; max: number };

// CCC #1035 (§336): resolves to the bytes extracted, which bound what the import may upload (import-budget.ts); `signal`
// (the import's deadline) stops the extraction: rejected with its reason, the archive closed, the entry's streams destroyed
export async function extractZip(
  source: string,
  target: string,
  signal?: AbortSignal,
): Promise<number> {
  const { size: compressedSize } = await fs.promises.stat(source);
  const max = Math.max(
    compressedSize * COMPRESSION_HEADROOM,
    MIN_EXTRACTED_BYTES,
  );
  const budget = { used: 0, max };
  await extractZipInternal(source, target, true, budget, signal);
  return budget.used;
}

function extractZipInternal(
  source: string,
  target: string,
  allowNested: boolean,
  budget: SizeBudget,
  signal?: AbortSignal, // CCC #1035 (§336)
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason); // CCC #1035 (§336)
    yauzl.open(
      source,
      {
        lazyEntries: true,
        decodeStrings: false,
        autoClose: true,
        validateEntrySizes: true,
      },
      (err, zipfile) => {
        if (err) return reject(err);
        // CCC #1035 (§336): at the deadline the open entry's streams are destroyed with the reason (their error
        // handlers reject, and remove an inner zip), the archive is closed and no further entry is read
        const open = new Set<{ destroy(e?: Error): unknown }>();
        const onAbort = () => (zipfile.close(), open.forEach((s) => s.destroy(signal!.reason)), reject(signal!.reason));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        zipfile.once('close', () => signal?.removeEventListener('abort', onAbort));

        // Handle one level of nested ZIP if allowed
        if (allowNested && zipfile.entryCount === 1) {
          zipfile.readEntry();
          zipfile.once('entry', (entry) => {
            const name = entry.fileName.toString('utf8').replace(/^\/+/, '');
            const isZip =
              !/\/$/.test(entry.fileName) &&
              name.toLowerCase().endsWith('.zip');
            if (isZip) {
              // temporary name to avoid overwriting file
              const nestedPath = source.endsWith('.zip')
                ? source.slice(0, -4) + '.inner.zip'
                : source + '.inner.zip';

              budget.used += entry.uncompressedSize;
              if (budget.used > budget.max) {
                return reject(
                  new Error(
                    'Import archive exceeds the allowed extracted size limit',
                  ),
                );
              }

              zipfile.openReadStream(entry, (openErr, rs) => {
                if (signal?.aborted) return void rs?.destroy(); // CCC #1080 (§336): a stream opened after the abort is never written
                if (openErr) return reject(openErr);
                const ws = fs.createWriteStream(nestedPath);
                // CCC #1035 (§336): the inner zip is removed whether or not it is written and extracted
                const removeInner = () => fs.rmSync(nestedPath, { force: true });
                const fail = (e: unknown) => (removeInner(), reject(e));
                open.add(rs).add(ws); // CCC #1035 (§336)
                rs.on('error', fail);
                ws.on('error', fail);
                ws.on('finish', () => {
                  zipfile.close();
                  extractZipInternal(nestedPath, target, false, budget, signal)
                    .finally(removeInner)
                    .then(resolve, reject);
                });
                rs.pipe(ws);
              });
            } else {
              zipfile.close();
              extractZipInternal(source, target, false, budget, signal).then(
                resolve,
                reject,
              );
            }
          });
          zipfile.once('error', reject);
          return;
        }

        if (zipfile.entryCount > MAX_ENTRIES) {
          zipfile.close();
          // CCC #1035 (§336): names the limit (import-limits.ts AUTHORED_ARCHIVE_ERRORS shows it to the user); CCC #1080:
          // built from MAX_ENTRIES, so the text cannot drift from the cap
          const cap = MAX_ENTRIES.toLocaleString('en-US');
          return reject(
            new Error(
              `Import archive has more than ${cap} files and folders; an import is limited to ${cap}`,
            ),
          );
        }

        // Normal extraction
        zipfile.readEntry();
        zipfile.on('entry', (entry) => {
          if (signal?.aborted) return; // CCC #1035 (§336)
          const name = entry.fileName.toString('utf8');
          const safe = name.replace(/^\/+/, '');

          const validationError = yauzl.validateFileName(safe);
          if (validationError) {
            console.warn(`Skipping invalid entry (${validationError})`);
            zipfile.readEntry();
            return;
          }

          if (safe.startsWith('__MACOSX/')) {
            zipfile.readEntry();
            return;
          }

          const fullPath = path.join(target, safe);

          const resolved = path.resolve(fullPath);
          const targetResolved = path.resolve(target);

          if (!resolved.startsWith(targetResolved + path.sep)) {
            console.warn(`Skipping entry (path outside target): ${safe}`);
            zipfile.readEntry();
            return;
          }

          // Handle directories
          if (/\/$/.test(name)) {
            try {
              fs.mkdirSync(fullPath, { recursive: true });
            } catch (mkdirErr: any) {
              if (mkdirErr.code === 'ENAMETOOLONG') {
                console.warn(`Skipping directory (path too long): ${fullPath}`);
                zipfile.readEntry();
                return;
              }
              return reject(mkdirErr);
            }
            zipfile.readEntry();
            return;
          }

          budget.used += entry.uncompressedSize;
          if (budget.used > budget.max) {
            return reject(
              new Error(
                'Import archive exceeds the allowed extracted size limit',
              ),
            );
          }

          // Handle files
          try {
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          } catch (mkdirErr: any) {
            if (mkdirErr.code === 'ENAMETOOLONG') {
              console.warn(
                `Skipping file directory creation (path too long): ${fullPath}`,
              );
              zipfile.readEntry();
              return;
            }
            return reject(mkdirErr);
          }

          zipfile.openReadStream(entry, (openErr, rs) => {
            if (signal?.aborted) return void rs?.destroy(); // CCC #1080 (§336): a stream opened after the abort is never written
            if (openErr) return reject(openErr);

            let ws: fs.WriteStream;
            try {
              ws = fs.createWriteStream(fullPath);
            } catch (openWsErr: any) {
              if (openWsErr.code === 'ENAMETOOLONG') {
                console.warn(
                  `Skipping file write (path too long): ${fullPath}`,
                );
                zipfile.readEntry();
                return;
              }
              return reject(openWsErr);
            }

            open.clear(); // CCC #1035 (§336): the entry being written
            open.add(rs).add(ws);
            rs.on('error', (err) => reject(err));
            ws.on('error', (err) => {
              if ((err as any).code === 'ENAMETOOLONG') {
                console.warn(
                  `Skipping file write on stream (path too long): ${fullPath}`,
                );
                zipfile.readEntry();
              } else {
                reject(err);
              }
            });
            ws.on('finish', () => zipfile.readEntry());
            rs.pipe(ws);
          });
        });

        zipfile.on('end', () => resolve());
        zipfile.on('error', (err) => reject(err));
      },
    );
  });
}

export function cleanUrlString(url: string): string {
  if (!url) return null;
  const [mainUrl] = url.split('?', 1);
  return mainUrl;
}
