import { Body, Controller, Get, Param, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../users/schemas/user.schema';
import { UpdateVideoProviderDto } from './dto/update-video-provider.dto';
import { VideoService } from './video.service';

@ApiTags('Video services')
@ApiBearerAuth()
@Controller('admin/video-providers')
export class VideoAdminController {
  constructor(private readonly video: VideoService) {}

  @Get()
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Video services, their free limits and this month’s usage (Admin)' })
  async list() {
    return {
      safetyPercent: this.video.safetyPercent,
      providers: await this.video.providers(),
    };
  }

  @Patch(':key')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Turn a video service on/off, reorder it or change its limits (Admin)' })
  update(@Param('key') key: string, @Body() dto: UpdateVideoProviderDto) {
    return this.video.updateSetting(key, dto);
  }
}
