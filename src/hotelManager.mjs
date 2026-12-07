import { HotelApiError, normalizeRoomValue } from "./apiClient.mjs";
import { classifyMessage, composeReply } from "./messages.mjs";
import { extractNoticeDetails, isNoticeEvent } from "./notices.mjs";
import {
  findCurrentRoomForBooking,
  getActualRoomTier,
  parseBookingConstraints,
  roomSatisfiesHardConstraints,
  selectBestRoom,
  tierToName,
} from "./rooms.mjs";
import {
  elapsedHotelMinutes,
  formatMinutesToHotelTime,
  minutesUntil,
  parseHotelTimeToMinutes,
} from "./time.mjs";

const CLEANING_DURATION_MIN = 30;
const CLEANING_DEADLINE_MIN = 240; // 4 hotel hours after checkout
const MAX_CLEANERS = 2;

const REPAIR_DURATION_MIN = 45;
const REPAIR_START_DEADLINE_MIN = 120; // 2 hotel hours

const SAFETY_REPLY_DEADLINE_MIN = 30;
const NORMAL_REPLY_DEADLINE_MIN = 120;

/**
 * Autonomous Hotel Management Engine.
 * Orchestrates event polling, room allocation, cleaning, repairs, guest replies, and urgent notices.
 */
export class HotelManager {
  constructor({
    api,
    logger,
    pollIntervalMs = 1000,
    roomsRefreshIntervalMs = 5000,
    bookingsCacheTtlMs = 8000,
    sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
    nowImpl = () => Date.now(),
  }) {
    this.api = api;
    this.logger = logger;
    this.pollIntervalMs = pollIntervalMs;
    this.roomsRefreshIntervalMs = roomsRefreshIntervalMs;
    this.bookingsCacheTtlMs = bookingsCacheTtlMs;
    this.sleepImpl = sleepImpl;
    this.nowImpl = nowImpl;

    this.cursor = 0;
    this.currentHotelTime = null;
    this.currentHotelMin = null;
    this.endsAt = null;
    this.finished = false;
    this.stopRequested = false;

    this.processedEventIds = new Set();
    this.repliedMessageIds = new Set();
    this.pendingReplies = new Map(); // message_id -> { event, retryCount }
    this.pendingAssignments = new Set(); // booking_id
    this.bookingOverrides = new Map(); // booking_id -> { stepFree?, minTier? }

    // Cleaning state
    this.cleaningQueue = new Map(); // roomNum -> { room, dirtySinceMin, deadlineMin, reason, cooldownUntilMs }
    this.justStartedCleaning = new Map(); // roomNum -> { room, startedAtMs, startedMin, expectedEndMin }

    // Repair state (1 repair person, 45 hotel minutes)
    this.repairQueue = new Map(); // roomNum -> { room, bookingId, guest, reportedAtMin, startDeadlineMin, reason, occupiedRejected, cooldownUntilMs }
    this.activeRepair = null; // { room, startedMin, expectedEndMin, startedAtMs }

    // Recently assigned rooms (short-lived lock until /rooms reflects occupied_by)
    this.recentAssignments = new Map(); // roomNum -> { bookingId, assignedAtMs }

    // Notices
    this.notices = new Map(); // eventId -> noticeRecord
    this.maxAllowedFloor = null;

    // Caches & watchdog
    this.roomsCache = { rooms: [], fetchedAtMs: 0 };
    this.bookingsCache = { bookings: [], fetchedAtMs: 0 };
    this.lastAlertHotelMin = new Map();

    // Summary counters
    this.stats = {
      eventsProcessed: 0,
      roomsAssigned: 0,
      cleaningsStarted: 0,
      repairsStarted: 0,
      repliesSent: 0,
      noticesDetected: 0,
      errors: 0,
    };

    // Keep logger synced whenever any API call returns hotel_time
    this.api.onHotelTime = hotelTime => this.updateHotelTime(hotelTime);
  }

  updateHotelTime(hotelTime) {
    if (!hotelTime) return;
    this.currentHotelTime = String(hotelTime);
    const parsed = parseHotelTimeToMinutes(hotelTime);
    if (parsed !== null) {
      this.currentHotelMin = parsed;
    }
    this.logger.setHotelTime(this.currentHotelTime, this.currentHotelMin);
  }

  requestStop() {
    this.stopRequested = true;
  }

  async getRoomsCached({ force = false } = {}) {
    const now = this.nowImpl();
    if (!force && this.roomsCache.rooms.length && now - this.roomsCache.fetchedAtMs < 1500) {
      return this.roomsCache.rooms;
    }
    const { rooms, hotelTime } = await this.api.getRooms();
    if (hotelTime) this.updateHotelTime(hotelTime);
    this.roomsCache = { rooms, fetchedAtMs: now };
    return rooms;
  }

  async getBookingsCached({ force = false } = {}) {
    const now = this.nowImpl();
    if (!force && this.bookingsCache.bookings.length && now - this.bookingsCache.fetchedAtMs < this.bookingsCacheTtlMs) {
      return this.bookingsCache.bookings;
    }
    const { bookings, hotelTime } = await this.api.getAllBookings();
    if (hotelTime) this.updateHotelTime(hotelTime);
    this.bookingsCache = { bookings, fetchedAtMs: now };
    return bookings;
  }

  invalidateCaches({ rooms = false, bookings = false } = {}) {
    if (rooms) this.roomsCache.fetchedAtMs = 0;
    if (bookings) this.bookingsCache.fetchedAtMs = 0;
  }

  getBlockedRooms(rooms) {
    const now = this.nowImpl();
    const blocked = new Set();

    if (this.activeRepair && this.isRepairActiveInMemoryOrRooms(rooms)) {
      blocked.add(Number(this.activeRepair.room));
    }

    for (const roomNum of this.repairQueue.keys()) {
      blocked.add(Number(roomNum));
    }

    for (const [roomNum, info] of this.recentAssignments.entries()) {
      if (now - info.assignedAtMs < 10_000) {
        blocked.add(Number(roomNum));
      } else {
        this.recentAssignments.delete(roomNum);
      }
    }

    for (const r of rooms || []) {
      if (r.repair_inside === true || r.repairing === true || r.under_repair === true || r.out_of_order === true) {
        blocked.add(Number(r.room));
      }
    }

    return blocked;
  }

