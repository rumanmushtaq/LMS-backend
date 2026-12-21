import { Logger, Optional } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ClassRoomService, RoomRole } from './services/class-room.service';
import { ClassBoardService } from './services/class-board.service';
import { ROOM_MAX_PARTICIPANTS } from './classes.constants';
import { ClassTvService } from './services/class-tv.service';

/** A paired TV ("Watch on TV") is a receive-only peer. */
type PeerRole = RoomRole | 'tv';

interface RoomPeer {
  socketId: string;
  userId: string;
  name: string;
  role: PeerRole;
}

interface JoinedRoom {
  classId: string;
  role: PeerRole;
  name: string;
}

type Ack<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const roomName = (classId: string) => `classroom_${classId}`;

const peerOf = (s: { id: string; data: any }): RoomPeer => ({
  socketId: s.id,
  userId: s.data.userId ?? `tv-${s.data.tv?.pairingId}`,
  name: s.data.classRoom?.name ?? 'Participant',
  role: s.data.classRoom?.role ?? 'student',
});

const errorMessage = (e: any) =>
  e?.response?.message ?? e?.message ?? 'Something went wrong';

/**
 * Signalling for the two-way class room.
 *
 * Browsers send their video to each other directly; to find each other they
 * first swap a few small messages (offers, answers, network candidates), and
 * this gateway is the post office for those. It never sees video.
 *
 * It shares the default Socket.IO namespace with ChatGateway, whose handshake
 * middleware authenticates every connection (JWT, live session, IP block) and
 * sets `client.data.userId`. The web app already holds that one connection
 * open, so the room costs no second socket.
 */
