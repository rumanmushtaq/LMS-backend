import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { VIDEO_PROVIDERS, VideoProviderKey } from '../video-providers';

/**
 * An admin's settings for one video service. A missing document (or a null
 * field) means "use the default from PROVIDER_DEFAULTS".
 */
@Schema({ timestamps: true, collection: 'videoprovidersettings' })
export class VideoProviderSetting {
  @Prop({ type: String, enum: VIDEO_PROVIDERS, required: true, unique: true })
  key: VideoProviderKey;

  @Prop({ type: Boolean, default: true })
  enabled: boolean;

  /** Lower runs first. */
  @Prop({ type: Number, default: null })
  order: number | null;

  /** Free participant-minutes a month; null = default, -1 = no limit. */
  @Prop({ type: Number, default: null })
  monthlyLimitMinutes: number | null;

  @Prop({ type: Number, default: null })
  maxParticipants: number | null;

  /** null = default, -1 = no cap. */
  @Prop({ type: Number, default: null })
  maxConcurrentParticipants: number | null;
}

export type VideoProviderSettingDocument = HydratedDocument<VideoProviderSetting>;
export const VideoProviderSettingSchema =
  SchemaFactory.createForClass(VideoProviderSetting);