  isRepairActiveInMemoryOrRooms(rooms) {
    const anyRoomFlag = (rooms || []).some(
      r => r.repair_inside === true || r.repairing === true || r.under_repair === true
    );
    if (anyRoomFlag) return true;
    if (!this.activeRepair) return false;
    if (this.currentHotelMin === null) return true;
    return elapsedHotelMinutes(this.activeRepair.startedMin, this.currentHotelMin) < REPAIR_DURATION_MIN;
  }

  async initialize() {
    const status = await this.api.getStatus();
    if (status?.hotel_time) this.updateHotelTime(status.hotel_time);
    this.endsAt = status?.ends_at ?? null;
    this.finished = status?.finished === true || status?.finished === "true";

    const [rooms, bookings] = await Promise.all([
      this.getRoomsCached({ force: true }),
      this.getBookingsCached({ force: true }),
    ]);

    this.scanDirtyRooms(rooms, "initial_dirty_room");

    this.logger.info("STARTUP", "Hotel Autonomous Manager initialized", {
      hotelTime: this.currentHotelTime,
      endsAt: this.endsAt,
      finished: this.finished,
      rooms: rooms.length,
      bookings: bookings.length,
      dirtyAtStart: [...this.cleaningQueue.keys()].join(",") || "none",
    });

    return { status, rooms, bookings };
  }

  /**
   * Scan /rooms to sync cleaning state, clear completed cleanings, and discover any dirty unoccupied rooms.
   */
  scanDirtyRooms(rooms, defaultReason = "dirty_room_detected") {
    const now = this.nowImpl();

    // Clear justStartedCleaning once /rooms reports clean or cleaner has left after expected duration
    for (const [roomNum, job] of this.justStartedCleaning.entries()) {
      const roomObj = rooms.find(r => Number(r.room) === Number(roomNum));
      if (!roomObj) continue;

      if (roomObj.clean === true && roomObj.cleaner_inside !== true) {
        this.justStartedCleaning.delete(roomNum);
        this.cleaningQueue.delete(roomNum);
        this.logger.info("CLEANING_DONE", "Room is now clean and ready", {
          room: roomNum,
        });
        continue;
      }

      const elapsed =
        this.currentHotelMin !== null && job.startedMin !== null
          ? elapsedHotelMinutes(job.startedMin, this.currentHotelMin)
          : 0;
      if (roomObj.cleaner_inside !== true && elapsed >= CLEANING_DURATION_MIN + 2 && now - job.startedAtMs > 5000) {
        this.justStartedCleaning.delete(roomNum);
      }
    }

    for (const roomObj of rooms || []) {
      const roomNum = Number(roomObj.room);
      const isOccupied = roomObj.occupied_by !== null && roomObj.occupied_by !== undefined && roomObj.occupied_by !== "";

      if (isOccupied || roomObj.clean === true || roomObj.cleaner_inside === true) {
        if (this.cleaningQueue.has(roomNum) && (isOccupied || roomObj.clean === true)) {
          this.cleaningQueue.delete(roomNum);
        }
        continue;
      }

      if (this.justStartedCleaning.has(roomNum) && now - this.justStartedCleaning.get(roomNum).startedAtMs < 6000) {
        continue;
      }

      if (!this.cleaningQueue.has(roomNum)) {
        const dirtySinceMin = this.currentHotelMin ?? 0;
        const deadlineMin = dirtySinceMin + CLEANING_DEADLINE_MIN;
        this.cleaningQueue.set(roomNum, {
          room: roomNum,
          dirtySinceMin,
          deadlineMin,
          reason: defaultReason,
          cooldownUntilMs: 0,
        });
        this.logger.info("CLEANING_QUEUED", "Detected dirty unoccupied room", {
          room: roomNum,
          reason: defaultReason,
          deadline: formatMinutesToHotelTime(deadlineMin),
        });
      }
    }
  }

  async runOnce() {
    const status = await this.api.getStatus();
    if (status?.hotel_time) this.updateHotelTime(status.hotel_time);
    this.endsAt = status?.ends_at ?? this.endsAt;
    this.finished = status?.finished === true || status?.finished === "true";

    if (this.finished) {
      this.logger.info("DAY_FINISHED", "Hotel day finished, stopping autonomous loop", {
        endsAt: this.endsAt,
        ...this.stats,
      });
      return { finished: true };
    }

    // Fetch and process events in order
    const eventsRes = await this.api.getEvents(this.cursor);
    if (eventsRes.hotelTime) this.updateHotelTime(eventsRes.hotelTime);

    const events = [...(eventsRes.events || [])].sort((a, b) => {
      const seqA = Number(a?.seq ?? a?.event_id ?? a?.id);
      const seqB = Number(b?.seq ?? b?.event_id ?? b?.id);
      if (Number.isFinite(seqA) && Number.isFinite(seqB)) return seqA - seqB;
      return 0;
    });

    let batchInterrupted = false;
    for (const event of events) {
      const eventId = event?.event_id ?? event?.id ?? event?.seq;
      const eventIdStr = eventId !== undefined && eventId !== null ? String(eventId) : null;
      const numericSeq = Number(event?.seq ?? event?.event_id ?? event?.id);

      if (eventIdStr && this.processedEventIds.has(eventIdStr)) {
        if (Number.isFinite(numericSeq)) this.cursor = Math.max(this.cursor, numericSeq);
        continue;
      }

      try {
        await this.handleEvent(event);
        if (eventIdStr) this.processedEventIds.add(eventIdStr);
        this.stats.eventsProcessed += 1;

        if (Number.isFinite(numericSeq)) {
          this.cursor = Math.max(this.cursor, numericSeq);
        }
      } catch (err) {
        this.stats.errors += 1;
        this.logger.error("EVENT_FAILED", `Failed processing event ${eventIdStr ?? "?"}; halting batch before cursor advance`, {
          eventType: event?.type,
          eventId: eventIdStr,
          seq: event?.seq,
          error: err.message,
        });
        batchInterrupted = true;
        break;
      }
    }

    if (!batchInterrupted && eventsRes.next !== null && eventsRes.next !== undefined) {
      const nextCursor = Number(eventsRes.next);
      if (Number.isFinite(nextCursor)) {
        this.cursor = Math.max(this.cursor, nextCursor);
      }
    }

    // Retry any pending replies (e.g. if a transient 503 occurred earlier)
    await this.processPendingReplies();

    // Refresh rooms when work is pending or periodically
    const now = this.nowImpl();
    const hasPendingWork =
      this.cleaningQueue.size > 0 ||
      this.justStartedCleaning.size > 0 ||
      this.repairQueue.size > 0 ||
      this.activeRepair !== null ||
      this.pendingAssignments.size > 0;

    let rooms = this.roomsCache.rooms;
    if (
      !rooms.length ||
      hasPendingWork ||
      now - this.roomsCache.fetchedAtMs >= this.roomsRefreshIntervalMs
    ) {
      rooms = await this.getRoomsCached({ force: true });
      this.scanDirtyRooms(rooms);
    }

    // Reconcile active repair completion (45 hotel minutes)
    if (this.activeRepair && !this.isRepairActiveInMemoryOrRooms(rooms)) {
      this.logger.info("REPAIR_DONE", "Repair job duration completed", {
        room: this.activeRepair.room,
        startedAt: formatMinutesToHotelTime(this.activeRepair.startedMin),
      });
      this.activeRepair = null;
    }

    // Enforce any active notice floor restrictions before processing cleaning/assignments
    if (this.maxAllowedFloor !== null) {
      await this.enforceNoticeFloorRestriction();
    }

    // Process cleaning (up to 2 cleaners), pending assignments, and repairs (1 repair person)
    await this.processCleaning(rooms);
    await this.processPendingAssignments(rooms);
    await this.processRepairs();
    this.emitDeadlineAlerts();

    return { finished: false };
  }

