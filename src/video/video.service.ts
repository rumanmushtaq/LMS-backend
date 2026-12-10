import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Interval } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import {
  ClassSession,
  ClassSessionDocument,
  ClassStatus,
} from '../classes/schemas/class.schema';
import {
  BROADCAST,
  DEFAULT_SAFETY_PERCENT,
  hasKeys,
  monthKey,
  PROVIDER_DEFAULTS,
  VIDEO_PROVIDERS,
  VideoProviderKey,
} from './video-providers';
import {
  VideoProviderSetting,
  VideoProviderSettingDocument,
} from './schemas/video-provider-setting.schema';
import { VideoUsage, VideoUsageDocument } from './schemas/video-usage.schema';
import {
  agoraToken,
  hmsAuthToken,
  livekitToken,
  roomNameFor,
  RoomUser,
  streamToken,
} from './video-tokens';
import { dailyMeetingToken, dailyRoomUrl, hmsRoomId } from './video-rooms';

/** The room opens this long before the start and closes this long after the end. */
const OPENS_BEFORE_MS = 15 * 60 * 1000;
const CLOSES_AFTER_MS = 30 * 60 * 1000;

/** A class may run over; reserve this many extra minutes per person. */
const RESERVE_EXTRA_MINUTES = 15;

/** Hosted rooms ping once a minute; a ping this close to the last one adds nothing. */
const MIN_PING_GAP_MS = 50 * 1000;

/** A visit with no ping for this long is over. */
const PRESENCE_TIMEOUT_MS = 3 * 60 * 1000;

/** Give up after this many services fail for one class in a row. */
const MAX_PICK_ATTEMPTS = VIDEO_PROVIDERS.length;

export type PickResult = VideoProviderKey | typeof BROADCAST;

export interface ProviderState {
  key: VideoProviderKey;
  label: string;
  enabled: boolean;
  order: number;
  monthlyLimitMinutes: number | null;
  maxParticipants: number;
  maxConcurrentParticipants: number | null;
  /** Keys present in .env (for meet: decided per class). */
  configured: boolean;
  usedMinutes: number;
  reservedMinutes: number;
  activeParticipants: number;
  /** used + reserved as a share of the limit, 0–100; null without a limit. */
  percentUsed: number | null;
}

export type VideoJoin =
  | { provider: 'p2p' }
  | { provider: 'livekit_cloud' | 'livekit_self'; url: string; token: string }
  | {
      provider: 'stream';
      apiKey: string;
      token: string;
      callType: string;
      callId: string;
      user: { id: string; name: string };
    }
  | { provider: 'hms'; authToken: string }
  | { provider: 'agora'; appId: string; channel: string; uid: string; token: string }
  | { provider: 'daily'; url: string; token: string }
  | { provider: 'meet'; url: string }
  | { provider: typeof BROADCAST };

const idOf = (ref: any): string => ref?._id?.toString() ?? ref?.toString();

/**
 * Chooses the video service for each class room and keeps every service
 * inside its free monthly allowance.
 *
 * A class is assigned a service the first time anyone opens its room, and
 * keeps it. The pick reserves the class's estimated minutes (length × people)
 * against the service's allowance; the room's once-a-minute presence pings
 * count what was really used. A service is skipped when used + reserved +
 * this class would pass the safety share (80%) of its free limit, so the
 * next class moves on to the next service before anything is billed.
 */
@Injectable()
export class VideoService {
  private readonly logger = new Logger(VideoService.name);

  constructor(
    @InjectModel(ClassSession.name)
    private readonly classModel: Model<ClassSessionDocument>,
    @InjectModel(VideoProviderSetting.name)
    private readonly settingModel: Model<VideoProviderSettingDocument>,
    @InjectModel(VideoUsage.name)
    private readonly usageModel: Model<VideoUsageDocument>,
    private readonly config: ConfigService,
  ) {}

  get safetyPercent(): number {
    const raw = Number(this.config.get<string>('VIDEO_SAFETY_PERCENT'));
    return raw > 0 && raw <= 100 ? raw : DEFAULT_SAFETY_PERCENT;
  }

  // ─── Provider settings + usage ─────────────────────────────────────────────

