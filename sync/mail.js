import nodemailer from 'nodemailer';
import { SMTP_URL, MAIL_FROM } from './config.js';

const transport = SMTP_URL ? nodemailer.createTransport(SMTP_URL) : null;

export async function sendMail({ to, subject, text }) {
  if (!transport) throw new Error('Mail is not configured (SMTP_URL)');
  // The address as an object, so that nothing in it is read as more addresses.
  await transport.sendMail({ from: MAIL_FROM, to: { name: '', address: to }, subject, text });
}
