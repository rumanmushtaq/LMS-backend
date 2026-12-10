import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomInt } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ClassSessionDocument, LiveStatus } from '../schemas/class.schema';
import {
  ClassTvPairing,
  ClassTvPairingDocument,
} from '../schemas/class-tv-pairing.schema';
import { ROOM_STAYS_OPEN_AFTER_END_MS } from '../classes.constants';
import { ClassRoomService } from './class-room.service';
import { signTvToken, verifyTvToken } from '../tv-token';
import { VideoJoin, VideoService } from '../../video/video.service';
import { BROADCAST } from '../../video/video-providers';

/** A code works for this long after the phone shows it. */
export const TV_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * The TV follows its person: when they have been out of the class room this
 * long (closed the tab, lost the network for good), the TV stops too. Long
 * enough that a reconnect or a page reload does not cut the TV off.
 */
export const TV_OWNER_GRACE_MS = 90 * 1000;

/** Pings closer together than this count no extra minute. */
const MIN_COUNT_GAP_MS = 50 * 1000;

/** Services whose minutes are not counted: nothing is carried, or no limit. */
const UNCOUNTED = new Set(['p2p', 'meet', BROADCAST]);

const CODE_ATTEMPTS = 5;

export type TvEndReason =
  | 'disconnected' // the person pressed Disconnect TV, or paired another TV
  | 'owner-left' // the person left the class room
  | 'tv-left' // the TV was closed from the TV
  | 'class-ended'
  | 'not-allowed'; // the person is no longer in the class, or it closed

export interface TvEnded {
  pairingId: string;
  classId: string;
  reason: TvEndReason;
}

export type TvPresence =
  | { state: 'live'; provider: string | null }
  | { state: 'ended'; reason: TvEndReason };

const hashCode = (code: string) =>
  createHash('sha256').update(code).digest('hex');

const idOf = (ref: any): string | null =>
  ref?._id?.toString() ?? ref?.toString() ?? null;