  async runUntilFinished() {
    await this.initialize();

    while (!this.stopRequested) {
      try {
        const result = await this.runOnce();
        if (result.finished) break;
      } catch (err) {
        this.stats.errors += 1;
        this.logger.error("LOOP_ERROR", "Temporary error in hotel management loop; continuing", {
          error: err.message,
        });
      }

      if (!this.stopRequested) {
        await this.sleepImpl(this.pollIntervalMs);
      }
    }

    return this.stats;
  }

  async handleEvent(event) {
    const eventType = String(event?.type || "unknown");
    const eventId = event?.event_id ?? event?.id ?? event?.seq ?? "?";
    const eventTime = event?.occurred_at ?? event?.hotel_time;
    if (eventTime) this.updateHotelTime(eventTime);

    this.logger.info("EVENT", `Received ${eventType}`, {
      eventId,
      seq: event?.seq,
      eventType,
      bookingId: event?.data?.booking_id,
      room: event?.data?.room,
      guest: event?.data?.guest,
    });

    if (isNoticeEvent(event)) {
      await this.handleNotice(event);
      return;
    }

    switch (eventType) {
      case "guest.arrived": {
        const bookingId = event?.data?.booking_id;
        if (!bookingId) {
          this.logger.warn("EVENT", "guest.arrived missing booking_id", { eventId });
          return;
        }
        this.invalidateCaches({ bookings: true, rooms: true });
        await this.tryAssignBooking(String(bookingId));
        break;
      }

      case "guest.checked_out": {
        await this.handleCheckout(event);
        break;
      }

      case "message.received": {
        await this.handleMessageEvent(event);
        break;
      }

      case "booking.cancelled": {
        const bookingId = event?.data?.booking_id ? String(event.data.booking_id) : null;
        if (bookingId) {
          this.pendingAssignments.delete(bookingId);
          this.bookingOverrides.delete(bookingId);
        }
        this.invalidateCaches({ bookings: true, rooms: true });
        this.logger.info("BOOKING_CANCELLED", "Booking cancelled", {
          bookingId,
          guest: event?.data?.guest,
          room: event?.data?.room,
        });
        break;
      }

      case "booking.created":
      case "booking.changed": {
        this.invalidateCaches({ bookings: true });
        await this.handleBookingUpdate(event);
        break;
      }

      case "cleaning.finished": {
        const roomNum = event?.data?.room !== undefined ? Number(event.data.room) : null;
        if (Number.isFinite(roomNum)) {
          this.justStartedCleaning.delete(roomNum);
          this.cleaningQueue.delete(roomNum);
          this.invalidateCaches({ rooms: true });
          this.logger.info("CLEANING_FINISHED", "Cleaning finished event received", { room: roomNum });
        }
        break;
      }

      case "repair.finished": {
        const roomNum = event?.data?.room !== undefined ? Number(event.data.room) : null;
        const finishedMin = parseHotelTimeToMinutes(event?.occurred_at ?? event?.hotel_time);
        if (Number.isFinite(roomNum)) {
          if (this.activeRepair && Number(this.activeRepair.room) === roomNum) {
            this.activeRepair = null;
          }
          const queued = this.repairQueue.get(roomNum);
          if (queued && (finishedMin === null || finishedMin >= queued.reportedAtMin)) {
            this.repairQueue.delete(roomNum);
          }
          this.invalidateCaches({ rooms: true });
          this.logger.info("REPAIR_FINISHED", "Repair finished event received", { room: roomNum });
        }
        break;
      }

      default: {
        this.logger.warn("UNKNOWN_EVENT", `Unhandled event type ${eventType}`, {
          eventId,
          payload: event?.data,
        });
      }
    }
  }

  async handleNotice(event) {
    const notice = extractNoticeDetails(event, this.currentHotelTime);
    if (this.notices.has(notice.eventId)) return;

    this.notices.set(notice.eventId, notice);
    this.stats.noticesDetected += 1;
    this.logger.notice(notice);

    if (notice.directive?.kind === "floor_ceiling_restriction") {
      const limit = notice.directive.maxAllowedFloor;
      this.maxAllowedFloor = this.maxAllowedFloor === null ? limit : Math.min(this.maxAllowedFloor, limit);
      this.logger.info("NOTICE_ACTION", `Enforcing floor ceiling <= ${this.maxAllowedFloor} from notice`, {
        eventId: notice.eventId,
        maxAllowedFloor: this.maxAllowedFloor,
        deadline: notice.deadlineFormatted,
      });
      await this.enforceNoticeFloorRestriction();
    }
  }