  /** Every service with its settings, keys status and this month's usage, in pick order. */
  async providers(now = new Date()): Promise<ProviderState[]> {
    const month = monthKey(now);
    const [settings, usage, reserved] = await Promise.all([
      this.settingModel.find().lean().exec(),
      this.usageModel.find({ month }).lean().exec(),
      this.activeAssignments(now),
    ]);
    const settingOf = new Map(settings.map((s) => [s.key, s]));
    const usedOf = new Map(usage.map((u) => [u.provider, u.usedMinutes]));

    return VIDEO_PROVIDERS.map((key, index) => {
      const d = PROVIDER_DEFAULTS[key];
      const s = settingOf.get(key);
      const limit = pickNullable(s?.monthlyLimitMinutes, d.monthlyLimitMinutes);
      const concurrent = pickNullable(
        s?.maxConcurrentParticipants,
        d.maxConcurrentParticipants,
      );
      const usedMinutes = usedOf.get(key) ?? 0;
      const r = reserved.get(key) ?? { minutes: 0, activePeople: 0 };
      return {
        key,
        label: d.label,
        enabled: s?.enabled ?? true,
        order: s?.order ?? index + 1,
        monthlyLimitMinutes: limit,
        maxParticipants: s?.maxParticipants ?? d.maxParticipants,
        maxConcurrentParticipants: concurrent,
        configured: key === 'meet' || hasKeys(key, this.config),
        usedMinutes,
        reservedMinutes: r.minutes,
        activeParticipants: r.activePeople,
        percentUsed:
          limit === null || limit <= 0
            ? null
            : Math.min(100, Math.round(((usedMinutes + r.minutes) / limit) * 100)),
      };
    }).sort((a, b) => a.order - b.order);
  }

  /**
   * Minutes reserved by classes that hold a service and are not settled yet,
   * and how many people are in the ones whose room is open right now.
   */
  private async activeAssignments(now: Date) {
    const open = await this.classModel
      .find({ 'video.provider': { $ne: null }, 'video.settledAt': null })
      .select('video startTime endTime')
      .lean()
      .exec();
    const out = new Map<string, { minutes: number; activePeople: number }>();
    for (const c of open as any[]) {
      const key = c.video?.provider;
      if (!key) continue;
      const entry = out.get(key) ?? { minutes: 0, activePeople: 0 };
      entry.minutes += c.video.reservedMinutes ?? 0;
      const opens = new Date(c.startTime).getTime() - OPENS_BEFORE_MS;
      const closes = new Date(c.endTime).getTime() + CLOSES_AFTER_MS;
      if (now.getTime() >= opens && now.getTime() <= closes) {
        entry.activePeople += c.video.people ?? 0;
      }
      out.set(key, entry);
    }
    return out;
  }

  async updateSetting(
    key: string,
    patch: Partial<
      Pick<
        VideoProviderSetting,
        'enabled' | 'order' | 'monthlyLimitMinutes' | 'maxParticipants' | 'maxConcurrentParticipants'
      >
    >,
  ) {
    if (!(VIDEO_PROVIDERS as readonly string[]).includes(key)) {
      throw new NotFoundException('Unknown video service');
    }
    const $set: Record<string, unknown> = {};
    for (const field of [
      'enabled',
      'order',
      'monthlyLimitMinutes',
      'maxParticipants',
      'maxConcurrentParticipants',
    ] as const) {
      if (patch[field] !== undefined) $set[field] = patch[field];
    }
    await this.settingModel.updateOne({ key }, { $set }, { upsert: true });
    return (await this.providers()).find((p) => p.key === key);
  }

  /** Count minutes a service carried (presence pings). */
  async addMinutes(provider: string, minutes: number, now = new Date()) {
    if (!(VIDEO_PROVIDERS as readonly string[]).includes(provider) || minutes <= 0) {
      return;
    }
    await this.usageModel.updateOne(
      { provider, month: monthKey(now) },
      { $inc: { usedMinutes: minutes } },
      { upsert: true },
    );
  }

  // ─── Picking ──────────────────────────────────────────────────────────────

  static peopleIn(classSession: Pick<ClassSession, 'students'>): number {
    return Math.max(2, (classSession.students?.length ?? 0) + 1);
  }

  static estimateMinutes(
    classSession: Pick<ClassSession, 'startTime' | 'endTime' | 'students'>,
  ): number {
    const length = Math.max(
      15,
      Math.ceil(
        (new Date(classSession.endTime).getTime() -
          new Date(classSession.startTime).getTime()) /
          60000,
      ),
    );
    return (length + RESERVE_EXTRA_MINUTES) * VideoService.peopleIn(classSession);
  }

