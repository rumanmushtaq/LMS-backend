import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ClassesController } from './controllers/classes.controller';
import { ClassesService } from './services/classes.service';
import { GroupClassService } from './services/group-class.service';
import { GroupClassCheckoutService } from './services/group-class-checkout.service';
import { GroupClassFulfilment } from './services/group-class.fulfilment';
import { ClassRoomService } from './services/class-room.service';
import { ClassRoomGateway } from './class-room.gateway';
import { ClassBoardService } from './services/class-board.service';
import { ClassBoardGateway } from './class-board.gateway';
import { ClassSession, ClassSessionSchema } from './schemas/class.schema';
import { ClassTvPairing, ClassTvPairingSchema } from './schemas/class-tv-pairing.schema';
import { ClassTvService } from './services/class-tv.service';
import { ClassTvController } from './controllers/class-tv.controller';
import { User, UserSchema } from '../users/schemas/user.schema';
import { LiveModule } from '../live/live.module';
import { ChatModule } from '../chat/chat.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PaymentsModule } from '../payments/payments.module';
import { VideoModule } from '../video/video.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ClassSession.name, schema: ClassSessionSchema },
      // Needed by the cancellation policy: suspend the tutor, alert admins.
      { name: User.name, schema: UserSchema },
      { name: ClassTvPairing.name, schema: ClassTvPairingSchema }, // Watch on TV
    ]),
    LiveModule,
    ChatModule, // provides ChatService + ChatGateway for the Q&A room
    NotificationsModule, // student cancellation notices + admin alerts
    // Seats are sold through the payments module; the dependency runs only
    // this way, and fulfilment comes back via FulfilmentRegistry.
    PaymentsModule,
    VideoModule, // picks the video service each class room runs on
  ],
  controllers: [ClassesController, ClassTvController],
  providers: [
    ClassesService,
    GroupClassService,
    GroupClassCheckoutService,
    GroupClassFulfilment,
    ClassRoomService,
    ClassRoomGateway,
    ClassBoardService,
    ClassBoardGateway,
    ClassTvService,
  ],
  exports: [ClassesService, GroupClassService],
})
export class ClassesModule {}
