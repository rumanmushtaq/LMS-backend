import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, HydratedDocument, Types } from 'mongoose';
import { ApiProperty } from '@nestjs/swagger';

export enum ClassStatus {
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  SCHEDULED = 'SCHEDULED',
  ONGOING = 'ONGOING',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
  // A scheduled class whose end time passed without the tutor ever starting
  // it — a no-show. Set by the missed-class sweep, never by a user action.
  MISSED = 'MISSED',
}

/** State of the Vimeo live broadcast attached to a class session. */
export enum LiveStatus {
  IDLE = 'idle', // Vimeo event created but not broadcasting yet
  LIVE = 'live', // tutor is currently broadcasting
  ENDED = 'ended', // broadcast finished
}

/**
 * Vimeo Live broadcast metadata for a class session.
 * `rtmpUrl` and `streamKey` are broadcaster secrets — they are stripped from
 * every serialized response (see toJSON below) and only handed to the tutor
 * through the dedicated `/live/broadcast` endpoint.
 */
@Schema({ _id: false })
export class LiveSession {
  // Which provider this session was provisioned on. Legacy documents
  // predate the field and are all Vimeo.
  @Prop({ type: String, enum: ['vimeo', 'youtube', 'self'], default: 'vimeo' })
  provider: string;

  @Prop({ type: String, default: null })
  vimeoEventId: string | null;

  @Prop({ type: String, default: null })
  youtubeBroadcastId: string | null;

  @Prop({ type: String, default: null })
  youtubeStreamId: string | null;

  @Prop({ type: String, default: null })
  rtmpUrl: string | null; // SECRET — tutor only

  @Prop({ type: String, default: null })
  streamKey: string | null; // SECRET — tutor only

  @Prop({ type: String, default: null })
  embedUrl: string | null; // safe to expose to enrolled students

  @Prop({ type: String, enum: LiveStatus, default: LiveStatus.IDLE })
  status: LiveStatus;

  @Prop({ type: Types.ObjectId, ref: 'Conversation', default: null })
  conversationId: Types.ObjectId | null; // shared Q&A chat room

  @Prop({ type: String, default: null })
  recordingUrl: string | null;

  @Prop({ type: Date, default: null })
  startedAt: Date | null;

  @Prop({ type: Date, default: null })
  endedAt: Date | null;
}

export const LiveSessionSchema = SchemaFactory.createForClass(LiveSession);

/** One visit to the two-way class room: a join, and the leave that closed it. */
@Schema({ _id: false })
export class RoomAttendance {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  @Prop({ type: String, enum: ['tutor', 'student'], required: true })
  role: 'tutor' | 'student';

  @Prop({ type: Date, required: true })
  joinedAt: Date;

  @Prop({ type: Date, default: null })
  leftAt: Date | null;

  /** Last presence ping from a hosted-video room (counts its minutes). */
  @Prop({ type: Date, default: null })
  lastSeenAt: Date | null;
}

export const RoomAttendanceSchema = SchemaFactory.createForClass(RoomAttendance);

/**
 * Which video service this class runs on. Picked when the room first opens
 * and kept for the whole class; `reservedMinutes` holds that much of the
 * service's free allowance until the class is settled.
 */
@Schema({ _id: false })
export class ClassVideo {
  @Prop({ type: String, default: null })
  provider: string | null;

  @Prop({ type: Date, default: null })
  assignedAt: Date | null;

  @Prop({ type: Number, default: 0 })
  reservedMinutes: number;

  /** Tutor + enrolled students when picked; counts toward at-once caps. */
  @Prop({ type: Number, default: 0 })
  people: number;

  /** The service's own room id, where it needs one created (Daily, 100ms). */
  @Prop({ type: String, default: null })
  roomRef: string | null;

  /** Services that failed for this class; the picker skips them. */
  @Prop({ type: [String], default: [] })
  failed: string[];

  @Prop({ type: Date, default: null })
  settledAt: Date | null;
}

export const ClassVideoSchema = SchemaFactory.createForClass(ClassVideo);