const nameOf = (user: any): string =>
  [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();

/**
 * "Watch on TV": a person in a class shows it on a TV, like Meet's or
 * Zoom's companion mode. Their phone stays their camera and mic; the TV only
 * receives.
 *
 * 1. The phone asks for a 6-digit code (10 minutes, one use, tied to that
 *    person and that class).
 * 2. The TV, signed in to nothing, trades the code for a view-only token
 *    scoped to the class.
 * 3. The TV joins the class's video service as a receive-only viewer and
 *    pings every 30 s; on a hosted service each minute counts against the
 *    free allowance like anyone else's. It is never in the attendance.
 */
@Injectable()
export class ClassTvService {
  private readonly logger = new Logger(ClassTvService.name);
  private readonly endedListeners: ((ended: TvEnded) => void)[] = [];
  private readonly jwt = new JwtService({});

  constructor(
    @InjectModel(ClassTvPairing.name)
    private readonly pairingModel: Model<ClassTvPairingDocument>,
    private readonly rooms: ClassRoomService,
    private readonly config: ConfigService,
    @Optional() private readonly video?: VideoService,
  ) {
    rooms.onRoomEvents({
      left: (classId, userId, now) =>
        this.disconnect(classId, userId, 'owner-left', now),
      ended: (classId, now) => this.endForClass(classId, now),
    });
  }

  private get secret(): string {
    const secret = this.config.get<string>('jwt.accessSecret');
    if (!secret) throw new Error('jwt.accessSecret is not set');
    return secret;
  }

  /** The class room gateway listens, to send a TV out the moment it ends. */
  onEnded(listener: (ended: TvEnded) => void) {
    this.endedListeners.push(listener);
  }

  // ─── The person's phone ───────────────────────────────────────────────────

  /**
   * A new code for `userId` to show this class on a TV. Only someone who may
   * enter the class room right now gets one. A code they asked for before
   * and did not use stops working.
   */
  async issueCode(classId: string, userId: string, now = new Date()) {
    const classSession = await this.rooms.load(classId);
    const role = ClassRoomService.roleFor(classSession, userId, now);

    await this.pairingModel.updateMany(
      {
        classId: classSession._id,
        userId: new Types.ObjectId(userId),
        pairedAt: null,
        endedAt: null,
      },
      { $set: { endedAt: now, endReason: 'disconnected' } },
    );

    const codeExpiresAt = new Date(now.getTime() + TV_CODE_TTL_MS);
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const codeHash = hashCode(code);
      // Two live codes must never be the same, or one TV could land in
      // another person's class.
      const clash = await this.pairingModel.exists({
        codeHash,
        pairedAt: null,
        endedAt: null,
        codeExpiresAt: { $gt: now },
      });
      if (clash) continue;
      await this.pairingModel.create({
        classId: classSession._id,
        userId: new Types.ObjectId(userId),
        role,
        codeHash,
        codeExpiresAt,
        purgeAt: new Date(
          this.closesAt(classSession).getTime() + 24 * 60 * 60 * 1000,
        ),
      });
      return { code, expiresAt: codeExpiresAt };
    }
    throw new BadRequestException('Could not make a code. Please try again.');
  }

  /** Is a TV showing this class for `userId`? The phone polls this. */
  async status(classId: string, userId: string) {
    if (!Types.ObjectId.isValid(classId))
      throw new NotFoundException('Class not found');
    const paired = await this.pairingModel
      .findOne({
        classId: new Types.ObjectId(classId),
        userId: new Types.ObjectId(userId),
        pairedAt: { $ne: null },
        endedAt: null,
      })
      .sort({ pairedAt: -1 })
      .lean()
      .exec();
    return { connected: !!paired, since: paired?.pairedAt ?? null };
  }

  /** Disconnect TV: every TV and unused code of this person in this class. */
  async disconnect(
    classId: string,
    userId: string,
    reason: TvEndReason = 'disconnected',
    now = new Date(),
  ) {
    if (!Types.ObjectId.isValid(classId))
      throw new NotFoundException('Class not found');
    await this.endWhere(
      {
        classId: new Types.ObjectId(classId),
        userId: new Types.ObjectId(userId),
      },
      reason,
      now,
    );
  }

  /** The class ended: every TV showing it stops. */
  async endForClass(classId: string, now = new Date()) {
    if (!Types.ObjectId.isValid(classId)) return;
    await this.endWhere(
      { classId: new Types.ObjectId(classId) },
      'class-ended',
      now,
    );
  }

  // ─── The TV ──────────────────────────────────────────────────────────────

  /**
   * The TV typed a code. A right, unused, unexpired code gives a view-only
   * token for its class until the class room closes. Anything else gets
   * the same answer, so a guess learns nothing.
   */
  async pair(code: string, now = new Date()) {
    const wrong = new BadRequestException(
      'That code is wrong or has expired. Get a new code on your phone.',
    );
    const clean = String(code ?? '').replace(/\D/g, '');
    if (clean.length !== 6) throw wrong;

    const pairing = await this.pairingModel
      .findOneAndUpdate(
        {
          codeHash: hashCode(clean),
          pairedAt: null,
          endedAt: null,
          codeExpiresAt: { $gt: now },
        },
        { $set: { pairedAt: now, lastSeenAt: now } },
        { new: true },
      )
      .exec();
    if (!pairing) throw wrong;

    const classSession = await this.rooms.load(pairing.classId.toString());
    try {
      ClassRoomService.roleFor(classSession, pairing.userId.toString(), now);
    } catch (e) {
      await this.end(pairing, 'not-allowed', now);
      throw e;
    }

    // One TV per person: a second TV takes over from the first.
    await this.endWhere(
      {
        classId: pairing.classId,
        userId: pairing.userId,
        _id: { $ne: pairing._id },
        pairedAt: { $ne: null },
      },
      'disconnected',
      now,
    );
    await this.video?.addViewer(classSession, now);

    const expiresAt = this.closesAt(classSession);
    const token = signTvToken(
      { pid: pairing._id.toString(), cid: pairing.classId.toString() },
      this.secret,
      (expiresAt.getTime() - now.getTime()) / 1000,
    );
    return { token, classId: pairing.classId.toString(), expiresAt };
  }

  /** The pairing behind a TV token, or 401. */
  verify(token: string) {
    const claims = verifyTvToken(token, this.secret);
    if (!claims)
      throw new UnauthorizedException(
        'This TV is not connected. Enter a new code.',
      );
    return claims;
  }

  /**
   * Whether the TV may keep showing the class: paired, not ended, its person
   * still in the class (and in the room, give or take a reload), and the
   * class still open. A TV that may not is ended here, with the reason.
   */
  async check(pairingId: string, now = new Date()) {
    const pairing = Types.ObjectId.isValid(pairingId)
      ? await this.pairingModel.findById(pairingId).exec()
      : null;
    if (!pairing?.pairedAt)
      throw new UnauthorizedException(
        'This TV is not connected. Enter a new code.',
      );
    if (pairing.endedAt) {
      return {
        ok: false as const,
        reason: (pairing.endReason ?? 'disconnected') as TvEndReason,
        pairing,
      };
    }

    const classSession = await this.rooms.load(pairing.classId.toString());
    let reason: TvEndReason | null = null;
    try {
      ClassRoomService.roleFor(classSession, pairing.userId.toString(), now);
      if (!this.ownerAround(classSession, pairing, now)) reason = 'owner-left';
    } catch (e) {
      reason = /ended/i.test((e as Error)?.message ?? '')
        ? 'class-ended'
        : 'not-allowed';
    }
    if (reason) {
      await this.end(pairing, reason, now);
      return { ok: false as const, reason, pairing };
    }
    return { ok: true as const, pairing, classSession };
  }

  /** What the TV page needs to show the class, view-only. */
  async room(token: string, now = new Date()) {
    const { pid } = this.verify(token);
    const checked = await this.check(pid, now);
    if (!checked.ok)
      throw new UnauthorizedException(this.endedMessage(checked.reason));
    const { pairing, classSession } = checked;

    const ownerName = this.ownerName(classSession, pairing);
    const viewer = { id: `tv-${pid}`, name: `${ownerName} (TV)` };

    return {
      classId: idOf(classSession._id),
      title: classSession.title,
      startTime: classSession.startTime,
      endTime: classSession.endTime,
      closesAt: this.closesAt(classSession),
      tutor: {
        id: idOf(classSession.tutorId),
        name: nameOf(classSession.tutorId) || 'Tutor',
      },
      ownerName,
      iceServers: this.rooms.iceServers(viewer.id, now),
      video: await this.viewerVideo(classSession, pairing, viewer),
    };
  }

  /**
   * The TV's ping, every 30 s. It keeps the TV alive and, on a hosted
   * service, counts one minute per minute against the free allowance.
   */
  async presence(token: string, now = new Date()): Promise<TvPresence> {
    const { pid } = this.verify(token);
    const checked = await this.check(pid, now);
    if (!checked.ok) return { state: 'ended', reason: checked.reason };

    const { pairing, classSession } = checked;
    await this.pairingModel.updateOne(
      { _id: pairing._id },
      { $set: { lastSeenAt: now } },
    );

    const provider = classSession.video?.provider ?? null;
    if (provider && !UNCOUNTED.has(provider) && this.video) {
      // Conditional, so two pings at once count one minute.
      const counted = await this.pairingModel.updateOne(
        {
          _id: pairing._id,
          $or: [
            { lastCountedAt: null },
            {
              lastCountedAt: {
                $lte: new Date(now.getTime() - MIN_COUNT_GAP_MS),
              },
            },
          ],
        },
        { $set: { lastCountedAt: now } },
      );
      if (counted.modifiedCount > 0)
        await this.video.addMinutes(provider, 1, now);
    }
    return { state: 'live', provider };
  }

  /** The TV was closed from the TV. */
  async leave(token: string, now = new Date()) {
    const { pid } = this.verify(token);
    const pairing = await this.pairingModel.findById(pid).exec();
    if (pairing && !pairing.endedAt) await this.end(pairing, 'tv-left', now);
  }

  /** The name of the person who paired the TV. */
  ownerName(
    classSession: ClassSessionDocument,
    pairing: ClassTvPairingDocument,
  ): string {
    const owner =
      pairing.role === 'tutor'
        ? classSession.tutorId
        : (classSession.students ?? []).find(
            (s: any) => idOf(s) === pairing.userId.toString(),
          );
    return nameOf(owner) || (pairing.role === 'tutor' ? 'Tutor' : 'Student');
  }

  endedMessage(reason: TvEndReason): string {
    switch (reason) {
      case 'class-ended':
        return 'The class has ended.';
      case 'owner-left':
        return 'The phone that connected this TV left the class.';
      case 'tv-left':
        return 'This TV left the class.';
      case 'not-allowed':
        return 'This class is not open right now.';
      default:
        return 'The TV was disconnected from the phone.';
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private closesAt(classSession: Pick<ClassSessionDocument, 'endTime'>) {
    return new Date(
      new Date(classSession.endTime).getTime() + ROOM_STAYS_OPEN_AFTER_END_MS,
    );
  }

  /**
   * Is the TV's person in the class room, or was in the last 90 s? Their
   * visits are the room's attendance record (both browser-to-browser and
   * hosted rooms keep it). A broadcast keeps no visits: the TV runs until
   * the class ends or the person disconnects it.
   */
  private ownerAround(
    classSession: ClassSessionDocument,
    pairing: ClassTvPairingDocument,
    now: Date,
  ): boolean {
    if (classSession.video?.provider === BROADCAST) return true;
    const since = now.getTime() - TV_OWNER_GRACE_MS;
    if (pairing.pairedAt && pairing.pairedAt.getTime() >= since) return true;
    const owner = pairing.userId.toString();
    return (classSession.roomAttendance ?? []).some(
      (v: any) =>
        idOf(v.user) === owner &&
        (!v.leftAt || new Date(v.leftAt).getTime() >= since),
    );
  }

  private async viewerVideo(
    classSession: ClassSessionDocument,
    pairing: ClassTvPairingDocument,
    viewer: { id: string; name: string },
  ): Promise<TvVideo> {
    const join: VideoJoin = this.video
      ? await this.video.viewerJoinInfo(classSession, viewer)
      : { provider: 'p2p' };
    // A Meet link cannot take a viewer that signs in as nobody: the TV says
    // so and suggests screen mirroring.
    if (join.provider === 'meet') return { provider: 'meet' };
    if (join.provider !== BROADCAST) return join;

    const live: any = classSession.liveSession;
    const classId = idOf(classSession._id)!;
    const isSelf = live?.provider === 'self';
    return {
      provider: BROADCAST,
      live: {
        status: live?.status ?? LiveStatus.IDLE,
        provider: isSelf
          ? 'self'
          : live?.provider === 'youtube' || live?.youtubeBroadcastId
            ? 'youtube'
            : 'vimeo',
        embedUrl: isSelf ? null : (live?.embedUrl ?? null),
      },
      // Same claims as LiveHlsService.mintPlaybackToken, for the person who
      // paired the TV: the playback route re-checks they are still in the class.
      hlsToken: isSelf
        ? await this.jwt.signAsync(
            {
              purpose: 'hls',
              classId,
              sub: pairing.userId.toString(),
              role: pairing.role,
            },
            { secret: this.secret, expiresIn: '6h' },
          )
        : null,
    };
  }

  private async end(
    pairing: ClassTvPairingDocument,
    reason: TvEndReason,
    now: Date,
  ) {
    await this.endWhere({ _id: pairing._id }, reason, now);
  }

  /** End every live pairing matching `filter`, and tell the listeners. */
  private async endWhere(
    filter: Record<string, unknown>,
    reason: TvEndReason,
    now: Date,
  ) {
    const live = await this.pairingModel
      .find({ ...filter, endedAt: null })
      .select('_id classId pairedAt')
      .lean()
      .exec();
    if (live.length === 0) return;
    await this.pairingModel.updateMany(
      { _id: { $in: live.map((p) => p._id) }, endedAt: null },
      { $set: { endedAt: now, endReason: reason } },
    );
    for (const p of live) {
      if (!p.pairedAt) continue;
      const ended = {
        pairingId: p._id.toString(),
        classId: p.classId.toString(),
        reason,
      };
      for (const listener of this.endedListeners) {
        try {
          listener(ended);
        } catch (e) {
          this.logger.warn(`TV end listener failed: ${(e as Error).message}`);
        }
      }
    }
  }
}

/** How the TV shows the class: a view-only join, or what it does instead. */
export type TvVideo =
  | Exclude<VideoJoin, { provider: 'meet' } | { provider: typeof BROADCAST }>
  | { provider: 'meet' }
  | TvBroadcast;

/** A class on the one-way broadcast: the TV plays the stream. */
export interface TvBroadcast {
  provider: typeof BROADCAST;
  live: {
    status: string;
    provider: 'self' | 'youtube' | 'vimeo';
    embedUrl: string | null;
  };
  /** For the self-hosted stream: live-hls/:classId/:token/index.m3u8. */
  hlsToken: string | null;
}
