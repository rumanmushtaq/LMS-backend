import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHmac } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  ClassSession,
  ClassSessionDocument,
  ClassStatus,
} from '../schemas/class.schema';
import {
  ROOM_MAX_PARTICIPANTS,
  ROOM_OPENS_BEFORE_START_MS,
  ROOM_STAYS_OPEN_AFTER_END_MS,
} from '../classes.constants';
import { VideoJoin, VideoService } from '../../video/video.service';

export type RoomRole = 'tutor' | 'student';

/** A relay password lasts the longest class with its grace periods. */
const TURN_DEFAULT_TTL_SECONDS = 6 * 60 * 60;

/** Public STUN server: tells each browser its public address. Free. */
const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

const idOf = (ref: any): string | null =>
  ref?._id?.toString() ?? ref?.toString() ?? null;

const nameOf = (user: any): string =>
  [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
  'Participant';

/**
 * The two-way class room: tutor and students see and hear each other.
 *
 * Video travels browser to browser (WebRTC), so this service never touches a
 * media stream. It decides who may enter and when, hands browsers the
 * STUN/TURN servers they connect through, and keeps the attendance record.
 */
/** Told when someone leaves a room on purpose, and when a class ends. */
export interface RoomListener {
  left?: (classId: string, userId: string, now: Date) => Promise<void>;
  ended?: (classId: string, now: Date) => Promise<void>;
}

@Injectable()
export class ClassRoomService {
  private readonly listeners: RoomListener[] = [];

  /** Watch on TV follows the room: a TV stops when its person leaves. */
  onRoomEvents(listener: RoomListener) {
    this.listeners.push(listener);
  }

  constructor(
    @InjectModel(ClassSession.name)
    private readonly classSessionModel: Model<ClassSessionDocument>,
    private readonly config: ConfigService,
    // Optional so the room still works browser-to-browser without it.
    @Optional() private readonly video?: VideoService,
  ) {}

  /**
   * Who `userId` is in this class, or why they cannot come in right now.
   * Pure, so the rules are testable without a database.
   */
  static roleFor(
    classSession: Pick<
      ClassSession,
      'tutorId' | 'students' | 'status' | 'startTime' | 'endTime'
    >,
    userId: string,
    now: Date = new Date(),
  ): RoomRole {
    const isTutor = idOf(classSession.tutorId) === userId;
    const isStudent = (classSession.students ?? []).some(
      (s: any) => idOf(s) === userId,
    );
    if (!isTutor && !isStudent) {
      throw new ForbiddenException('You are not part of this class');
    }

    if (classSession.status === ClassStatus.COMPLETED) {
      throw new BadRequestException('This class has ended');
    }
    if (
      classSession.status !== ClassStatus.SCHEDULED &&
      classSession.status !== ClassStatus.ONGOING
    ) {
      throw new BadRequestException('This class is not scheduled');
    }

    const opensAt =
      new Date(classSession.startTime).getTime() - ROOM_OPENS_BEFORE_START_MS;
    const closesAt =
      new Date(classSession.endTime).getTime() + ROOM_STAYS_OPEN_AFTER_END_MS;
    if (now.getTime() < opensAt) {
      throw new BadRequestException(
        'The class room opens 15 minutes before the class starts',
      );
    }
    if (now.getTime() > closesAt) {
      throw new BadRequestException('This class has ended');
    }

    return isTutor ? 'tutor' : 'student';
  }

  /** Load a class for the room, or throw 404 for a bad or unknown id. */
  async load(classId: string): Promise<ClassSessionDocument> {
    if (!Types.ObjectId.isValid(classId)) {
      throw new NotFoundException('Class not found');
    }
    const classSession = await this.classSessionModel
      .findById(classId)
      .populate('tutorId', 'firstName lastName')
      // `model` is named because the schema declares `students` with the
      // BSON ObjectId class, which Mongoose stores as an untyped array that
      // has lost its ref — a plain populate('students') silently does nothing.
      .populate({ path: 'students', model: 'User', select: 'firstName lastName' })
      .exec();
    if (!classSession) {
      throw new NotFoundException('Class not found');
    }
    return classSession;
  }

  /** Everything the room page needs before it connects. */
  async getRoomInfo(classId: string, userId: string, now = new Date()) {
    const classSession = await this.load(classId);
    const role = ClassRoomService.roleFor(classSession, userId, now);

    return {
      classId: (classSession._id as Types.ObjectId).toString(),
      title: classSession.title,
      status: classSession.status,
      startTime: classSession.startTime,
      endTime: classSession.endTime,
      closesAt: new Date(
        new Date(classSession.endTime).getTime() + ROOM_STAYS_OPEN_AFTER_END_MS,
      ),
      role,
      tutor: {
        id: idOf(classSession.tutorId),
        name: nameOf(classSession.tutorId),
      },
      students: (classSession.students ?? []).map((s: any) => ({
        id: idOf(s),
        name: nameOf(s),
      })),
      maxParticipants: ROOM_MAX_PARTICIPANTS,
      iceServers: this.iceServers(userId, now),
      video: await this.videoFor(classSession, userId, role),
    };
  }

  /**
   * Which video service this class runs on and how to join it. Without the
   * video module (tests), every room is browser to browser.
   */
  private async videoFor(
    classSession: ClassSessionDocument,
    userId: string,
    role: RoomRole,
  ): Promise<VideoJoin> {
    if (!this.video) return { provider: 'p2p' };
    const me =
      role === 'tutor'
        ? classSession.tutorId
        : (classSession.students ?? []).find((s: any) => idOf(s) === userId);
    return this.video.joinInfo(classSession, {
      id: userId,
      name: nameOf(me),
      isTutor: role === 'tutor',
    });
  }

  /**
   * A once-a-minute ping from a room on a hosted video service. It keeps the
   * attendance record (the tutor's first ping starts the class, as a join
   * does in the browser-to-browser room) and counts the minutes against the
   * service's free allowance. Returns the class's current service, so a
   * room that was moved to another service reloads.
   */
  async presence(classId: string, userId: string, now = new Date()) {
    const classSession = await this.load(classId);
    const role = ClassRoomService.roleFor(classSession, userId, now);
    if (this.video) {
      const { opened } = await this.video.ping(classSession, userId, role, now);
      if (opened && role === 'tutor') {
        await this.classSessionModel.updateOne(
          { _id: classSession._id, status: ClassStatus.SCHEDULED },
          { $set: { status: ClassStatus.ONGOING, roomStartedAt: now } },
        );
      }
    }
    return { provider: classSession.video?.provider ?? null };
  }

  /** Leaving a room on a hosted video service. */
  async leaveHosted(classId: string, userId: string, now = new Date()) {
    if (!Types.ObjectId.isValid(classId)) throw new NotFoundException('Class not found');
    await this.video?.leave(classId, userId, now);
    for (const l of this.listeners) await l.left?.(classId, userId, now);
  }

  /**
   * Tutor-only: the video is not working, move the class to the next
   * service. Everyone's room picks the change up on its next ping.
   */
  async switchVideo(classId: string, userId: string, now = new Date()) {
    const classSession = await this.load(classId);
    const role = ClassRoomService.roleFor(classSession, userId, now);
    if (role !== 'tutor') {
      throw new ForbiddenException('Only the tutor can switch the video service');
    }
    if (!this.video) throw new BadRequestException('Only one video service is available');
    const provider = await this.video.moveToNext(classSession, now);
    return { provider };
  }

  /**
   * STUN always; TURN when configured. TURN relays the video when two
   * browsers cannot reach each other directly — common on mobile data and
   * office networks — so without it one or both sides see no video.
   *
   * With TURN_SECRET (coturn's `use-auth-secret`), each person gets a
   * password that expires after TURN_TTL_SECONDS: nothing long-lived ever
   * reaches a browser. TURN_USERNAME/TURN_CREDENTIAL is the static fallback.
   */
  iceServers(userId = 'guest', now = new Date()): IceServer[] {
    const servers: IceServer[] = [{ urls: DEFAULT_STUN_URLS }];
    const turnUrls = (this.config.get<string>('TURN_URLS') ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    if (turnUrls.length === 0) return servers;

    const secret = this.config.get<string>('TURN_SECRET')?.trim();
    if (secret) {
      const ttl = Number(this.config.get<string>('TURN_TTL_SECONDS')) || TURN_DEFAULT_TTL_SECONDS;
      const username = `${Math.floor(now.getTime() / 1000) + ttl}:${userId}`;
      const credential = createHmac('sha1', secret).update(username).digest('base64');
      servers.push({ urls: turnUrls, username, credential });
    } else {
      servers.push({
        urls: turnUrls,
        username: this.config.get<string>('TURN_USERNAME') ?? undefined,
        credential: this.config.get<string>('TURN_CREDENTIAL') ?? undefined,
      });
    }
    return servers;
  }

  /**
   * Record that someone entered the room. The tutor's first entry is what
   * starts the class: SCHEDULED becomes ONGOING, which is also what keeps the
   * missed-class sweep from counting a taught class as a no-show.
   */
  async recordJoin(
    classId: string,
    userId: string,
    role: RoomRole,
    now = new Date(),
  ): Promise<void> {
    const _id = new Types.ObjectId(classId);
    await this.classSessionModel.updateOne(
      { _id },
      {
        $push: {
          roomAttendance: {
            user: new Types.ObjectId(userId),
            role,
            joinedAt: now,
            leftAt: null,
          },
        },
      },
    );

    if (role === 'tutor') {
      // Conditional on SCHEDULED, so a second tab or a reconnect is a no-op.
      await this.classSessionModel.updateOne(
        { _id, status: ClassStatus.SCHEDULED },
        { $set: { status: ClassStatus.ONGOING, roomStartedAt: now } },
      );
    }
  }

  /** Close the user's open visit, if any. */
  async recordLeave(
    classId: string,
    userId: string,
    now = new Date(),
  ): Promise<void> {
    await this.classSessionModel.updateOne(
      {
        _id: new Types.ObjectId(classId),
        roomAttendance: {
          $elemMatch: { user: new Types.ObjectId(userId), leftAt: null },
        },
      },
      { $set: { 'roomAttendance.$.leftAt': now } },
    );
  }

  /** Tutor-only: finish the class for everyone in the room. */
  async endClass(classId: string, userId: string, now = new Date()) {
    const classSession = await this.load(classId);
    const role = ClassRoomService.roleFor(classSession, userId, now);
    if (role !== 'tutor') {
      throw new ForbiddenException('Only the tutor can end the class');
    }

    await this.classSessionModel.updateOne(
      {
        _id: classSession._id,
        status: { $in: [ClassStatus.SCHEDULED, ClassStatus.ONGOING] },
      },
      { $set: { status: ClassStatus.COMPLETED, roomEndedAt: now } },
    );
    // Everyone still inside is leaving now.
    await this.classSessionModel.updateOne(
      { _id: classSession._id },
      { $set: { 'roomAttendance.$[open].leftAt': now } },
      { arrayFilters: [{ 'open.leftAt': null }] },
    );
    for (const l of this.listeners) await l.ended?.(classId, now);
  }
}