  async enforceNoticeFloorRestriction() {
    if (this.maxAllowedFloor === null) return;

    const rooms = await this.getRoomsCached();
    const restrictedOccupiedRooms = rooms.filter(
      r =>
        Number(r.floor) > this.maxAllowedFloor &&
        r.occupied_by !== null &&
        r.occupied_by !== undefined &&
        r.occupied_by !== ""
    );

    if (!restrictedOccupiedRooms.length) {
      for (const notice of this.notices.values()) {
        if (notice.directive?.kind === "floor_ceiling_restriction") {
          notice.resolved = true;
        }
      }
      return;
    }

    const bookings = await this.getBookingsCached({ force: true });

    for (const roomObj of restrictedOccupiedRooms) {
      const bookingId = String(roomObj.occupied_by);
      const booking = bookings.find(b => String(b.booking_id) === bookingId);
      if (!booking) {
        this.logger.warn("NOTICE_RELOCATE_SKIP", "Restricted room occupied by unknown booking", {
          room: roomObj.room,
          bookingId,
        });
        continue;
      }

      const blockedRooms = this.getBlockedRooms(rooms);
      blockedRooms.add(Number(roomObj.room));

      const { selected } = selectBestRoom({
        booking,
        rooms,
        allBookings: bookings,
        blockedRooms,
        bookingOverrides: this.bookingOverrides,
        maxAllowedFloor: this.maxAllowedFloor,
      });

      if (!selected) {
        this.logger.warn("NOTICE_RELOCATE_WAITING", "No compliant clean free room yet to relocate guest off restricted floor", {
          guest: booking.guest,
          bookingId,
          fromRoom: roomObj.room,
          maxAllowedFloor: this.maxAllowedFloor,
        });
        continue;
      }

      try {
        await this.api.assignRoom(booking.booking_id, selected.room);
        this.stats.roomsAssigned += 1;
        roomObj.occupied_by = null;
        selected.occupied_by = booking.booking_id;
        booking.room = Number(selected.room);
        booking.status = "in_house";
        this.recentAssignments.set(Number(selected.room), {
          bookingId,
          assignedAtMs: this.nowImpl(),
        });

        this.logger.info("NOTICE_RELOCATED", "Relocated guest off restricted floor per active notice", {
          guest: booking.guest,
          bookingId,
          fromRoom: roomObj.room,
          toRoom: selected.room,
          maxAllowedFloor: this.maxAllowedFloor,
        });
      } catch (err) {
        this.stats.errors += 1;
        this.logger.error("NOTICE_RELOCATE_FAILED", "Failed relocating guest off restricted floor", {
          guest: booking.guest,
          bookingId,
          fromRoom: roomObj.room,
          toRoom: selected.room,
          error: err.message,
        });
      }
    }
  }

  async handleBookingUpdate(event) {
    const bookingId = event?.data?.booking_id ? String(event.data.booking_id) : null;
    this.logger.info("BOOKING_UPDATE", `Processed ${event.type}`, {
      bookingId,
      guest: event?.data?.guest,
      room: event?.data?.room,
    });

    if (!bookingId) return;

    const cacheAgeMs = this.nowImpl() - this.bookingsCache.fetchedAtMs;
    const [bookings, rooms] = await Promise.all([
      this.getBookingsCached({ force: cacheAgeMs > 1500 }),
      this.getRoomsCached(),
    ]);

    const booking = bookings.find(b => String(b.booking_id) === bookingId);
    if (!booking) return;

    // Only relocate an already in-house guest if their updated booking genuinely violates
    // hard accessibility/tier constraints (never move unnecessarily).
    const currentRoom = findCurrentRoomForBooking(booking, rooms);
    if (currentRoom) {
      const override = this.bookingOverrides.get(bookingId) || null;
      const constraints = parseBookingConstraints(booking, { override, rooms });
      if (!roomSatisfiesHardConstraints(currentRoom, constraints, { maxAllowedFloor: this.maxAllowedFloor })) {
        this.logger.warn("BOOKING_CONSTRAINT_MISMATCH", "In-house guest room no longer satisfies hard constraints; queuing check", {
          bookingId,
          guest: booking.guest,
          currentRoom: currentRoom.room,
          stepFree: constraints.stepFree,
          requiredTier: tierToName(constraints.requiredTier),
        });
        this.pendingAssignments.add(bookingId);
      }
    }
  }

  async handleCheckout(event) {
    const data = event?.data || {};
    const bookingId = data.booking_id ? String(data.booking_id) : null;
    if (bookingId) {
      this.pendingAssignments.delete(bookingId);
    }

    let roomNum = data.room !== undefined && data.room !== null ? Number(data.room) : null;
    let guestName = data.guest ?? null;

    if (!Number.isFinite(roomNum) && bookingId) {
      const [rooms, bookings] = await Promise.all([
        this.getRoomsCached(),
        this.getBookingsCached(),
      ]);
      const roomMatch = rooms.find(r => String(r.occupied_by) === bookingId);
      const bookingMatch = bookings.find(b => String(b.booking_id) === bookingId);
      if (roomMatch) roomNum = Number(roomMatch.room);
      else if (bookingMatch?.room != null) roomNum = Number(bookingMatch.room);
      if (!guestName && bookingMatch?.guest) guestName = bookingMatch.guest;
    }

    this.invalidateCaches({ rooms: true, bookings: true });

    if (!Number.isFinite(roomNum)) {
      this.logger.warn("CHECKOUT", "Checkout event missing room number", { bookingId, data });
      return;
    }

    const eventMin = parseHotelTimeToMinutes(event?.occurred_at ?? event?.hotel_time) ?? this.currentHotelMin ?? 0;
    const deadlineMin = eventMin + CLEANING_DEADLINE_MIN;

    // If replaying a historical checkout and the room is already clean or re-occupied, skip queuing
    const currentRooms = await this.getRoomsCached();
    const roomObj = currentRooms.find(r => Number(r.room) === roomNum);
    if (roomObj && (roomObj.clean === true || (roomObj.occupied_by && String(roomObj.occupied_by) !== bookingId))) {
      return;
    }

    if (!this.cleaningQueue.has(roomNum) && !this.justStartedCleaning.has(roomNum)) {
      this.cleaningQueue.set(roomNum, {
        room: roomNum,
        dirtySinceMin: eventMin,
        deadlineMin,
        reason: "checkout",
        cooldownUntilMs: 0,
      });
    }

    this.logger.info("CHECKOUT", "Guest checked out; room queued for cleaning", {
      guest: guestName,
      bookingId,
      room: roomNum,
      deadline: formatMinutesToHotelTime(deadlineMin),
    });
  }