/**
 * The class whiteboard: the latest drawing (Excalidraw elements) and whether
 * students may draw on it. Saved while the class runs, so a rejoin picks it
 * up and students can look at it again after the class.
 */
@Schema({ _id: false })
export class ClassBoard {
  /**
   * The drawing as a JSON array of Excalidraw elements. Stored as text:
   * element objects come from the browser and are never queried, and text
   * cannot trip over field names MongoDB reserves.
   */
  @Prop({ type: String, default: '[]' })
  elements: string;

  @Prop({ type: Boolean, default: false })
  studentsCanDraw: boolean;

  @Prop({ type: Date, default: null })
  updatedAt: Date | null;
}

export const ClassBoardSchema = SchemaFactory.createForClass(ClassBoard);

export type ClassSessionDocument = HydratedDocument<ClassSession>;

@Schema({ timestamps: true })
export class ClassSession extends Document {
  @ApiProperty({
    description: 'The instructor/tutor user who teaches this class',
  })
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  tutorId: Types.ObjectId;

  @ApiProperty({ description: 'The student who requested this class session' })
  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  requestedBy: Types.ObjectId | null;

  @ApiProperty({ description: 'Title of the class session' })
  @Prop({ required: true })
  title: string;

  @ApiProperty({ description: 'Detailed description of the class session' })
  @Prop({ required: true })
  description: string;

  @ApiProperty({ description: 'Students enrolled in the class' })
  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  students: Types.ObjectId[];

  // ── Group classes ───────────────────────────────────────────────────────
  // A 'private' class is the original one-to-one product: one student, born
  // from a request. 'group' classes are created by the tutor first and filled
  // by paying students from an invite link. The default keeps every existing
  // document behaving exactly as it did before group classes existed.
  @ApiProperty({ description: "'private' (1-to-1) or 'group' (many students)" })
  @Prop({ type: String, enum: ['private', 'group'], default: 'private' })
  visibility: 'private' | 'group';

  @ApiProperty({ description: 'Seat limit — only meaningful for group classes' })
  @Prop({ type: Number, default: 1, min: 0 })
  maxStudents: number;

  @ApiProperty({ description: 'Price of one seat' })
  @Prop({ type: Number, default: 0, min: 0 })
  price: number;

  // No default: the unique index below is sparse, which skips a missing
  // field but not a null one, so a stored null made every private class
  // after the first fail to save with a duplicate-key error.
  @ApiProperty({ description: 'Random token in the shareable invite link' })
  @Prop({ type: String })
  inviteToken?: string | null;

