import { ClassEmailService, validTimezone } from './class-email.service';
import { ClassStatus } from '../schemas/class.schema';
import {
  EMAIL_SETTINGS_DEFAULTS,
  EmailSettingsValues,
} from '../../email/schemas/email-settings.schema';
import {
  escapeHtml,
  getClassApprovedEmail,
  getClassReminderEmail,
} from '../../email/templates/class.template';

/**
 * Class emails: sent on approval and 30 / 5 minutes before a class, and only
 * when the matching admin switch is on. The two things that matter most are
 * "a switch that is off sends nothing" and "each reminder goes out once".
 */
const CLASS_ID = 'ccccccccccccccccccccccc1';
const TUTOR_ID = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const STUDENT_A = 'bbbbbbbbbbbbbbbbbbbbbbb1';
const STUDENT_B = 'bbbbbbbbbbbbbbbbbbbbbbb2';

const NOW = new Date('2026-01-01T12:00:00Z');

const users: Record<string, any> = {
  [TUTOR_ID]: {
    _id: TUTOR_ID,
    email: 'tutor@example.com',
    firstName: 'Tia',
    lastName: 'Tutor',
  },
  [STUDENT_A]: {
    _id: STUDENT_A,
    email: 'a@example.com',
    firstName: 'Ana',
    lastName: 'Lopez',
  },
  [STUDENT_B]: {
    _id: STUDENT_B,
    email: 'b@example.com',
    firstName: 'Ben',
    lastName: 'Kim',
  },
};

const chain = (value: any) => ({
  select: () => ({ lean: () => Promise.resolve(value) }),
  lean: () => Promise.resolve(value),
});

const klass = (overrides: Record<string, unknown> = {}) => ({
  _id: CLASS_ID,
  title: 'Linear Algebra',
  startTime: new Date('2026-01-01T12:20:00Z'),
  endTime: new Date('2026-01-01T13:20:00Z'),
  meetingLink: null,
  tutorId: TUTOR_ID,
  requestedBy: STUDENT_A,
  students: [STUDENT_A, STUDENT_B],
  visibility: 'private',
  maxStudents: 1,
  ...overrides,
});

function build(opts: {
  settings?: Partial<EmailSettingsValues>;
  /** Classes the reminder query returns, keyed by reminder field. */
  due?: { reminder30SentAt?: any[]; reminder5SentAt?: any[] };
  approvedClass?: any;
  claimResult?: any;
}) {
  const settingsValues = { ...EMAIL_SETTINGS_DEFAULTS, ...opts.settings };
  const settings: any = { get: jest.fn().mockResolvedValue(settingsValues) };

  const find = jest.fn((q: any) => {
    const field =
      'reminder30SentAt' in q ? 'reminder30SentAt' : 'reminder5SentAt';
    return chain(opts.due?.[field] ?? []);
  });
  const findOneAndUpdate = jest
    .fn()
    .mockReturnValue(
      chain(
        opts.claimResult === undefined ? { _id: CLASS_ID } : opts.claimResult,
      ),
    );
  const findById = jest
    .fn()
    .mockReturnValue(chain(opts.approvedClass ?? klass()));
  const classModel: any = { find, findOneAndUpdate, findById };

  const userModel: any = {
    findOne: jest.fn((q: any) => chain(users[String(q._id)] ?? null)),
    find: jest.fn((q: any) =>
      chain(q._id.$in.map((id: any) => users[String(id)]).filter(Boolean)),
    ),
  };

  const email: any = {
    webUrl: 'https://web.example',
    sendClassApprovedEmail: jest.fn().mockResolvedValue(true),
    sendClassReminderEmail: jest.fn().mockResolvedValue(true),
  };
  const config: any = { get: () => 'UTC' };

  const service = new ClassEmailService(
    classModel,
    userModel,
    email,
    settings,
    config,
  );
  return { service, email, find, findOneAndUpdate, findById, settings };
}

const recipients = (mock: jest.Mock) => mock.mock.calls.map((c) => c[0]).sort();

// ─── Approval ─────────────────────────────────────────────────────────────

