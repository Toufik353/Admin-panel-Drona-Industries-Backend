import nodemailer from 'nodemailer';
import { config } from '../config.js';

const transport = config.smtp
  ? nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    })
  : null;

export const mailEnabled = () => !!transport;

/**
 * Sends an email when SMTP is configured.
 * @returns {Promise<boolean>} true only if the message was handed to the SMTP server
 */
export async function sendMail({ to, subject, text }) {
  if (!transport) return false;
  try {
    await transport.sendMail({ from: config.mailFrom, to, subject, text });
    return true;
  } catch (err) {
    console.error('[mail] delivery failed:', err.message);
    return false;
  }
}