  /**
   * Students who left (or were removed). Leaving frees the seat for someone
   * else but is permanent for the leaver: this list is what blocks a rejoin,
   * so it must never be pruned.
   */
  @ApiProperty({ description: 'Students who left — permanently barred' })
  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], default: [] })
  leftStudents: Types.ObjectId[];

  @ApiProperty({ description: 'Optional reference to a parent Course' })
  @Prop({ type: Types.ObjectId, ref: 'Course', default: null })
  courseId: Types.ObjectId | null;

  @ApiProperty({ description: 'Meeting link (e.g. Zoom, Google Meet)' })
  @Prop({ required: false, default: null })
  meetingLink: string;

  @ApiProperty({ description: 'Start time of the class' })
  @Prop({ type: Date, required: true })
  startTime: Date;

  @ApiProperty({ description: 'End time of the class' })
  @Prop({ type: Date, required: true })
  endTime: Date;

  @ApiProperty({ description: 'Status of the class', enum: ClassStatus })
  @Prop({
    type: String,
    enum: ClassStatus,
    default: ClassStatus.PENDING_APPROVAL,
  })
  status: ClassStatus;

  @ApiProperty({
    description: 'Reason provided when a tutor declines a class request',
  })
  @Prop({ type: String, default: null })
  declineReason: string | null;

  // ── Cancellation audit ─────────────────────────────────────────────────
  // Cancelled classes are KEPT, not deleted: the record is what lets the
  // platform count repeat tutor cancellations per student (3-strike rule)
  // and lets admins see who cancelled what and why.
  @ApiProperty({ description: 'Reason the class was cancelled' })
  @Prop({ type: String, default: null })
  cancelReason: string | null;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  cancelledBy: Types.ObjectId | null;

  @ApiProperty({ description: "Role of whoever cancelled: 'tutor' or 'admin'" })
  @Prop({ type: String, enum: ['tutor', 'admin', null], default: null })
  cancelledByRole: 'tutor' | 'admin' | null;

  @Prop({ type: Date, default: null })
  cancelledAt: Date | null;

  // ── Missed (no-show) audit ──────────────────────────────────────────────
  // When the sweep marks a class MISSED it stamps this. A tutor's MISSED
  // count drives the 3-strike auto-block, so the record is kept, not deleted.
  @Prop({ type: Date, default: null })
  missedAt: Date | null;

  // ── Start-reminder bookkeeping ──────────────────────────────────────────
  // Stamped the first time the class-start sweep alerts enrolled students.
  // The sweep runs every minute for the whole life of the class, so without
  // this marker every student would be re-notified once a minute until the
  // class ended. It is also the field the sweep claims atomically, which is
  // what stops two API instances from double-notifying.
  @ApiProperty({
    description: 'When enrolled students were alerted that the class started',
  })
  @Prop({ type: Date, default: null })
  startNotifiedAt: Date | null;

  @ApiProperty({ description: 'Vimeo live-broadcast metadata for this class' })
  @Prop({ type: LiveSessionSchema, default: () => ({}) })
  liveSession: LiveSession;

  // ── Two-way class room ──────────────────────────────────────────────────
  // Video in the room goes browser to browser; the server only relays the
  // connection messages. What it does keep is who came and for how long —
  // the record a future payout or no-show dispute is settled from.
  @ApiProperty({ description: 'Who joined the two-way class room, and when' })
  @Prop({ type: [RoomAttendanceSchema], default: [] })
  roomAttendance: RoomAttendance[];

  @ApiProperty({ description: 'When the tutor first entered the class room' })
  @Prop({ type: Date, default: null })
  roomStartedAt: Date | null;

  @ApiProperty({ description: 'When the tutor ended the class in the room' })
  @Prop({ type: Date, default: null })
  roomEndedAt: Date | null;

  @ApiProperty({ description: 'Video service this class room runs on' })
  @Prop({ type: ClassVideoSchema, default: () => ({}) })
  video: ClassVideo;

  // ── Whiteboard ──────────────────────────────────────────────────────────
  // The drawing can be large, so it is left out of every class query unless
  // asked for (`select('+board')`); `boardSavedAt` is the small marker the
  // class lists use to offer "Open board" after the class.
  @Prop({ type: ClassBoardSchema, default: () => ({}), select: false })
  board: ClassBoard;

  @ApiProperty({ description: 'When the class whiteboard was last saved' })
  @Prop({ type: Date, default: null })
  boardSavedAt: Date | null;
}

export const ClassSessionSchema = SchemaFactory.createForClass(ClassSession);
ClassSessionSchema.index({ tutorId: 1 });
ClassSessionSchema.index({ requestedBy: 1 });
ClassSessionSchema.index({ startTime: 1 });
ClassSessionSchema.index({ status: 1 });
// Sparse: only group classes carry a token, and the null of every private
// class must not collide with another private class's null.
ClassSessionSchema.index({ inviteToken: 1 }, { unique: true, sparse: true });

// Never leak broadcaster secrets in any serialized class payload. The RTMP
// ingest URL and stream key are delivered only via the tutor-only
// GET /classes/:id/live/broadcast endpoint.
ClassSessionSchema.set('toJSON', {
  transform: (_doc, ret: any) => {
    if (ret.liveSession) {
      delete ret.liveSession.rtmpUrl;
      delete ret.liveSession.streamKey;
    }
    return ret;
  },
});