  async tryAssignBooking(bookingId, { forceRefresh = false } = {}) {
    const [bookings, rooms] = await Promise.all([
      this.getBookingsCached({ force: forceRefresh }),
      this.getRoomsCached({ force: forceRefresh }),
    ]);

    const booking = bookings.find(b => String(b.booking_id) === String(bookingId));
    if (!booking) {
      this.logger.warn("ASSIGN", "Booking not found for arrival", { bookingId });
      return false;
    }

    if (booking.status === "cancelled") {
      this.pendingAssignments.delete(String(bookingId));
      return true;
    }

    const existingRoom = findCurrentRoomForBooking(booking, rooms);
    const override = this.bookingOverrides.get(String(bookingId)) || null;
    const constraints = parseBookingConstraints(booking, { override, rooms });

    if (existingRoom && roomSatisfiesHardConstraints(existingRoom, constraints, { maxAllowedFloor: this.maxAllowedFloor })) {
      this.logger.info("ASSIGN_SKIP", "Guest already assigned to suitable room; not moving", {
        guest: booking.guest,
        bookingId,
        room: existingRoom.room,
      });
      this.pendingAssignments.delete(String(bookingId));
      return true;
    }

    const blockedRooms = this.getBlockedRooms(rooms);
    const { selected } = selectBestRoom({
      booking,
      rooms,
      allBookings: bookings,
      blockedRooms,
      bookingOverrides: this.bookingOverrides,
      maxAllowedFloor: this.maxAllowedFloor,
    });

    if (!selected) {
      this.pendingAssignments.add(String(bookingId));
      this.logger.warn("ASSIGN_WAITING", "No free clean suitable room currently available; queued for retry", {
        guest: booking.guest,
        bookingId,
        requiredTier: tierToName(constraints.requiredTier),
        stepFree: constraints.stepFree,
      });
      return false;
    }

    try {
      await this.api.assignRoom(booking.booking_id, selected.room);
      this.stats.roomsAssigned += 1;
      this.pendingAssignments.delete(String(bookingId));
      this.recentAssignments.set(Number(selected.room), {
        bookingId: String(booking.booking_id),
        assignedAtMs: this.nowImpl(),
      });
      // Update local rooms snapshot immediately to prevent same-tick double assignment
      const roomEntry = rooms.find(r => Number(r.room) === Number(selected.room));
      if (roomEntry) roomEntry.occupied_by = booking.booking_id;
      booking.room = Number(selected.room);
      booking.status = "in_house";

      this.logger.info("ASSIGNED", "Assigned guest to room", {
        guest: booking.guest,
        bookingId: booking.booking_id,
        room: selected.room,
        floor: selected.floor,
        tier: tierToName(getActualRoomTier(selected)),
        stepFree: constraints.stepFree,
      });
      return true;
    } catch (err) {
      if (err instanceof HotelApiError && !err.retryable) {
        const msg = err.message.toLowerCase();
        if (msg.includes("already assigned") || msg.includes("already checked in")) {
          this.pendingAssignments.delete(String(bookingId));
          this.invalidateCaches({ bookings: true, rooms: true });
          return true;
        }
        // Room race condition (e.g. dirty or occupied on server); refresh and retry next tick
        this.invalidateCaches({ rooms: true, bookings: true });
        this.pendingAssignments.add(String(bookingId));
        this.logger.warn("ASSIGN_REJECTED", "Server rejected room assignment; will refresh and retry", {
          guest: booking.guest,
          bookingId,
          room: selected.room,
          error: err.message,
        });
        return false;
      }

      this.pendingAssignments.add(String(bookingId));
      throw err;
    }
  }

  async processPendingAssignments(latestRooms = null) {
    if (!this.pendingAssignments.size) return;

    const rooms = latestRooms || (await this.getRoomsCached());
    const hasAnyCleanFreeRoom = (rooms || []).some(
      r => (r.occupied_by === null || r.occupied_by === undefined || r.occupied_by === "") && r.clean === true && r.cleaner_inside !== true
    );
    if (!hasAnyCleanFreeRoom) return;

    for (const bookingId of [...this.pendingAssignments]) {
      try {
        await this.tryAssignBooking(bookingId, { forceRefresh: false });
      } catch (err) {
        this.stats.errors += 1;
        this.logger.error("ASSIGN_RETRY_ERROR", "Temporary error retrying assignment", {
          bookingId,
          error: err.message,
        });
      }
    }
  }

  async handleMessageEvent(event) {
    const data = event?.data || {};
    const messageId = data.message_id ?? event?.message_id;
    if (!messageId) {
      this.logger.warn("MESSAGE", "message.received event missing message_id", { event });
      return;
    }

    const messageIdStr = String(messageId);
    if (this.repliedMessageIds.has(messageIdStr) || data.replied === true) {
      return;
    }

    const text = String(data.text ?? data.message ?? data.body ?? "");
    const bookingId = data.booking_id ? String(data.booking_id) : null;
    const classification = classifyMessage(text);
    const receivedMin = parseHotelTimeToMinutes(event?.occurred_at ?? event?.hotel_time) ?? this.currentHotelMin ?? 0;
    const deadlineMin = receivedMin + (classification.safety ? SAFETY_REPLY_DEADLINE_MIN : NORMAL_REPLY_DEADLINE_MIN);

    // Record any stay constraint updates mentioned in message before room arrival
    if (bookingId && (classification.mentionsStepFree || classification.mentionsExtraGuest)) {
      const existing = this.bookingOverrides.get(bookingId) || {};
      this.bookingOverrides.set(bookingId, {
        ...existing,
        ...(classification.mentionsStepFree ? { stepFree: true } : {}),
        ...(classification.mentionsExtraGuest ? { minTier: 2 } : {}),
      });
    }

    let bookings = [];
    let booking = null;
    if (bookingId || data.guest) {
      try {
        bookings = await this.getBookingsCached();
        booking = bookingId
          ? bookings.find(b => String(b.booking_id) === bookingId)
          : bookings.find(b => String(b.guest).toLowerCase() === String(data.guest).toLowerCase());
      } catch (err) {
        this.logger.warn("MESSAGE_BOOKING_LOOKUP", "Could not look up booking for message; proceeding with reply", {
          messageId: messageIdStr,
          bookingId,
          error: err.message,
        });
      }
    }

    // Resolve room for repair queue if a room_problem was detected
    if (classification.broken) {
      await this.queueRepairFromMessage({
        data,
        booking,
        classification,
        receivedMin,
      });
    }

    const replyText = composeReply(classification, booking);

    await this.sendReplyOnce({
      messageId: messageIdStr,
      originalMessageId: messageId,
      replyText,
      classification,
      guest: booking?.guest ?? data.guest ?? null,
      room: data.room ?? booking?.room ?? classification.mentionedRoom ?? null,
      deadlineMin,
    });
  }