describe('sendApprovalEmails', () => {
  it('sends nothing and reads no class when both approval switches are off', async () => {
    const { service, email, findById } = build({});
    const res = await service.sendApprovalEmails(CLASS_ID);
    expect(res.sent).toBe(0);
    expect(findById).not.toHaveBeenCalled();
    expect(email.sendClassApprovedEmail).not.toHaveBeenCalled();
  });

  it('emails both the tutor and the student when both switches are on', async () => {
    const { service, email } = build({
      settings: { classApprovedTutor: true, classApprovedStudent: true },
    });
    const res = await service.sendApprovalEmails(CLASS_ID);
    expect(res.sent).toBe(2);
    expect(recipients(email.sendClassApprovedEmail)).toEqual([
      'a@example.com',
      'tutor@example.com',
    ]);
    const toStudent = email.sendClassApprovedEmail.mock.calls.find(
      (c: any[]) => c[0] === 'a@example.com',
    )[1];
    expect(toStudent).toMatchObject({
      audience: 'student',
      firstName: 'Ana',
      withName: 'Tia Tutor',
      actionUrl: 'https://web.example/student/classes',
      timezone: 'UTC',
    });
  });

  it('emails only the student when only the student switch is on', async () => {
    const { service, email } = build({
      settings: { classApprovedStudent: true },
    });
    await service.sendApprovalEmails(CLASS_ID);
    expect(recipients(email.sendClassApprovedEmail)).toEqual(['a@example.com']);
  });

  it('emails only the tutor when only the tutor switch is on', async () => {
    const { service, email } = build({
      settings: { classApprovedTutor: true },
    });
    await service.sendApprovalEmails(CLASS_ID);
    expect(recipients(email.sendClassApprovedEmail)).toEqual([
      'tutor@example.com',
    ]);
    expect(email.sendClassApprovedEmail.mock.calls[0][1]).toMatchObject({
      audience: 'tutor',
      withName: 'Ana Lopez',
      actionUrl: 'https://web.example/instructor/classes',
    });
  });
});

// ─── Reminders ────────────────────────────────────────────────────────────

describe('sweepReminders — switches', () => {
  it('does not query or claim anything when every reminder switch is off', async () => {
    const { service, find, findOneAndUpdate, email } = build({
      due: { reminder30SentAt: [klass()], reminder5SentAt: [klass()] },
    });
    const res = await service.sweepReminders(NOW);
    expect(res).toEqual({ classes: 0, emails: 0 });
    expect(find).not.toHaveBeenCalled();
    expect(findOneAndUpdate).not.toHaveBeenCalled();
    expect(email.sendClassReminderEmail).not.toHaveBeenCalled();
  });

  it('30-minute reminder goes to the tutor and every student when both are on', async () => {
    const { service, email } = build({
      settings: { reminder30Tutor: true, reminder30Student: true },
      due: { reminder30SentAt: [klass()] },
    });
    const res = await service.sweepReminders(NOW);
    expect(res).toEqual({ classes: 1, emails: 3 });
    expect(recipients(email.sendClassReminderEmail)).toEqual([
      'a@example.com',
      'b@example.com',
      'tutor@example.com',
    ]);
    for (const call of email.sendClassReminderEmail.mock.calls) {
      expect(call[1].minutesBefore).toBe(30);
    }
  });

  it('30-minute reminder skips students when only the tutor switch is on', async () => {
    const { service, email } = build({
      settings: { reminder30Tutor: true },
      due: { reminder30SentAt: [klass()] },
    });
    await service.sweepReminders(NOW);
    expect(recipients(email.sendClassReminderEmail)).toEqual([
      'tutor@example.com',
    ]);
  });

  it('5-minute reminder goes to students only, never the tutor', async () => {
    const { service, email, find } = build({
      settings: { reminder5Student: true },
      due: {
        reminder5SentAt: [
          klass({ startTime: new Date('2026-01-01T12:04:00Z') }),
        ],
      },
    });
    const res = await service.sweepReminders(NOW);
    expect(res.emails).toBe(2);
    expect(recipients(email.sendClassReminderEmail)).toEqual([
      'a@example.com',
      'b@example.com',
    ]);
    expect(email.sendClassReminderEmail.mock.calls[0][1].minutesBefore).toBe(5);
    // Only the 5-minute query ran; the 30-minute switches are off.
    expect(find).toHaveBeenCalledTimes(1);
  });
});

