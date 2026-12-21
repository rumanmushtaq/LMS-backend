import { Module, Global } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EmailService } from './services/email.service';
import { EmailSettingsService } from './services/email-settings.service';
import { EmailSettingsAdminController } from './email-settings.admin.controller';
import {
  EmailSettings,
  EmailSettingsSchema,
} from './schemas/email-settings.schema';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: EmailSettings.name, schema: EmailSettingsSchema },
    ]),
  ],
  controllers: [EmailSettingsAdminController],
  providers: [EmailService, EmailSettingsService],
  exports: [EmailService, EmailSettingsService],
})
export class EmailModule {}
