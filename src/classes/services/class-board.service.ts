import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ClassSession, ClassSessionDocument } from '../schemas/class.schema';
import {
  BOARD_MAX_BYTES,
  BOARD_MAX_ELEMENT_BYTES,
  BOARD_MAX_ELEMENTS_PER_UPDATE,
  BOARD_SAVE_EVERY_MS,
  ROOM_STAYS_OPEN_AFTER_END_MS,
} from '../classes.constants';
import { ClassRoomService, RoomRole } from './class-room.service';

/**
 * One shape on the board, as Excalidraw sends it. Only the fields the
 * server merges on are typed; the rest is passed along untouched.
 */
export interface BoardElement {
  id: string;
  type: string;
  version: number;
  versionNonce?: number;
  isDeleted?: boolean;
  [key: string]: unknown;
}

/** What a person gets when they open the live board. */
export interface BoardJoin {
  role: RoomRole;
  canDraw: boolean;
  studentsCanDraw: boolean;
  elements: BoardElement[];
}

/**
 * Shapes that load content from elsewhere (pictures, embedded web pages).
 * They would make the board heavy and could show anything to the class, so
 * the board only carries what people draw and type.
 */
const BLOCKED_TYPES = new Set(['image', 'embeddable', 'iframe']);

interface StoredElement {
  element: BoardElement;
  bytes: number;
}

/** A class board that someone has open, kept in memory between saves. */
interface BoardState {
  classId: string;
  elements: Map<string, StoredElement>;
  bytes: number;
  studentsCanDraw: boolean;
  /** The room closes then; nobody draws after that. */
  closesAt: number;
  /** The tutor ended the class. */
  closed: boolean;
  dirty: boolean;
  saveTimer: NodeJS.Timeout | null;
  /** Counts joins, so a release can tell someone came back mid-save. */
  joins: number;
}

const idOf = (ref: any): string | null =>
  ref?._id?.toString() ?? ref?.toString() ?? null;

/**
 * The live class whiteboard.
 *
 * Everyone in a class sees the same drawing. People send the shapes they
 * changed; the server keeps the newest copy of each shape (Excalidraw bumps a
 * shape's `version` on every edit) and passes the winners on to the others.
 * The drawing is saved with the class a couple of seconds after it changes,
 * so a rejoin loads it and students can look at it again after the class.
 *
 * Who may draw: the tutor always; students only while the tutor allows it.
 */
@Injectable()
export class ClassBoardService implements OnModuleDestroy {
  private readonly logger = new Logger(ClassBoardService.name);
  private readonly boards = new Map<string, BoardState>();
  /** In-flight loads, so two people opening the board at once share one. */
  private readonly loading = new Map<string, Promise<BoardState>>();

  constructor(
    @InjectModel(ClassSession.name)
    private readonly classSessionModel: Model<ClassSessionDocument>,
  ) {}

  /** True when `incoming` is a newer copy of the shape than `current`. */
  static isNewer(incoming: BoardElement, current?: BoardElement): boolean {
    if (!current) return true;
    if (incoming.version !== current.version) {
      return incoming.version > current.version;
    }
    // Two edits of the same version: the lower nonce wins, as in
    // Excalidraw's own merge, so every browser settles on the same copy.
    return (incoming.versionNonce ?? 0) < (current.versionNonce ?? 0);
  }

  /** Keep only well-formed shapes of the types the board allows. */
  static sanitize(input: unknown): BoardElement[] {
    if (!Array.isArray(input)) {
      throw new BadRequestException('A board update must be a list of shapes');
    }
    if (input.length > BOARD_MAX_ELEMENTS_PER_UPDATE) {
      throw new BadRequestException('Too many shapes in one update');
    }
    return input.filter(
      (el: any): el is BoardElement =>
        el !== null &&
        typeof el === 'object' &&
        !Array.isArray(el) &&
        typeof el.id === 'string' &&
        el.id.length > 0 &&
        el.id.length <= 100 &&
        typeof el.type === 'string' &&
        !BLOCKED_TYPES.has(el.type) &&
        Number.isInteger(el.version) &&
        el.version >= 0 &&
        (el.versionNonce === undefined || Number.isFinite(el.versionNonce)),
    );
  }

  /** Open the live board: class members, while the class room is open. */
  async join(
    classId: string,
    userId: string,
    now = new Date(),
  ): Promise<BoardJoin> {
    const classSession = await this.findClass(classId);
    const role = ClassRoomService.roleFor(classSession, userId, now);
    const state = await this.state(classId);
    state.joins++;
    return {
      role,
      canDraw: role === 'tutor' || state.studentsCanDraw,
      studentsCanDraw: state.studentsCanDraw,
      elements: this.elementsOf(state),
    };
  }

  /**
   * Apply shapes someone drew. Returns the ones that were newer than what
   * the board had — those are what the others need — and how many were
   * turned away because the board is full.
   */
  update(
    classId: string,
    role: RoomRole,
    input: unknown,
    now = new Date(),
  ): { accepted: BoardElement[]; rejected: number } {
    const state = this.boards.get(classId);
    if (!state) throw new BadRequestException('Open the board first');
    if (state.closed || now.getTime() > state.closesAt) {
      throw new BadRequestException('This class has ended');
    }
    if (role !== 'tutor' && !state.studentsCanDraw) {
      throw new ForbiddenException(
        'Only the tutor can draw on the board right now',
      );
    }

    const accepted: BoardElement[] = [];
    let rejected = 0;
    for (const element of ClassBoardService.sanitize(input)) {
      const current = state.elements.get(element.id);
      if (!ClassBoardService.isNewer(element, current?.element)) continue;

      const bytes = JSON.stringify(element).length;
      const total = state.bytes - (current?.bytes ?? 0) + bytes;
      if (bytes > BOARD_MAX_ELEMENT_BYTES || total > BOARD_MAX_BYTES) {
        rejected++;
        continue;
      }
      state.elements.set(element.id, { element, bytes });
      state.bytes = total;
      accepted.push(element);
    }

    if (accepted.length > 0) this.scheduleSave(state);
    return { accepted, rejected };
  }