  async sendReplyOnce({ messageId, originalMessageId, replyText, classification, guest, room, deadlineMin }) {
    if (this.repliedMessageIds.has(messageId)) return true;

    try {
      await this.api.sendReply({
        message_id: originalMessageId,
        text: replyText,
        topics: classification.topics,
        escalate: classification.escalate,
      });
      this.repliedMessageIds.add(messageId);
      this.pendingReplies.delete(messageId);
      this.stats.repliesSent += 1;

      this.logger.info("REPLIED", "Sent guest reply", {
        messageId,
        guest,
        room,
        topics: classification.topics.join(","),
        escalate: classification.escalate,
        deadline: formatMinutesToHotelTime(deadlineMin),
      });
      return true;
    } catch (err) {
      if (err instanceof HotelApiError && !err.retryable) {
        const msg = err.message.toLowerCase();
        if (
          err.status === 409 ||
          msg.includes("already has a reply") ||
          msg.includes("already replied") ||
          msg.includes("duplicate")
        ) {
          this.repliedMessageIds.add(messageId);
          this.pendingReplies.delete(messageId);
          this.logger.info("REPLY_ALREADY_SENT", "Message was already replied on server", { messageId });
          return true;
        }

        // Other non-retryable 4xx (e.g. 400/404): drop from retry queue so we never spin-loop
        this.pendingReplies.delete(messageId);
        this.stats.errors += 1;
        this.logger.error("REPLY_REJECTED", "Server rejected reply permanently; will not retry", {
          messageId,
          guest,
          status: err.status,
          error: err.message,
        });
        return false;
      }

      // Queue for retry if transient failure
      this.pendingReplies.set(messageId, {
        messageId,
        originalMessageId,
        replyText,
        classification,
        guest,
        room,
        deadlineMin,
      });
      this.stats.errors += 1;
      this.logger.error("REPLY_FAILED", "Failed sending reply; queued for retry", {
        messageId,
        guest,
        topics: classification.topics.join(","),
        deadline: formatMinutesToHotelTime(deadlineMin),
        error: err.message,
      });
      return false;
    }
  }

  async processPendingReplies() {
    if (!this.pendingReplies.size) return;
    for (const item of [...this.pendingReplies.values()]) {
      await this.sendReplyOnce(item);
    }
  }

  async queueRepairFromMessage({ data, booking, classification, receivedMin }) {
    let roomNum =
      data.room !== undefined && data.room !== null
        ? Number(data.room)
        : booking?.room !== undefined && booking?.room !== null
        ? Number(booking.room)
        : classification.mentionedRoom;

    if (!Number.isFinite(roomNum) && booking?.booking_id) {
      const rooms = await this.getRoomsCached();
      const found = rooms.find(r => String(r.occupied_by) === String(booking.booking_id));
      if (found) roomNum = Number(found.room);
    }

    if (!Number.isFinite(roomNum)) {
      this.logger.warn("REPAIR_NO_ROOM", "Message reported room problem but no room number could be resolved", {
        bookingId: booking?.booking_id ?? data.booking_id,
        guest: booking?.guest ?? data.guest,
      });
      return;
    }

    // Avoid duplicate repair requests for a room already queued or currently under repair
    if (this.repairQueue.has(roomNum) || (this.activeRepair && Number(this.activeRepair.room) === roomNum)) {
      this.logger.info("REPAIR_DEDUP", "Repair already queued or active for room", { room: roomNum });
      return;
    }

    const startDeadlineMin = receivedMin + REPAIR_START_DEADLINE_MIN;
    this.repairQueue.set(roomNum, {
      room: roomNum,
      bookingId: booking?.booking_id ? String(booking.booking_id) : data.booking_id ? String(data.booking_id) : null,
      guest: booking?.guest ?? data.guest ?? null,
      reportedAtMin: receivedMin,
      startDeadlineMin,
      reason: "guest_message",
      occupiedRejected: false,
      cooldownUntilMs: 0,
    });

    this.logger.info("REPAIR_QUEUED", "Queued room for maintenance repair", {
      room: roomNum,
      guest: booking?.guest ?? data.guest,
      startDeadline: formatMinutesToHotelTime(startDeadlineMin),
    });
  }

  /**
   * Prioritize dirty rooms by:
   * 1. Unassigned arrived guests waiting right now
   * 2. Constrained expected arrivals (e.g. step-free family room 105)
   * 3. Earliest checkout cleaning deadline (4 hotel hours)
   */
  prioritizeCleaningRooms(rooms, bookings) {
    const waitingBookings = [...this.pendingAssignments]
      .map(id => bookings.find(b => String(b.booking_id) === id))
      .filter(Boolean);

    const expectedBookings = bookings.filter(b => b.status === "expected" && b.room == null);

    const scored = [];
    const now = this.nowImpl();

    for (const entry of this.cleaningQueue.values()) {
      if (entry.cooldownUntilMs > now) continue;
      const roomObj = rooms.find(r => Number(r.room) === Number(entry.room));
      if (!roomObj) continue;

      const isOccupied = roomObj.occupied_by !== null && roomObj.occupied_by !== undefined && roomObj.occupied_by !== "";
      if (isOccupied || roomObj.clean === true || roomObj.cleaner_inside === true) {
        continue;
      }

      let priorityBucket = 3;
      let tieBreaker = entry.deadlineMin;

      // Bucket 1: needed right now by an arrived waiting guest
      for (const wb of waitingBookings) {
        const override = this.bookingOverrides.get(String(wb.booking_id)) || null;
        const c = parseBookingConstraints(wb, { override, rooms });
        if (roomSatisfiesHardConstraints(roomObj, c, { maxAllowedFloor: this.maxAllowedFloor })) {
          priorityBucket = 1;
          break;
        }
      }

      // Bucket 2: needed by an upcoming constrained expected arrival (especially step-free)
      if (priorityBucket > 2) {
        for (const eb of expectedBookings) {
          const override = this.bookingOverrides.get(String(eb.booking_id)) || null;
          const c = parseBookingConstraints(eb, { override, rooms });
          if (c.stepFree && Number(roomObj.floor) === 1 && getActualRoomTier(roomObj) >= c.requiredTier) {
            priorityBucket = 2;
            const eta = parseHotelTimeToMinutes(eb.arrival_time);
            if (eta !== null) tieBreaker = Math.min(tieBreaker, eta);
          }
        }
      }

      scored.push({ entry, roomObj, priorityBucket, tieBreaker });
    }

    scored.sort(
      (a, b) =>
        a.priorityBucket - b.priorityBucket ||
        a.entry.deadlineMin - b.entry.deadlineMin ||
        a.tieBreaker - b.tieBreaker ||
        a.entry.room - b.entry.room
    );

    return scored;
  }

