import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { VIDEO_PROVIDERS, VideoProviderKey } from '../video-providers';

/**
 * Participant-minutes one video service has carried in one calendar month,
 * counted from the room's once-a-minute presence pings.
 */
@Schema({ timestamps: true, collection: 'videousages' })
export class VideoUsage {
  @Prop({ type: String, enum: VIDEO_PROVIDERS, required: true })
  provider: VideoProviderKey;

  /** 'YYYY-MM', UTC. */
  @Prop({ type: String, required: true })
  month: string;

  @Prop({ type: Number, default: 0 })
  usedMinutes: number;
}

export type VideoUsageDocument = HydratedDocument<VideoUsage>;
export const VideoUsageSchema = SchemaFactory.createForClass(VideoUsage);
VideoUsageSchema.index({ provider: 1, month: 1 }, { unique: true });
