import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Interval } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import {
  ClassSession,
  ClassSessionDocument,
  ClassStatus,
} from '../schemas/class.schema';
import { User, UserDocument } from '../../users/schemas/user.schema';
import { EmailService } from '../../email/services/email.service';
import { EmailSettingsService } from '../../email/services/email-settings.service';
import { ROOM_PEOPLE_CAP } from '../../video/video-providers';

/** How often the reminder sweep runs, and so the worst-case lateness of a reminder. */
const REMINDER_SWEEP_INTERVAL_MS = 60 * 1000;

type ReminderKind = 30 | 5;

const REMINDER_FIELD: Record<
  ReminderKind,
  'reminder30SentAt' | 'reminder5SentAt'
> = {
  30: 'reminder30SentAt',
  5: 'reminder5SentAt',
};

interface Person {
  _id: Types.ObjectId;
  email?: string;
  firstName?: string;
  lastName?: string;
}

/**
 * Class emails, each sent only when an admin has switched it on:
 *
 *   - class approved          → tutor and student   (classApprovedTutor / classApprovedStudent)
 *   - 30 minutes before start → tutor and students  (reminder30Tutor / reminder30Student)
 *   - 5 minutes before start  → students only       (reminder5Student)
 *
 * The switches are read at send time; a switch that is off means that email
 * is skipped. Email failures are logged and never fail the request or sweep.
 */
@Injectable()
export class ClassEmailService {
  private readonly logger = new Logger(ClassEmailService.name);
  private readonly timezone: string;

  constructor(
    @InjectModel(ClassSession.name)
    private readonly classModel: Model<ClassSessionDocument>,
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    private readonly email: EmailService,
    private readonly settings: EmailSettingsService,
    config: ConfigService,
  ) {
    this.timezone = validTimezone(config.get<string>('app.timezone'));
  }

  // ─── Approval ───────────────────────────────────────────────────────────

  /** Emails the tutor and the requesting student that a class was approved. */
  async sendApprovalEmails(classId: string): Promise<{ sent: number }> {
    const s = await this.settings.get();
    if (!s.classApprovedTutor && !s.classApprovedStudent) return { sent: 0 };

    const c = await this.classModel
      .findById(classId)
      .select(
        '_id title startTime endTime meetingLink tutorId requestedBy students',
      )
      .lean();
    if (!c) return { sent: 0 };

    const tutor = await this.person(c.tutorId);
    const studentId = c.requestedBy ?? c.students?.[0];
    const student = await this.person(studentId);
    const web = this.email.webUrl;
    const base = {
      classTitle: c.title,
      startText: this.format(c.startTime),
      endText: this.format(c.endTime),
      timezone: this.timezone,
      meetingLink: c.meetingLink,
    };

    const sends: Promise<boolean>[] = [];
    if (s.classApprovedStudent && student?.email) {
      sends.push(
        this.email.sendClassApprovedEmail(student.email, {
          ...base,
          audience: 'student',
          firstName: student.firstName || 'there',
          withName: displayName(tutor),
          actionUrl: `${web}/student/classes`,
        }),
      );
    }
    if (s.classApprovedTutor && tutor?.email) {
      sends.push(
        this.email.sendClassApprovedEmail(tutor.email, {
          ...base,
          audience: 'tutor',
          firstName: tutor.firstName || 'there',
          withName: displayName(student, 'your student'),
          actionUrl: `${web}/instructor/classes`,
        }),
      );
    }
    return { sent: await countSent(sends) };
  }

  // ─── Reminders ──────────────────────────────────────────────────────────

  @Interval('class-email-reminder-sweep', REMINDER_SWEEP_INTERVAL_MS)
  async handleReminderSweep(): Promise<void> {
    try {
      const r = await this.sweepReminders();
      if (r.classes > 0) {
        this.logger.log(
          `Class reminder sweep: ${r.emails} email(s) for ${r.classes} class(es)`,
        );
      }
    } catch (error) {
      this.logger.error(`Class reminder sweep failed: ${error.message}`);
    }
  }

  /**
   * Sends the 30- and 5-minute reminders for scheduled classes starting soon.
   *
   * A class is due its N-minute reminder when it is SCHEDULED, starts within
   * the next N minutes and has not had that reminder yet. Each class is
   * claimed (its reminder field stamped, conditioned on still being null)
   * before any email goes out, so two API instances never both send it.
   *
   * When every switch for a reminder is off, nothing is queried or claimed:
   * turning a switch on later still reminds classes that start after that.
   */
  async sweepReminders(now: Date = new Date()): Promise<{
    classes: number;
    emails: number;
  }> {
    const s = await this.settings.get();
    let classes = 0;
    let emails = 0;

    for (const minutes of [30, 5] as ReminderKind[]) {
      const toTutor = minutes === 30 && s.reminder30Tutor;
      const toStudents =
        minutes === 30 ? s.reminder30Student : s.reminder5Student;
      if (!toTutor && !toStudents) continue;

      const r = await this.sendReminders(minutes, now, { toTutor, toStudents });
      classes += r.classes;
      emails += r.emails;
    }
    return { classes, emails };
  }