  /**
   * The first service, in order, that is on, has its keys, fits the class,
   * and stays under the safety share of its free allowance with this class
   * added. Pure over its inputs.
   */
  static choose(
    providers: ProviderState[],
    people: number,
    estimate: number,
    opts: { exclude?: string[]; hasMeetLink?: boolean; safetyPercent?: number } = {},
  ): PickResult {
    const safety = (opts.safetyPercent ?? DEFAULT_SAFETY_PERCENT) / 100;
    for (const p of providers) {
      if (!p.enabled || !p.configured) continue;
      if (opts.exclude?.includes(p.key)) continue;
      if (p.key === 'meet' && !opts.hasMeetLink) continue;
      if (people > p.maxParticipants) continue;
      if (
        p.monthlyLimitMinutes !== null &&
        p.monthlyLimitMinutes >= 0 &&
        p.usedMinutes + p.reservedMinutes + estimate > p.monthlyLimitMinutes * safety
      ) {
        continue;
      }
      if (
        p.maxConcurrentParticipants !== null &&
        p.maxConcurrentParticipants >= 0 &&
        p.activeParticipants + people > p.maxConcurrentParticipants
      ) {
        continue;
      }
      return p.key;
    }
    return BROADCAST;
  }

  /**
   * The class's service, picking one if it has none yet. Two people opening
   * the room at the same moment get the same answer: only the first write
   * of an empty assignment wins.
   */
  async assign(classSession: ClassSessionDocument, now = new Date()): Promise<PickResult> {
    const current = classSession.video?.provider;
    if (current) return current as PickResult;

    const people = VideoService.peopleIn(classSession);
    const estimate = VideoService.estimateMinutes(classSession);
    const choice = VideoService.choose(await this.providers(now), people, estimate, {
      exclude: classSession.video?.failed ?? [],
      hasMeetLink: !!classSession.meetingLink,
      safetyPercent: this.safetyPercent,
    });

    const res = await this.classModel.updateOne(
      { _id: classSession._id, 'video.provider': null },
      {
        $set: {
          'video.provider': choice,
          'video.assignedAt': now,
          'video.people': people,
          'video.reservedMinutes': choice === BROADCAST ? 0 : estimate,
          'video.roomRef': null,
          'video.settledAt': null,
        },
      },
    );
    if (res.modifiedCount === 0) {
      const fresh = await this.classModel.findById(classSession._id).select('video').lean();
      return ((fresh as any)?.video?.provider ?? choice) as PickResult;
    }
    this.logger.log(`Class ${idOf(classSession._id)} → ${choice} (${people} people, ${estimate} min reserved)`);
    return choice;
  }

  /**
   * Drop the class's service and pick the next one, e.g. when the tutor
   * reports the video is not working. The failed service is not tried again
   * for this class.
   */
  async moveToNext(classSession: ClassSessionDocument, now = new Date()): Promise<PickResult> {
    const failed = classSession.video?.provider;
    await this.classModel.updateOne(
      { _id: classSession._id },
      {
        $set: {
          'video.provider': null,
          'video.reservedMinutes': 0,
          'video.roomRef': null,
        },
        ...(failed && failed !== BROADCAST ? { $addToSet: { 'video.failed': failed } } : {}),
      },
    );
    const fresh = await this.classModel.findById(classSession._id).exec();
    if (!fresh) throw new NotFoundException('Class not found');
    return this.assign(fresh, now);
  }

  // ─── Joining ──────────────────────────────────────────────────────────────

  /**
   * What one person needs to join the class's video. A service whose API
   * refuses (bad keys, outage) is marked failed for this class and the next
   * one is picked, so a room always opens on something.
   */
  async joinInfo(classSession: ClassSessionDocument, user: RoomUser): Promise<VideoJoin> {
    let doc = classSession;
    for (let attempt = 0; attempt < MAX_PICK_ATTEMPTS; attempt++) {
      const provider = await this.assign(doc);
      try {
        return await this.joinFor(provider, doc, user);
      } catch (err) {
        this.logger.warn(
          `Video service ${provider} failed for class ${idOf(doc._id)}: ${(err as Error).message}`,
        );
        if (provider === BROADCAST || provider === 'p2p') throw err;
        // Reload first: `doc` predates the assignment, and moveToNext needs
        // the failed service on it to skip it.
        const assigned = await this.classModel.findById(doc._id).exec();
        if (!assigned) throw new NotFoundException('Class not found');
        await this.moveToNext(assigned);
        const fresh = await this.classModel.findById(doc._id).exec();
        if (!fresh) throw new NotFoundException('Class not found');
        doc = fresh;
      }
    }
    return { provider: BROADCAST };
  }