  async processCleaning(rooms) {
    if (!this.cleaningQueue.size) return;

    const now = this.nowImpl();
    const busyRooms = new Set(
      (rooms || []).filter(r => r.cleaner_inside === true).map(r => Number(r.room))
    );
    for (const [roomNum, job] of this.justStartedCleaning.entries()) {
      if (now - job.startedAtMs < 6000) {
        busyRooms.add(Number(roomNum));
      }
    }

    const availableCleaners = MAX_CLEANERS - busyRooms.size;
    if (availableCleaners <= 0) return;

    let bookings = [];
    try {
      bookings = await this.getBookingsCached();
    } catch {
      bookings = this.bookingsCache.bookings || [];
    }

    const candidates = this.prioritizeCleaningRooms(rooms, bookings);
    let startedCount = 0;

    for (const { entry, roomObj } of candidates) {
      if (startedCount >= availableCleaners) break;

      // Final safety check: NEVER clean occupied rooms
      if (roomObj.occupied_by !== null && roomObj.occupied_by !== undefined && roomObj.occupied_by !== "") {
        this.cleaningQueue.delete(entry.room);
        continue;
      }

      try {
        await this.api.startCleaning(entry.room);
        const startedMin = this.currentHotelMin ?? entry.dirtySinceMin;
        this.justStartedCleaning.set(entry.room, {
          room: entry.room,
          startedAtMs: this.nowImpl(),
          startedMin,
          expectedEndMin: startedMin + CLEANING_DURATION_MIN,
        });
        this.cleaningQueue.delete(entry.room);
        roomObj.cleaner_inside = true;
        startedCount += 1;
        this.stats.cleaningsStarted += 1;

        this.logger.info("CLEANING_STARTED", "Cleaner dispatched to room", {
          room: entry.room,
          deadline: formatMinutesToHotelTime(entry.deadlineMin),
          expectedFinish: formatMinutesToHotelTime(startedMin + CLEANING_DURATION_MIN),
        });
      } catch (err) {
        if (err instanceof HotelApiError && !err.retryable) {
          const msg = err.message.toLowerCase();
          if (
            msg.includes("busy") ||
            (msg.includes("cleaner") && /(?:all|none|max|limit|available|active|capacity|unavailable|no\s+cleaner|occupied|two|2)/.test(msg))
          ) {
            this.logger.info("CLEANING_WAITING", "All cleaners busy per API status", {
              room: entry.room,
              error: err.message,
            });
            break;
          }
          if (msg.includes("already clean") || msg.includes("is clean") || msg.includes("already cleaning") || msg.includes("cleaner inside")) {
            this.cleaningQueue.delete(entry.room);
            continue;
          }
          if (msg.includes("occupied") || msg.includes("guest")) {
            this.logger.warn("CLEANING_ABORTED", "Refused to clean occupied room", { room: entry.room });
            this.cleaningQueue.delete(entry.room);
            continue;
          }
        }

        entry.cooldownUntilMs = this.nowImpl() + 3000;
        this.stats.errors += 1;
        this.logger.error("CLEANING_ERROR", "Failed starting cleaning; will retry", {
          room: entry.room,
          deadline: formatMinutesToHotelTime(entry.deadlineMin),
          error: err.message,
        });
      }
    }
  }

  async processRepairs() {
    if (!this.repairQueue.size) return;

    const rooms = await this.getRoomsCached();
    if (this.isRepairActiveInMemoryOrRooms(rooms)) {
      return;
    }

    const now = this.nowImpl();
    const candidates = [...this.repairQueue.values()]
      .filter(item => item.cooldownUntilMs <= now)
      .sort((a, b) => {
        const roomA = rooms.find(r => Number(r.room) === Number(a.room));
        const roomB = rooms.find(r => Number(r.room) === Number(b.room));
        const restrictedA = this.maxAllowedFloor !== null && roomA && Number(roomA.floor) > this.maxAllowedFloor ? 1 : 0;
        const restrictedB = this.maxAllowedFloor !== null && roomB && Number(roomB.floor) > this.maxAllowedFloor ? 1 : 0;
        return restrictedA - restrictedB || a.startDeadlineMin - b.startDeadlineMin || a.room - b.room;
      });

    if (!candidates.length) return;

    let bookings = [];
    try {
      bookings = await this.getBookingsCached();
    } catch {
      bookings = this.bookingsCache.bookings || [];
    }

    for (const item of candidates) {
      const roomObj = rooms.find(r => Number(r.room) === Number(item.room));
      if (!roomObj) continue;

      const isOccupied = roomObj.occupied_by !== null && roomObj.occupied_by !== undefined && roomObj.occupied_by !== "";

      // If a previous attempt was explicitly rejected by the API because the room was occupied:
      if (isOccupied && item.occupiedRejected) {
        const occupantBooking = bookings.find(b => String(b.booking_id) === String(roomObj.occupied_by));
        const checkoutMin = parseHotelTimeToMinutes(occupantBooking?.checkout_due);
        const remainingToDeadline =
          this.currentHotelMin !== null ? minutesUntil(this.currentHotelMin, item.startDeadlineMin) : null;

        // Avoid moving guest if checkout is imminent and comfortably before repair start deadline
        if (
          checkoutMin !== null &&
          this.currentHotelMin !== null &&
          minutesUntil(this.currentHotelMin, checkoutMin) <= 25 &&
          minutesUntil(checkoutMin, item.startDeadlineMin) >= 15
        ) {
          this.logger.info("REPAIR_WAITING_CHECKOUT", "Waiting for imminent guest checkout instead of relocating", {
            room: item.room,
            guest: occupantBooking?.guest,
            checkoutDue: occupantBooking?.checkout_due,
            startDeadline: formatMinutesToHotelTime(item.startDeadlineMin),
          });
          item.cooldownUntilMs = now + 2000;
          continue;
        }

        // Otherwise relocate the guest only if we must vacate to meet the repair deadline
        if (remainingToDeadline === null || remainingToDeadline <= 45 || checkoutMin === null) {
          const relocated = await this.relocateGuestForRepair(occupantBooking, roomObj, rooms, bookings);
          if (!relocated) {
            item.cooldownUntilMs = now + 3000;
            continue;
          }
        } else {
          item.cooldownUntilMs = now + 2000;
          continue;
        }
      }

      try {
        await this.api.startRepair(item.room);
        const startedMin = this.currentHotelMin ?? item.reportedAtMin;
        this.activeRepair = {
          room: item.room,
          startedMin,
          expectedEndMin: startedMin + REPAIR_DURATION_MIN,
          startedAtMs: this.nowImpl(),
        };
        this.repairQueue.delete(item.room);
        this.stats.repairsStarted += 1;

        this.logger.info("REPAIR_STARTED", "Maintenance repair started", {
          room: item.room,
          guest: item.guest,
          occupied: isOccupied,
          startDeadline: formatMinutesToHotelTime(item.startDeadlineMin),
          expectedFinish: formatMinutesToHotelTime(startedMin + REPAIR_DURATION_MIN),
        });
        return; // Only 1 repair person
      } catch (err) {
        if (err instanceof HotelApiError && !err.retryable) {
          const msg = err.message.toLowerCase();

          // API rejected repair because the room is occupied
          if (msg.includes("occupied") || msg.includes("guest") || msg.includes("vacate") || msg.includes("empty")) {
            item.occupiedRejected = true;
            item.cooldownUntilMs = 0;
            this.logger.warn("REPAIR_OCCUPIED_REJECTED", "API refused repair while room occupied; evaluating checkout vs move", {
              room: item.room,
              guest: item.guest,
              startDeadline: formatMinutesToHotelTime(item.startDeadlineMin),
              error: err.message,
            });
            continue;
          }

          // API says repair person is currently busy
          if (msg.includes("busy") || msg.includes("progress") || msg.includes("already repairing") || msg.includes("one repair")) {
            item.cooldownUntilMs = this.nowImpl() + 3000;
            this.logger.info("REPAIR_BUSY", "Repair person busy per API status", {
              room: item.room,
              error: err.message,
            });
            return;
          }

          if (msg.includes("already repaired") || msg.includes("no repair")) {
            this.repairQueue.delete(item.room);
            continue;
          }
        }

        item.cooldownUntilMs = this.nowImpl() + 3000;
        this.stats.errors += 1;
        this.logger.error("REPAIR_ERROR", "Failed starting repair; will retry", {
          room: item.room,
          startDeadline: formatMinutesToHotelTime(item.startDeadlineMin),
          error: err.message,
        });
      }
    }
  }