describe('sweepReminders — selection and exactly-once', () => {
  it('selects SCHEDULED classes starting within the window that were not reminded', async () => {
    const { service, find } = build({ settings: { reminder30Student: true } });
    await service.sweepReminders(NOW);
    const q = find.mock.calls[0][0];
    expect(q.status).toBe(ClassStatus.SCHEDULED);
    expect(q.startTime.$gt).toEqual(NOW);
    expect(q.startTime.$lte).toEqual(new Date('2026-01-01T12:30:00Z'));
    expect(q.reminder30SentAt).toBeNull();
  });

  it('uses a 5-minute window for the 5-minute reminder', async () => {
    const { service, find } = build({ settings: { reminder5Student: true } });
    await service.sweepReminders(NOW);
    const q = find.mock.calls[0][0];
    expect(q.startTime.$lte).toEqual(new Date('2026-01-01T12:05:00Z'));
    expect(q.reminder5SentAt).toBeNull();
  });

  it('claims the class before emailing', async () => {
    const { service, findOneAndUpdate } = build({
      settings: { reminder30Student: true },
      due: { reminder30SentAt: [klass()] },
    });
    await service.sweepReminders(NOW);
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: CLASS_ID, reminder30SentAt: null },
      { $set: { reminder30SentAt: NOW } },
    );
  });

  it('emails nobody when another instance already claimed the class', async () => {
    const { service, email } = build({
      settings: { reminder30Tutor: true, reminder30Student: true },
      due: { reminder30SentAt: [klass()] },
      claimResult: null,
    });
    const res = await service.sweepReminders(NOW);
    expect(res).toEqual({ classes: 0, emails: 0 });
    expect(email.sendClassReminderEmail).not.toHaveBeenCalled();
  });

  it('links a big group class to the broadcast page', async () => {
    const { service, email } = build({
      settings: { reminder30Tutor: true, reminder30Student: true },
      due: {
        reminder30SentAt: [klass({ visibility: 'group', maxStudents: 500 })],
      },
    });
    await service.sweepReminders(NOW);
    const byTo = Object.fromEntries(
      email.sendClassReminderEmail.mock.calls.map((c: any[]) => [
        c[0],
        c[1].actionUrl,
      ]),
    );
    expect(byTo['a@example.com']).toBe(
      `https://web.example/student/classes/${CLASS_ID}/live`,
    );
    expect(byTo['tutor@example.com']).toBe(
      `https://web.example/instructor/classes/${CLASS_ID}/live`,
    );
  });

  it('a failed send does not stop the sweep', async () => {
    const { service, email } = build({
      settings: { reminder30Student: true },
      due: { reminder30SentAt: [klass()] },
    });
    email.sendClassReminderEmail
      .mockRejectedValueOnce(new Error('smtp down'))
      .mockResolvedValueOnce(true);
    const res = await service.sweepReminders(NOW);
    expect(res).toEqual({ classes: 1, emails: 1 });
  });
});

// ─── Templates ────────────────────────────────────────────────────────────

describe('class email templates', () => {
  const data = {
    appName: 'Varona Academy',
    year: 2026,
    audience: 'student' as const,
    firstName: 'Ana',
    classTitle: '<script>alert(1)</script> Maths',
    withName: 'Tia "T" Tutor',
    startText: 'Thu, 1 Jan 2026, 12:20',
    endText: 'Thu, 1 Jan 2026, 13:20',
    timezone: 'UTC',
    actionUrl: 'https://web.example/student/classes',
    meetingLink: 'javascript:alert(1)',
  };

  it('escapes user-typed text in the HTML', () => {
    const { html, subject } = getClassApprovedEmail(data);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(subject).toContain('Class confirmed');
  });

  it('never renders a non-http meeting link', () => {
    const { html, text } = getClassApprovedEmail(data);
    expect(html).not.toContain('javascript:');
    expect(text).not.toContain('javascript:');
  });

  it('renders a valid meeting link', () => {
    const { html } = getClassApprovedEmail({
      ...data,
      meetingLink: 'https://meet.example/abc',
    });
    expect(html).toContain('https://meet.example/abc');
  });

  it('says how soon the class starts in a reminder', () => {
    const { subject, text } = getClassReminderEmail({
      ...data,
      minutesBefore: 5,
    });
    expect(subject).toContain('Starts in 5 minutes');
    expect(text).toContain('starts in 5 minutes');
  });

  it('escapeHtml handles all special characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('validTimezone falls back to UTC for an unknown zone', () => {
    expect(validTimezone('America/Bogota')).toBe('America/Bogota');
    expect(validTimezone('Not/AZone')).toBe('UTC');
    expect(validTimezone(undefined)).toBe('UTC');
  });
});
