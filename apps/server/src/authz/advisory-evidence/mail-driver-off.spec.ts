/**
 * wiki-v2 #967: runtime evidence for the accepted nodemailer advisories (GHSA-2x7j-588g-ccc2, GHSA-v53p-9fqp-m79j) in
 * the fork. Production sets no MAIL_DRIVER for docmost (infra/terraform/ecs.tf; all real mail is the platform's), so
 * the engine falls back to its `log` driver and nodemailer's transport is never constructed: the vulnerable code
 * (SMTP transport, address parsing on send) never runs.
 *
 * Boots the REAL mail providers (`mailDriverConfigProvider`, `mailDriverProvider`) over the REAL EnvironmentService
 * and ConfigService with the production shape (no MAIL_DRIVER, NODE_ENV=production), spies on
 * `nodemailer.createTransport`, and proves the spy is live with an SMTP control.
 */
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { mailDriverConfigProvider, mailDriverProvider } from '../../integrations/mail/providers/mail.provider';
import { MAIL_DRIVER_TOKEN } from '../../integrations/mail/mail.constants';
import { LogDriver, SmtpDriver } from '../../integrations/mail/drivers';
import type { MailDriver } from '../../integrations/mail/drivers/interfaces/mail-driver.interface';

const SRC = join(__dirname, '..', '..');

async function bootDriver(env: Record<string, string>): Promise<MailDriver> {
  const moduleRef = await Test.createTestingModule({
    providers: [
      { provide: ConfigService, useValue: new ConfigService(env) },
      EnvironmentService,
      mailDriverConfigProvider,
      mailDriverProvider,
    ],
  }).compile();
  return moduleRef.get<MailDriver>(MAIL_DRIVER_TOKEN);
}

describe('nodemailer is never reached with the production mail configuration', () => {
  let createTransport: jest.SpyInstance;
  beforeEach(() => {
    createTransport = jest.spyOn(nodemailer, 'createTransport');
  });
  afterEach(() => createTransport.mockRestore());

  it('no MAIL_DRIVER (production): the log driver, no transport constructed, and sending touches no transport', async () => {
    const driver = await bootDriver({ NODE_ENV: 'production', APP_URL: 'https://wiki.example.com' });
    expect(driver).toBeInstanceOf(LogDriver);
    await driver.sendMail({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't', html: '<p>h</p>' } as any);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('control: MAIL_DRIVER=smtp does construct the transport (the spy is live)', async () => {
    createTransport.mockReturnValue({ sendMail: async () => undefined } as any);
    const driver = await bootDriver({ NODE_ENV: 'production', MAIL_DRIVER: 'smtp', SMTP_HOST: 'localhost', SMTP_PORT: '25' });
    expect(driver).toBeInstanceOf(SmtpDriver);
    expect(createTransport).toHaveBeenCalledTimes(1);
  });

  it('nodemailer is loaded at runtime only by the SMTP driver (two files use its options type, which TypeScript erases)', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const p = join(dir, name);
        if (name === 'node_modules' || name === 'ee') return [];
        if (statSync(p).isDirectory()) return files(p);
        return /\.tsx?$/.test(name) && !/\.spec\.tsx?$/.test(name) ? [p] : [];
      });
    const importers = files(SRC)
      .filter((f) => /from\s+'nodemailer(\/[^']*)?'|require\(\s*'nodemailer/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f))
      .sort();
    expect(importers).toEqual([
      'integrations/mail/drivers/smtp.driver.ts',
      'integrations/mail/interfaces/mail.interface.ts',
      'integrations/mail/providers/mail.provider.ts',
    ]);
    for (const typeOnly of ['integrations/mail/interfaces/mail.interface.ts', 'integrations/mail/providers/mail.provider.ts']) {
      const src = readFileSync(join(SRC, typeOnly), 'utf8');
      expect(src).toContain("import SMTPTransport from 'nodemailer/lib/smtp-transport';");
      // Every other use is the `.Options` type: no value use, so the import is elided from the emitted JavaScript.
      const uses = [...src.matchAll(/SMTPTransport(\.\w+)?/g)].slice(1).map((m) => m[0]);
      expect(uses.length).toBeGreaterThan(0);
      expect(uses.every((u) => u === 'SMTPTransport.Options')).toBe(true);
    }
  });
});
