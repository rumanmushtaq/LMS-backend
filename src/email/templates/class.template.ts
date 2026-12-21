import {
  BaseTemplateData,
  BRAND,
  emailButton,
  emailLinkFallback,
  emailNotice,
  getBaseTemplate,
} from './base.template';

/**
 * Class emails: "your class was approved" and "your class starts soon".
 *
 * Class titles, names and meeting links are typed by users, so every one is
 * escaped before it goes into the HTML. The older templates interpolate raw
 * values; these must not, because a title like `<a href=…>` would otherwise
 * become a real link in the recipient's inbox.
 */

export type ClassEmailAudience = 'student' | 'tutor';

export interface ClassEmailData extends BaseTemplateData {
  audience: ClassEmailAudience;
  firstName: string;
  classTitle: string;
  /** The other party: the tutor's name for a student, the student(s) for a tutor. */
  withName: string;
  /** Start and end, already formatted for display, e.g. "Mon, 5 Jan 2026, 14:00". */
  startText: string;
  endText: string;
  timezone: string;
  /** Where the button goes. */
  actionUrl: string;
  /** Optional external meeting link set by the tutor. */
  meetingLink?: string | null;
}

export interface ClassReminderData extends ClassEmailData {
  minutesBefore: number;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only http(s) links are ever rendered as clickable. */
function safeUrl(url?: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function detailsTable(data: ClassEmailData): string {
  const row = (label: string, value: string) => `
  <tr>
    <td style="padding:8px 0;font-size:14px;color:${BRAND.textMuted};width:110px;vertical-align:top;">${label}</td>
    <td style="padding:8px 0;font-size:14px;color:${BRAND.text};font-weight:600;">${value}</td>
  </tr>`;
  const withLabel = data.audience === 'student' ? 'Tutor' : 'Student';
  const meeting = safeUrl(data.meetingLink);
  return `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:16px 0 24px 0;border-top:1px solid ${BRAND.border};border-bottom:1px solid ${BRAND.border};">
  ${row('Class', escapeHtml(data.classTitle))}
  ${row(withLabel, escapeHtml(data.withName))}
  ${row('Starts', `${escapeHtml(data.startText)} (${escapeHtml(data.timezone)})`)}
  ${row('Ends', `${escapeHtml(data.endText)} (${escapeHtml(data.timezone)})`)}
  ${meeting ? row('Meeting link', `<a href="${escapeHtml(meeting)}" style="color:${BRAND.primary};">${escapeHtml(meeting)}</a>`) : ''}
</table>`.trim();
}

function detailsText(data: ClassEmailData): string {
  const withLabel = data.audience === 'student' ? 'Tutor' : 'Student';
  const meeting = safeUrl(data.meetingLink);
  return [
    `Class: ${data.classTitle}`,
    `${withLabel}: ${data.withName}`,
    `Starts: ${data.startText} (${data.timezone})`,
    `Ends: ${data.endText} (${data.timezone})`,
    meeting ? `Meeting link: ${meeting}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// ─── Class approved ───────────────────────────────────────────────────────

export function getClassApprovedEmail(data: ClassEmailData): RenderedEmail {
  const isStudent = data.audience === 'student';
  const heading = isStudent
    ? `Your class is confirmed, ${escapeHtml(data.firstName)}!`
    : `You approved a class, ${escapeHtml(data.firstName)}`;
  const intro = isStudent
    ? `${escapeHtml(data.withName)} approved your class request. Here are the details:`
    : `You approved the class request from ${escapeHtml(data.withName)}. It is now on your schedule:`;
  const buttonLabel = isStudent ? 'View my classes' : 'View my schedule';

  const content = `
    <h2>${heading}</h2>
    <p>${intro}</p>
    ${detailsTable(data)}
    ${emailButton(buttonLabel, data.actionUrl)}
    <p></p>
    ${emailNotice("We'll email you a reminder before the class starts.")}
    <p></p>
    ${emailLinkFallback(data.actionUrl)}
  `;

  const subject = isStudent
    ? `Class confirmed: ${data.classTitle} - ${data.appName}`
    : `Class approved: ${data.classTitle} - ${data.appName}`;

  const text = `
Hello ${data.firstName},

${isStudent ? `${data.withName} approved your class request.` : `You approved the class request from ${data.withName}.`}

${detailsText(data)}

${buttonLabel}: ${data.actionUrl}

We'll email you a reminder before the class starts.

© ${data.year} ${data.appName}. All rights reserved.
  `.trim();

  return {
    subject,
    html: getBaseTemplate(content, data, {
      preheader: escapeHtml(
        `${data.classTitle} · ${data.startText} (${data.timezone})`,
      ),
    }),
    text,
  };
}

// ─── Class starts soon ────────────────────────────────────────────────────

export function getClassReminderEmail(data: ClassReminderData): RenderedEmail {
  const isStudent = data.audience === 'student';
  const when = `in ${data.minutesBefore} minutes`;
  const heading = `Your class starts ${when}`;
  const intro = isStudent
    ? `Hi ${escapeHtml(data.firstName)}, your class with ${escapeHtml(data.withName)} starts ${when}. Get ready to join.`
    : `Hi ${escapeHtml(data.firstName)}, your class with ${escapeHtml(data.withName)} starts ${when}. Please be ready to start on time.`;
  const buttonLabel = 'Open the class';

  const content = `
    <h2>${heading}</h2>
    <p>${intro}</p>
    ${detailsTable(data)}
    ${emailButton(buttonLabel, data.actionUrl)}
    <p></p>
    ${emailLinkFallback(data.actionUrl)}
  `;

  const subject = `Starts ${when}: ${data.classTitle} - ${data.appName}`;

  const text = `
Hello ${data.firstName},

Your class with ${data.withName} starts ${when}.

${detailsText(data)}

${buttonLabel}: ${data.actionUrl}

© ${data.year} ${data.appName}. All rights reserved.
  `.trim();

  return {
    subject,
    html: getBaseTemplate(content, data, {
      preheader: escapeHtml(`${data.classTitle} starts ${when}`),
    }),
    text,
  };
}