  async relocateGuestForRepair(occupantBooking, currentRoom, rooms, bookings) {
    if (!occupantBooking) return false;
    const blockedRooms = this.getBlockedRooms(rooms);
    blockedRooms.add(Number(currentRoom.room));

    const { selected } = selectBestRoom({
      booking: occupantBooking,
      rooms,
      allBookings: bookings,
      blockedRooms,
      bookingOverrides: this.bookingOverrides,
      maxAllowedFloor: this.maxAllowedFloor,
    });

    if (!selected) {
      this.logger.warn("REPAIR_RELOCATE_UNAVAILABLE", "No suitable clean free room available to relocate guest for repair", {
        room: currentRoom.room,
        bookingId: occupantBooking.booking_id,
        guest: occupantBooking.guest,
      });
      return false;
    }

    try {
      await this.api.assignRoom(occupantBooking.booking_id, selected.room);
      this.stats.roomsAssigned += 1;
      currentRoom.occupied_by = null;
      const targetRoom = rooms.find(r => Number(r.room) === Number(selected.room));
      if (targetRoom) targetRoom.occupied_by = occupantBooking.booking_id;
      occupantBooking.room = Number(selected.room);
      this.recentAssignments.set(Number(selected.room), {
        bookingId: String(occupantBooking.booking_id),
        assignedAtMs: this.nowImpl(),
      });

      this.logger.info("RELOCATED_FOR_REPAIR", "Moved guest to vacate room required for maintenance", {
        guest: occupantBooking.guest,
        bookingId: occupantBooking.booking_id,
        fromRoom: currentRoom.room,
        toRoom: selected.room,
      });
      return true;
    } catch (err) {
      this.stats.errors += 1;
      this.logger.error("REPAIR_RELOCATE_FAILED", "Failed relocating guest for repair", {
        bookingId: occupantBooking.booking_id,
        fromRoom: currentRoom.room,
        toRoom: selected.room,
        error: err.message,
      });
      return false;
    }
  }

  emitDeadlineAlerts() {
    if (this.currentHotelMin === null) return;

    const shouldLog = key => {
      const prev = this.lastAlertHotelMin.get(key);
      if (prev !== undefined && elapsedHotelMinutes(prev, this.currentHotelMin) < 15) {
        return false;
      }
      this.lastAlertHotelMin.set(key, this.currentHotelMin);
      return true;
    };

    for (const item of this.cleaningQueue.values()) {
      const rem = minutesUntil(this.currentHotelMin, item.deadlineMin);
      if (rem !== null && rem <= 45 && shouldLog(`clean:${item.room}`)) {
        this.logger.warn("CLEANING_DEADLINE", "Room cleaning deadline approaching/overdue", {
          room: item.room,
          deadline: formatMinutesToHotelTime(item.deadlineMin),
          remainingMin: rem,
        });
      }
    }

    for (const item of this.repairQueue.values()) {
      const rem = minutesUntil(this.currentHotelMin, item.startDeadlineMin);
      if (rem !== null && rem <= 30 && shouldLog(`repair:${item.room}`)) {
        this.logger.warn("REPAIR_DEADLINE", "Room repair start deadline approaching/overdue", {
          room: item.room,
          guest: item.guest,
          startDeadline: formatMinutesToHotelTime(item.startDeadlineMin),
          remainingMin: rem,
        });
      }
    }

    for (const notice of this.notices.values()) {
      if (notice.resolved || notice.deadlineMin === null) continue;
      const rem = minutesUntil(this.currentHotelMin, notice.deadlineMin);
      if (rem !== null && rem <= 30 && shouldLog(`notice:${notice.eventId}`)) {
        this.logger.warn("NOTICE_DEADLINE", "Hotel notice deadline approaching", {
          eventId: notice.eventId,
          deadline: notice.deadlineFormatted,
          remainingMin: rem,
        });
      }
    }
  }
}