@WebSocketGateway({ cors: { origin: '*' } })
export class ClassRoomGateway implements OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ClassRoomGateway.name);

  constructor(
    private readonly rooms: ClassRoomService,
    private readonly boards: ClassBoardService,
    @Optional() private readonly tv?: ClassTvService,
  ) {
    // A TV whose person disconnected it, left, or whose class ended is sent
    // out at once rather than at its next ping.
    tv?.onEnded(async ({ pairingId, classId, reason }) => {
      if (!this.server) return;
      for (const s of await this.server.in(roomName(classId)).fetchSockets()) {
        if (s.data.tv?.pairingId !== pairingId) continue;
        s.emit('classRoom:tv-ended', { reason, message: tv.endedMessage(reason) });
        await this.leaveSocket(s as unknown as Socket);
      }
    });
  }

  @SubscribeMessage('classRoom:join')
  async join(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { classId?: string },
  ): Promise<Ack<{ selfId: string; peers: RoomPeer[] }>> {
    const userId: string | undefined = client.data.userId;
    const classId = String(body?.classId ?? '');
    if (client.data.tv) return this.joinTv(client, classId);
    if (!userId) return { ok: false, error: 'Unauthorized' };

    try {
      const classSession = await this.rooms.load(classId);
      const role = ClassRoomService.roleFor(classSession, userId);
      const me =
        role === 'tutor'
          ? classSession.tutorId
          : (classSession.students ?? []).find(
              (s: any) => (s?._id ?? s)?.toString() === userId,
            );
      const name =
        [(me as any)?.firstName, (me as any)?.lastName]
          .filter(Boolean)
          .join(' ') || (role === 'tutor' ? 'Tutor' : 'Student');

      // Re-joining (another class, or the same one after a reconnect)
      // starts from a clean slate.
      await this.leave(client);

      const room = roomName(classId);
      let present = await this.server.in(room).fetchSockets();

      // The same person in a second tab replaces their first: one camera
      // per person, and the old tab is told why it was closed.
      for (const other of present) {
        if (other.data.userId === userId) {
          other.emit('classRoom:replaced', { classId });
          await this.leaveSocket(other as unknown as Socket);
        }
      }
      present = present.filter((s) => s.data.userId !== userId);

      // TVs never take a person's place.
      if (present.filter((s) => !s.data.tv).length >= ROOM_MAX_PARTICIPANTS) {
        return { ok: false, error: 'The class room is full' };
      }

      client.join(room);
      client.data.classRoom = { classId, role, name } satisfies JoinedRoom;
      await this.rooms.recordJoin(classId, userId, role);

      const self: RoomPeer = { socketId: client.id, userId, name, role };
      client.to(room).emit('classRoom:peer-joined', self);

      return {
        ok: true,
        selfId: client.id,
        peers: present.map(peerOf),
      };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }

  /**
   * A paired TV joins to receive only: it sends no video or sound, is not
   * in the attendance, and leaves when its person does.
   */
  private async joinTv(
    client: Socket,
    classId: string,
  ): Promise<Ack<{ selfId: string; peers: RoomPeer[] }>> {
    const { pairingId, classId: tvClassId } = client.data.tv as { pairingId: string; classId: string };
    if (!this.tv || tvClassId !== classId) {
      return { ok: false, error: 'This TV is not connected to this class' };
    }
    try {
      const checked = await this.tv.check(pairingId);
      if (!checked.ok) return { ok: false, error: this.tv.endedMessage(checked.reason) };

      await this.leave(client);
      const room = roomName(classId);
      const present = await this.server.in(room).fetchSockets();
      // Every person sends one more copy of their video to a TV, so a TV
      // takes a place when the room has one free.
      if (present.length >= ROOM_MAX_PARTICIPANTS) {
        return {
          ok: false,
          error: 'The class room is full, so the TV cannot join. Use screen mirroring from your phone instead.',
        };
      }

      const name = `${this.tv.ownerName(checked.classSession, checked.pairing)} (TV)`;
      client.join(room);
      client.data.classRoom = { classId, role: 'tv', name } satisfies JoinedRoom;
      const self: RoomPeer = { socketId: client.id, userId: `tv-${pairingId}`, name, role: 'tv' };
      client.to(room).emit('classRoom:peer-joined', self);
      return { ok: true, selfId: client.id, peers: present.map(peerOf) };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }

  /** Pass one connection message to one other person in the same room. */
  @SubscribeMessage('classRoom:signal')
  signal(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { to?: string; data?: unknown },
  ) {
    const joined: JoinedRoom | undefined = client.data.classRoom;
    if (!joined || !body?.to) return;

    const target = this.server.sockets.sockets.get(body.to);
    // Only to someone in the same class room — never a way to reach an
    // arbitrary socket.
    if (target?.data.classRoom?.classId !== joined.classId) return;

    target.emit('classRoom:signal', { from: client.id, data: body.data });
  }

  /** Mic / camera / screen-share state, so others can show a muted icon. */
  @SubscribeMessage('classRoom:media')
  media(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { audio?: boolean; video?: boolean; screen?: boolean },
  ) {
    const joined: JoinedRoom | undefined = client.data.classRoom;
    if (!joined || joined.role === 'tv') return;
    client.to(roomName(joined.classId)).emit('classRoom:media', {
      socketId: client.id,
      audio: Boolean(body?.audio),
      video: Boolean(body?.video),
      screen: Boolean(body?.screen),
    });
  }

  @SubscribeMessage('classRoom:leave')
  async onLeave(@ConnectedSocket() client: Socket): Promise<Ack> {
    const joined: JoinedRoom | undefined = client.data.classRoom;
    await this.leave(client);
    // Leaving on purpose takes the person's TV out too. A dropped
    // connection does not: the TV waits a little for them to come back.
    if (joined && joined.role !== 'tv' && client.data.userId) {
      await this.tv
        ?.disconnect(joined.classId, client.data.userId, 'owner-left')
        .catch((e) => this.logger.warn(`Could not end the TV: ${errorMessage(e)}`));
    }
    return { ok: true };
  }

  /** Tutor ends the class: everyone is sent out and the class completes. */
  @SubscribeMessage('classRoom:end')
  async end(@ConnectedSocket() client: Socket): Promise<Ack> {
    const joined: JoinedRoom | undefined = client.data.classRoom;
    if (!joined || joined.role === 'tv') return { ok: false, error: 'You are not in a class room' };

    try {
      await this.rooms.endClass(joined.classId, client.data.userId);
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
    await this.boards
      .close(joined.classId)
      .catch((e) =>
        this.logger.warn(`Could not save the board: ${errorMessage(e)}`),
      );

    const room = roomName(joined.classId);
    this.server.to(room).emit('classRoom:ended', { classId: joined.classId });
    for (const s of await this.server.in(room).fetchSockets()) {
      s.leave(room);
      s.data.classRoom = undefined;
    }
    return { ok: true };
  }

  async handleDisconnect(client: Socket) {
    await this.leave(client);
  }

  private async leave(client: Socket) {
    await this.leaveSocket(client);
  }

  /** Works for both a live Socket and a fetchSockets() remote handle. */
  private async leaveSocket(socket: Socket) {
    const joined: JoinedRoom | undefined = socket.data?.classRoom;
    if (!joined) return;

    const room = roomName(joined.classId);
    socket.data.classRoom = undefined;
    socket.leave(room);
    this.server.to(room).emit('classRoom:peer-left', { socketId: socket.id });
    if (joined.role === 'tv') return; // a TV is not in the attendance

    try {
      await this.rooms.recordLeave(joined.classId, socket.data.userId);
    } catch (e) {
      this.logger.warn(`Could not record room leave: ${errorMessage(e)}`);
    }
  }
}
