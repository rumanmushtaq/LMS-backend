import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/**
 * One "Watch on TV" link: a person in a class shows the class on a TV.
 *
 * The phone asks for a 6-digit code; the TV types it in and gets a
 * view-only token for this class. The TV belongs to the person who paired
 * it: it ends when they leave, when they press Disconnect TV, or when the
 * class ends. A TV is never a class member and never counts in attendance.
 */
@Schema({ timestamps: true, collection: 'classtvpairings' })
export class ClassTvPairing {
  @Prop({
    type: Types.ObjectId,
    ref: 'ClassSession',
    required: true,
    index: true,
  })
  classId: Types.ObjectId;

  /** Who paired the TV; the TV shows the class as this person may see it. */
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  @Prop({ type: String, enum: ['tutor', 'student'], required: true })
  role: 'tutor' | 'student';

  /** SHA-256 of the code: a database read never gives out a working code. */
  @Prop({ type: String, required: true, index: true })
  codeHash: string;

  @Prop({ type: Date, required: true })
  codeExpiresAt: Date;

  /** When the TV used the code. A code works once. */
  @Prop({ type: Date, default: null })
  pairedAt: Date | null;

  @Prop({ type: Date, default: null })
  endedAt: Date | null;

  @Prop({ type: String, default: null })
  endReason: string | null;

  /** Last presence ping from the TV. */
  @Prop({ type: Date, default: null })
  lastSeenAt: Date | null;

  /** Last ping that counted a minute against the class's video service. */
  @Prop({ type: Date, default: null })
  lastCountedAt: Date | null;

  /** Old pairings are deleted a day after their class closes. */
  @Prop({ type: Date, required: true })
  purgeAt: Date;
}

export type ClassTvPairingDocument = HydratedDocument<ClassTvPairing>;
export const ClassTvPairingSchema =
  SchemaFactory.createForClass(ClassTvPairing);

ClassTvPairingSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
ClassTvPairingSchema.index({ classId: 1, userId: 1, endedAt: 1 });
