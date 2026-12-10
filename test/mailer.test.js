'use strict';

/**
 * Mailer transport options.
 *
 * The SMTP transport must not attempt implicit TLS against a local mail
 * transfer agent (127.0.0.1 / localhost / ::1) - most local MTAs speak plain
 * SMTP - but must keep the configured `secure` flag for a real remote host.
 *
 * nodemailer is stubbed so no socket is opened; we only inspect the options our
 * mailer hands to it.
 *
 * Run with: `npm test` (node --test).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const nodemailer = require('nodemailer');
const config = require('../src/config');

const captured = [];
nodemailer.createTransport = (options) => {
  captured.push(options);
  return { sendMail: async () => ({}) };
};

// A fresh mailer module means a fresh (uncached) transport each time.
function freshMailer() {
  delete require.cache[require.resolve('../src/services/mailer')];
  return require('../src/services/mailer');
}

config.mail.transport = 'smtp';

test('mailer transport options', async (t) => {
  await t.test('a local MTA is plain SMTP: secure off, TLS upgrade ignored', async () => {
    config.mail.smtp = { host: '127.0.0.1', port: 25, secure: true, user: '', pass: '' };
    captured.length = 0;
    const mailer = freshMailer();
    await mailer.sendMail({ to: 'a@b.c', subject: 's', text: 'hi' });
    assert.equal(captured.length, 1);
    const options = captured[0];
    assert.equal(options.host, '127.0.0.1');
    assert.equal(options.secure, false, 'a local MTA is never asked for implicit TLS');
    assert.equal(options.ignoreTLS, true);
    assert.equal(options.auth, undefined);
  });

  await t.test('a remote host keeps the configured secure flag', async () => {
    config.mail.smtp = { host: 'smtp.example.com', port: 465, secure: true, user: 'u', pass: 'p' };
    captured.length = 0;
    const mailer = freshMailer();
    await mailer.sendMail({ to: 'a@b.c', subject: 's', text: 'hi' });
    const options = captured[0];
    assert.equal(options.host, 'smtp.example.com');
    assert.equal(options.secure, true);
    assert.equal(options.ignoreTLS, false);
    assert.deepEqual(options.auth, { user: 'u', pass: 'p' });
  });
});
