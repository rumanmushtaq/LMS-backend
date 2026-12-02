/**
 * Class-policy thresholds.
 *
 * These live apart from `ClassesService` so anything that needs to *show* a
 * limit — the tutor dashboard's strike warning, for one — can read the same
 * number the sweep enforces without importing the service and, with it, the
 * live-streaming, chat-gateway and notification graph behind it.
 */

/**
 * A tutor cancelling on the same student this many times triggers an
 * automatic suspension and an admin alert. Counted over all time — a tutor
 * who repeatedly strands the same student is a trust problem, not a
 * scheduling accident.
 */
export const TUTOR_CANCELLATIONS_PER_STUDENT_LIMIT = 3;

/**
 * A tutor who lets this many scheduled classes pass without ever starting
 * them (no-shows) is auto-suspended. Unlike cancellations this is not
 * per-student — a serial no-show harms whoever was enrolled.
 */
export const TUTOR_MISSED_CLASSES_LIMIT = 3;

/**
 * The class room opens this long before the start time, so the tutor and the
 * student can check camera and mic and be ready on the hour.
 */
export const ROOM_OPENS_BEFORE_START_MS = 15 * 60 * 1000;

/**
 * The room stays open this long after the scheduled end, so a lesson that
 * runs a few minutes over is not cut off mid-sentence.
 */
export const ROOM_STAYS_OPEN_AFTER_END_MS = 30 * 60 * 1000;

/**
 * Most people in one class room, tutor included. Video goes browser to
 * browser, so every person sends a copy of their camera to every other
 * person; beyond five, a home connection cannot upload that many copies.
 */
export const ROOM_MAX_PARTICIPANTS = 5;