  private async sendReminders(
    minutes: ReminderKind,
    now: Date,
    to: { toTutor: boolean; toStudents: boolean },
  ): Promise<{ classes: number; emails: number }> {
    const field = REMINDER_FIELD[minutes];
    const due = await this.classModel
      .find({
        status: ClassStatus.SCHEDULED,
        startTime: {
          $gt: now,
          $lte: new Date(now.getTime() + minutes * 60_000),
        },
        [field]: null,
      })
      .select(
        '_id title startTime endTime meetingLink tutorId students visibility maxStudents',
      )
      .lean();

    let classes = 0;
    let emails = 0;
    for (const c of due) {
      const claimed = await this.classModel
        .findOneAndUpdate(
          { _id: c._id, [field]: null },
          { $set: { [field]: now } },
        )
        .lean();
      if (!claimed) continue; // another instance already sent it
      classes += 1;

      try {
        emails += await this.remindClass(c, minutes, to);
      } catch (error) {
        this.logger.error(
          `Reminder (${minutes} min) for class ${String(c._id)} failed: ${error.message}`,
        );
      }
    }
    return { classes, emails };
  }

  private async remindClass(
    c: any,
    minutes: ReminderKind,
    to: { toTutor: boolean; toStudents: boolean },
  ): Promise<number> {
    const classId = String(c._id);
    const web = this.email.webUrl;
    const tutor = await this.person(c.tutorId);
    const studentIds = (c.students ?? []).map((s: any) => s._id ?? s);
    const students = studentIds.length
      ? ((await this.userModel
          .find({ _id: { $in: studentIds }, isDeleted: { $ne: true } })
          .select('_id email firstName lastName')
          .lean()) as unknown as Person[])
      : [];

    // Same rule the start alert uses: a class that fits the two-way room is
    // taught there, a bigger group class is a one-way broadcast.
    const twoWay =
      c.visibility !== 'group' || (c.maxStudents ?? 0) + 1 <= ROOM_PEOPLE_CAP;
    const base = {
      classTitle: c.title,
      startText: this.format(c.startTime),
      endText: this.format(c.endTime),
      timezone: this.timezone,
      meetingLink: c.meetingLink,
      minutesBefore: minutes,
    };

    const sends: Promise<boolean>[] = [];
    if (to.toStudents) {
      for (const st of students) {
        if (!st.email) continue;
        sends.push(
          this.email.sendClassReminderEmail(st.email, {
            ...base,
            audience: 'student',
            firstName: st.firstName || 'there',
            withName: displayName(tutor),
            actionUrl: twoWay
              ? `${web}/classes/${classId}/room`
              : `${web}/student/classes/${classId}/live`,
          }),
        );
      }
    }
    if (to.toTutor && tutor?.email) {
      sends.push(
        this.email.sendClassReminderEmail(tutor.email, {
          ...base,
          audience: 'tutor',
          firstName: tutor.firstName || 'there',
          withName: studentsLabel(students),
          actionUrl: twoWay
            ? `${web}/classes/${classId}/room`
            : `${web}/instructor/classes/${classId}/live`,
        }),
      );
    }
    return countSent(sends);
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  private async person(ref: any): Promise<Person | null> {
    if (!ref) return null;
    const id = ref._id ?? ref;
    return (await this.userModel
      .findOne({ _id: id, isDeleted: { $ne: true } })
      .select('_id email firstName lastName')
      .lean()) as unknown as Person | null;
  }

  private format(date: Date): string {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: this.timezone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(date));
  }
}

function displayName(
  p: Person | null | undefined,
  fallback = 'your tutor',
): string {
  const name = [p?.firstName, p?.lastName].filter(Boolean).join(' ').trim();
  return name || fallback;
}

function studentsLabel(students: Person[]): string {
  if (students.length === 0) return 'no students enrolled yet';
  if (students.length === 1) return displayName(students[0], '1 student');
  return `${students.length} students`;
}

async function countSent(sends: Promise<boolean>[]): Promise<number> {
  const results = await Promise.allSettled(sends);
  return results.filter((r) => r.status === 'fulfilled' && r.value === true)
    .length;
}

/** Falls back to UTC when APP_TIMEZONE is not a zone Intl recognises. */
export function validTimezone(tz?: string): string {
  const zone = (tz || 'UTC').trim();
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}
