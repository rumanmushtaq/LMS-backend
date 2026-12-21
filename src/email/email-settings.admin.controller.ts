import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../users/schemas/user.schema';
import { UpdateEmailSettingsDto } from './dto/update-email-settings.dto';
import { EmailSettingsService } from './services/email-settings.service';

@ApiTags('Email settings')
@ApiBearerAuth()
@Controller('admin/email-settings')
export class EmailSettingsAdminController {
  constructor(private readonly settings: EmailSettingsService) {}

  @Get()
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Which optional class emails are switched on (Admin)',
  })
  get() {
    return this.settings.get();
  }

  @Patch()
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Switch optional class emails on or off (Admin)' })
  update(@Body() dto: UpdateEmailSettingsDto) {
    return this.settings.update(dto);
  }
}
