import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { ClassBoardService, BoardJoin } from './services/class-board.service';
import { RoomRole } from './services/class-room.service';

interface JoinedBoard {
  classId: string;
  role: RoomRole;
}

type Ack<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const boardRoom = (classId: string) => `classboard_${classId}`;

const errorMessage = (e: any) =>
  e?.response?.message ?? e?.message ?? 'Something went wrong';

/**
 * Live sync for the class whiteboard.
 *
 * The board has its own Socket.IO room, apart from the video room, so it
 * works the same whichever video service the class is on: rooms on a hosted
 * service (LiveKit, Daily, …) never join the browser-to-browser video room.
 * Connections are authenticated by ChatGateway's handshake middleware on
 * the default namespace, which sets `client.data.userId`.
 */
@WebSocketGateway({ cors: { origin: '*' } })
export class ClassBoardGateway implements OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ClassBoardGateway.name);

  constructor(private readonly boards: ClassBoardService) {}

  @SubscribeMessage('board:join')
  async join(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { classId?: string },
  ): Promise<Ack<BoardJoin>> {
    const userId: string | undefined = client.data.userId;
    const classId = String(body?.classId ?? '');
    if (!userId) return { ok: false, error: 'Unauthorized' };

    try {
      await this.leave(client);
      const board = await this.boards.join(classId, userId);
      client.join(boardRoom(classId));
      client.data.classBoard = {
        classId,
        role: board.role,
      } satisfies JoinedBoard;
      return { ok: true, ...board };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }

  /** Shapes someone changed: keep the newer ones and pass them on. */
  @SubscribeMessage('board:update')
  update(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { elements?: unknown },
  ): Ack {
    const joined: JoinedBoard | undefined = client.data.classBoard;
    if (!joined) return { ok: false, error: 'Open the board first' };

    try {
      const { accepted, rejected } = this.boards.update(
        joined.classId,
        joined.role,
        body?.elements,
      );
      if (accepted.length > 0) {
        client
          .to(boardRoom(joined.classId))
          .emit('board:update', { elements: accepted });
      }
      if (rejected > 0) {
        return {
          ok: false,
          error: 'The board is full: some shapes were not saved',
        };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }

  /** Tutor: let students draw, or make the board view-only for them. */
  @SubscribeMessage('board:allow')
  async allow(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { allow?: boolean },
  ): Promise<Ack<{ studentsCanDraw: boolean }>> {
    const joined: JoinedBoard | undefined = client.data.classBoard;
    if (!joined) return { ok: false, error: 'Open the board first' };

    try {
      const result = await this.boards.setStudentsCanDraw(
        joined.classId,
        joined.role,
        Boolean(body?.allow),
      );
      client.to(boardRoom(joined.classId)).emit('board:access', result);
      return { ok: true, ...result };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  }

  @SubscribeMessage('board:leave')
  async onLeave(@ConnectedSocket() client: Socket): Promise<Ack> {
    await this.leave(client);
    return { ok: true };
  }

  async handleDisconnect(client: Socket) {
    await this.leave(client);
  }

  private async leave(client: Socket) {
    const joined: JoinedBoard | undefined = client.data?.classBoard;
    if (!joined) return;

    const room = boardRoom(joined.classId);
    client.data.classBoard = undefined;
    client.leave(room);

    // The last person out saves the board and frees its memory.
    const left = await this.server.in(room).fetchSockets();
    if (left.length > 0) return;
    try {
      await this.boards.release(joined.classId);
    } catch (e) {
      this.logger.warn(`Could not save the board: ${errorMessage(e)}`);
    }
  }
}