  /**
   * View-only join details for a paired TV, on the class's current service.
   * Unlike a person's join, a TV that cannot connect never moves the class.
   */
  async viewerJoinInfo(
    classSession: ClassSessionDocument,
    viewer: { id: string; name: string },
  ): Promise<VideoJoin> {
    const provider = await this.assign(classSession);
    return this.joinFor(provider, classSession, { ...viewer, isTutor: false, viewOnly: true });
  }

  /**
   * A paired TV is one more person on the class's service: it holds minutes
   * for the rest of the class, and counts toward how many people the
   * service carries at once. Its real minutes are counted by its pings.
   */
  async addViewer(classSession: ClassSessionDocument, now = new Date()) {
    const provider = classSession.video?.provider;
    if (!provider || provider === BROADCAST) return;
    const remaining =
      Math.max(0, Math.ceil((new Date(classSession.endTime).getTime() - now.getTime()) / 60000)) +
      RESERVE_EXTRA_MINUTES;
    await this.classModel.updateOne(
      { _id: classSession._id, 'video.settledAt': null },
      { $inc: { 'video.people': 1, 'video.reservedMinutes': remaining } },
    );
  }

  private env(name: string): string {
    const value = this.config.get<string>(name)?.trim();
    if (!value) throw new BadRequestException(`${name} is not set`);
    return value;
  }

  private async joinFor(
    provider: PickResult,
    doc: ClassSessionDocument,
    user: RoomUser,
  ): Promise<VideoJoin> {
    const classId = idOf(doc._id);
    const room = roomNameFor(classId);
    switch (provider) {
      case 'p2p':
        return { provider };
      case 'livekit_cloud':
      case 'livekit_self': {
        const prefix = provider === 'livekit_cloud' ? 'LIVEKIT_CLOUD' : 'LIVEKIT_SELF';
        return {
          provider,
          url: this.env(`${prefix}_URL`),
          token: livekitToken(
            this.env(`${prefix}_API_KEY`),
            this.env(`${prefix}_API_SECRET`),
            room,
            user,
          ),
        };
      }
      case 'stream':
        return {
          provider,
          apiKey: this.env('STREAM_API_KEY'),
          token: streamToken(this.env('STREAM_API_SECRET'), user),
          callType: 'default',
          callId: room,
          user: { id: user.id, name: user.name },
        };
      case 'hms': {
        const accessKey = this.env('HMS_ACCESS_KEY');
        const secret = this.env('HMS_APP_SECRET');
        let roomId = doc.video?.roomRef;
        if (!roomId) {
          roomId = await hmsRoomId(accessKey, secret, this.env('HMS_TEMPLATE_ID'), room);
          await this.classModel.updateOne({ _id: doc._id }, { $set: { 'video.roomRef': roomId } });
        }
        const role = user.viewOnly
          ? this.config.get<string>('HMS_ROLE_VIEWER') ||
            this.config.get<string>('HMS_ROLE_STUDENT') ||
            'guest'
          : user.isTutor
            ? this.config.get<string>('HMS_ROLE_TUTOR') || 'host'
            : this.config.get<string>('HMS_ROLE_STUDENT') || 'guest';
        return { provider, authToken: hmsAuthToken(accessKey, secret, roomId, role, user) };
      }
      case 'agora': {
        const appId = this.env('AGORA_APP_ID');
        return {
          provider,
          appId,
          channel: room,
          uid: user.id,
          token: agoraToken(appId, this.env('AGORA_APP_CERTIFICATE'), room, user),
        };
      }
      case 'daily': {
        const apiKey = this.env('DAILY_API_KEY');
        let url = doc.video?.roomRef;
        if (!url) {
          url = await dailyRoomUrl(
            apiKey,
            room,
            new Date(new Date(doc.endTime).getTime() + CLOSES_AFTER_MS),
            doc.video?.people || VideoService.peopleIn(doc),
          );
          await this.classModel.updateOne({ _id: doc._id }, { $set: { 'video.roomRef': url } });
        }
        return { provider, url, token: await dailyMeetingToken(apiKey, room, user) };
      }
      case 'meet':
        if (!doc.meetingLink) throw new BadRequestException('No meeting link');
        return { provider, url: doc.meetingLink };
      default:
        return { provider: BROADCAST };
    }
  }

