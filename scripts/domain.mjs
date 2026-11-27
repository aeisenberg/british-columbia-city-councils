import { createHash } from 'node:crypto';

export const calendarUrl = 'https://app.vancouver.ca/CouncilMeetingPublic/';
const councilHosts = new Set(['council.vancouver.ca', 'app.vancouver.ca']);

export function councilUrl(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || !councilHosts.has(url.hostname) ||
      url.username || url.password || url.port) {
    throw new Error(`Unsupported council URL: ${url.href}`);
  }
  return url.href;
}

export function requireDate(today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error(`Invalid date: ${today}`);
  // UTC noon avoids local time changes; the round trip rejects rolled dates.
  const date = new Date(`${today}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== today) {
    throw new Error(`Invalid date: ${today}`);
  }
  return date;
}

export function dateWindow(today) {
  const date = requireDate(today);
  const offset = days => new Date(date.getTime() + days * 86400000).toISOString().slice(0, 10);
  return { today, start: offset(-14), end: offset(14) };
}

export function vancouverToday() {
  // en-CA formats the local date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

export function meetingFromLink(value, window) {
  const url = councilUrl(value);
  // Match a dated council page ending in "ag.htm", including committee IDs.
  const match = new URL(url).pathname.match(/\/(\d{4})(\d{2})(\d{2})\/([a-z0-9_-]+)ag\.htm$/i);
  if (!match) throw new Error(`Unrecognized meeting link: ${url}`);
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  requireDate(date);
  if (date < window.start || date > window.end) return null;
  const id = match[4].toLowerCase();
  return { date, id, url, directory: `vancoouver/${date}/${id}` };
}

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function requirePdf(bytes, source) {
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error(`Not a PDF: ${source}`);
  }
}