  /** Tutor-only: let students draw, or make the board view-only for them. */
  async setStudentsCanDraw(classId: string, role: RoomRole, allow: boolean) {
    if (role !== 'tutor') {
      throw new ForbiddenException('Only the tutor can change who draws');
    }
    const state = await this.state(classId);
    state.studentsCanDraw = allow;
    await this.classSessionModel.updateOne(
      { _id: new Types.ObjectId(classId) },
      { $set: { 'board.studentsCanDraw': allow } },
    );
    return { studentsCanDraw: allow };
  }

  /** The last person closed the board: save it and free the memory. */
  async release(classId: string) {
    const state = this.boards.get(classId);
    if (!state) return;
    const joins = state.joins;
    await this.save(state);
    // Kept if someone opened the board again while it was saving.
    if (
      state.joins === joins &&
      !state.dirty &&
      this.boards.get(classId) === state
    ) {
      this.boards.delete(classId);
    }
  }

  /** The class ended: no more drawing, and the drawing is saved now. */
  async close(classId: string) {
    const state = this.boards.get(classId);
    if (!state) return;
    state.closed = true;
    await this.save(state);
  }

  /**
   * The saved board, read-only: for the class's tutor and students (also
   * after the class) and for admins.
   */
  async read(classId: string, userId: string, isAdmin = false) {
    const classSession = await this.findClass(classId, true);
    const member =
      idOf(classSession.tutorId) === userId ||
      (classSession.students ?? []).some((s: any) => idOf(s) === userId);
    if (!member && !isAdmin) {
      throw new ForbiddenException('You are not part of this class');
    }

    const live = this.boards.get(classId);
    return {
      classId,
      title: classSession.title,
      elements: live
        ? this.elementsOf(live)
        : parseElements(classSession.board?.elements),
      updatedAt: classSession.board?.updatedAt ?? null,
    };
  }

  async onModuleDestroy() {
    await Promise.all([...this.boards.values()].map((s) => this.save(s)));
  }

  private elementsOf(state: BoardState): BoardElement[] {
    return [...state.elements.values()].map((s) => s.element);
  }

  private async findClass(classId: string, withBoard = false) {
    if (!Types.ObjectId.isValid(classId)) {
      throw new NotFoundException('Class not found');
    }
    const query = this.classSessionModel
      .findById(classId)
      .select(
        `tutorId students status startTime endTime title${withBoard ? ' +board' : ''}`,
      );
    const classSession = await query.lean<ClassSession>().exec();
    if (!classSession) throw new NotFoundException('Class not found');
    return classSession;
  }

  /** The board in memory, loaded from the class the first time. */
  private async state(classId: string): Promise<BoardState> {
    const cached = this.boards.get(classId);
    if (cached) return cached;
    let pending = this.loading.get(classId);
    if (!pending) {
      pending = this.load(classId).finally(() => this.loading.delete(classId));
      this.loading.set(classId, pending);
    }
    return pending;
  }

  private async load(classId: string): Promise<BoardState> {
    const classSession = await this.findClass(classId, true);
    const elements = new Map<string, StoredElement>();
    let bytes = 0;
    for (const element of parseElements(classSession.board?.elements)) {
      const size = JSON.stringify(element).length;
      elements.set(element.id, { element, bytes: size });
      bytes += size;
    }
    const state: BoardState = {
      classId,
      elements,
      bytes,
      studentsCanDraw: Boolean(classSession.board?.studentsCanDraw),
      closesAt:
        new Date(classSession.endTime).getTime() + ROOM_STAYS_OPEN_AFTER_END_MS,
      closed: false,
      dirty: false,
      saveTimer: null,
      joins: 0,
    };
    this.boards.set(classId, state);
    return state;
  }

  /** At most one save every BOARD_SAVE_EVERY_MS while people draw. */
  private scheduleSave(state: BoardState) {
    state.dirty = true;
    if (state.saveTimer) return;
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      this.save(state).catch((e) =>
        this.logger.warn(
          `Could not save the board of class ${state.classId}: ${e?.message}`,
        ),
      );
    }, BOARD_SAVE_EVERY_MS);
  }

  private async save(state: BoardState) {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    if (!state.dirty) return;
    state.dirty = false;
    const elements = this.elementsOf(state);
    const now = new Date();
    try {
      await this.classSessionModel.updateOne(
        { _id: new Types.ObjectId(state.classId) },
        {
          $set: {
            'board.elements': JSON.stringify(elements),
            'board.updatedAt': now,
            // Only a board with something on it is worth offering later.
            boardSavedAt: elements.some((e) => !e.isDeleted) ? now : null,
          },
        },
      );
    } catch (e) {
      // Try again with the next change or release.
      state.dirty = true;
      throw e;
    }
  }
}

function parseElements(text?: string | null): BoardElement[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
