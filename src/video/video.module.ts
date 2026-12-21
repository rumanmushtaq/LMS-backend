import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ClassSession, ClassSessionSchema } from '../classes/schemas/class.schema';
import {
  VideoProviderSetting,
  VideoProviderSettingSchema,
} from './schemas/video-provider-setting.schema';
import { VideoUsage, VideoUsageSchema } from './schemas/video-usage.schema';
import { VideoAdminController } from './video.admin.controller';
import { VideoService } from './video.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ClassSession.name, schema: ClassSessionSchema },
      { name: VideoProviderSetting.name, schema: VideoProviderSettingSchema },
      { name: VideoUsage.name, schema: VideoUsageSchema },
    ]),
  ],
  controllers: [VideoAdminController],
  providers: [VideoService],
  exports: [VideoService],
})
export class VideoModule {}