  // ─── Presence + settling ─────────────────────────────────────────────────

  /**
   * One ping from someone in a hosted room (sent about once a minute).
   * Opens their visit on the first ping, and counts one participant-minute
   * against the class's service per ping. Returns whether this ping opened
   * a new visit, so the caller can run its join rules.
   */
  async ping(classSession: ClassSessionDocument, userId: string, role: 'tutor' | 'student', now = new Date()) {
    const _id = classSession._id;
    const user = new Types.ObjectId(userId);
    const provider = classSession.video?.provider;

    // An open visit that has not pinged in the last 50 s: move its clock on.
    const counted = await this.classModel.updateOne(
      {
        _id,
        roomAttendance: {
          $elemMatch: {
            user,
            leftAt: null,
            $or: [
              { lastSeenAt: null },
              { lastSeenAt: { $lte: new Date(now.getTime() - MIN_PING_GAP_MS) } },
            ],
          },
        },
      },
      { $set: { 'roomAttendance.$.lastSeenAt': now } },
    );
    if (counted.modifiedCount > 0) {
      if (provider) await this.addMinutes(provider, 1, now);
      return { opened: false };
    }

    const hasOpenVisit = await this.classModel.exists({
      _id,
      roomAttendance: { $elemMatch: { user, leftAt: null } },
    });
    if (hasOpenVisit) return { opened: false };

    await this.classModel.updateOne(
      { _id },
      {
        $push: {
          roomAttendance: { user, role, joinedAt: now, leftAt: null, lastSeenAt: now },
        },
      },
    );
    return { opened: true };
  }

  /** Close the user's open visit in a hosted room. */
  async leave(classId: string, userId: string, now = new Date()) {
    await this.classModel.updateOne(
      {
        _id: new Types.ObjectId(classId),
        roomAttendance: {
          $elemMatch: { user: new Types.ObjectId(userId), leftAt: null },
        },
      },
      { $set: { 'roomAttendance.$.leftAt': now } },
    );
  }

  /**
   * Every 5 minutes: close visits that stopped pinging, and settle classes
   * that are over, which releases their reserved minutes. What was used is
   * already counted, ping by ping.
   */
  @Interval(5 * 60 * 1000)
  async sweep(now = new Date()) {
    try {
      await this.closeStaleVisits(now);
      await this.settleFinished(now);
    } catch (err) {
      this.logger.error(`Video sweep failed: ${(err as Error).message}`);
    }
  }

  async closeStaleVisits(now = new Date()) {
    const cutoff = new Date(now.getTime() - PRESENCE_TIMEOUT_MS);
    const stale = await this.classModel
      .find({
        'video.provider': { $nin: [null, 'p2p', BROADCAST] },
        roomAttendance: { $elemMatch: { leftAt: null, lastSeenAt: { $lt: cutoff } } },
      })
      .select('roomAttendance')
      .exec();
    for (const c of stale) {
      for (const visit of c.roomAttendance) {
        if (!visit.leftAt && visit.lastSeenAt && visit.lastSeenAt < cutoff) {
          visit.leftAt = visit.lastSeenAt;
        }
      }
      c.markModified('roomAttendance');
      await c.save();
    }
  }

  async settleFinished(now = new Date()) {
    const res = await this.classModel.updateMany(
      {
        'video.provider': { $ne: null },
        'video.settledAt': null,
        $or: [
          {
            status: {
              $in: [ClassStatus.COMPLETED, ClassStatus.CANCELLED, ClassStatus.MISSED],
            },
          },
          { endTime: { $lt: new Date(now.getTime() - CLOSES_AFTER_MS) } },
        ],
      },
      { $set: { 'video.settledAt': now, 'video.reservedMinutes': 0 } },
    );
    return res.modifiedCount;
  }
}

/** A stored value wins over the default; -1 stored means "no limit". */
function pickNullable(stored: number | null | undefined, fallback: number | null) {
  if (stored === null || stored === undefined) return fallback;
  return stored < 0 ? null : stored;
}
