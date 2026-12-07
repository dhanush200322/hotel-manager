/**
 * Rate-limited, retry-capable Hotel Management API client.
 * Uses native fetch, Bearer token auth from HOTEL_KEY, and strictly enforces <= 5 req/sec.
 */

export class HotelApiError extends Error {
  constructor(message, { status = 0, method = "GET", path = "", data = null, retryable = false } = {}) {
    super(message);
    this.name = "HotelApiError";
    this.status = status;
    this.method = method;
    this.path = path;
    this.data = data;
    this.retryable = retryable;
  }
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function normalizeRoomValue(room) {
  if (typeof room === "number" && Number.isFinite(room)) return room;
  const str = String(room ?? "").trim();
  if (/^\d+$/.test(str)) return Number(str);
  return str;
}

export function extractArray(data, key) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.[key])) return data[key];
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

export class HotelApiClient {
  constructor({
    baseUrl,
    apiKey,
    fetchImpl = globalThis.fetch,
    sleepImpl = defaultSleep,
    nowImpl = () => Date.now(),
    maxRequestsPerWindow = 4,
    windowMs = 1050,
    requestTimeoutMs = 10_000,
    maxRetries = 3,
    baseBackoffMs = 400,
    logger = null,
  } = {}) {
    if (!baseUrl) throw new Error("Missing HOTEL_API base URL");
    if (!apiKey) throw new Error("Missing HOTEL_KEY in environment");
    if (typeof fetchImpl !== "function") throw new Error("fetch implementation is required");

    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.apiKey = String(apiKey);
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.nowImpl = nowImpl;
    this.maxRequestsPerWindow = maxRequestsPerWindow;
    this.windowMs = windowMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxRetries = maxRetries;
    this.baseBackoffMs = baseBackoffMs;
    this.logger = logger;

    this.requestTimestamps = [];
    this.rateLimitChain = Promise.resolve();
    this.onHotelTime = null;
  }

  /**
   * Serialize rate-limit slot acquisition so concurrent callers never exceed maxRequestsPerWindow.
   */
  acquireRateLimitSlot() {
    const waitTurn = this.rateLimitChain.then(async () => {
      while (true) {
        const now = this.nowImpl();
        const cutoff = now - this.windowMs;
        while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] <= cutoff) {
          this.requestTimestamps.shift();
        }

        if (this.requestTimestamps.length < this.maxRequestsPerWindow) {
          this.requestTimestamps.push(now);
          return;
        }

        const waitMs = Math.max(10, this.requestTimestamps[0] + this.windowMs - now + 5);
        await this.sleepImpl(waitMs);
      }
    });

    // Keep chain alive even if something upstream ever rejects
    this.rateLimitChain = waitTurn.catch(() => {});
    return waitTurn;
  }

  isRetryableStatus(status) {
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
  }

  parseRetryAfterMs(response) {
    const header = response?.headers?.get?.("retry-after");
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 15_000);
    }
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, Math.min(dateMs - this.nowImpl(), 15_000));
    }
    return null;
  }

  async request(path, method = "GET", body = undefined, { retries = this.maxRetries } = {}) {
    const url = `${this.baseUrl}${path}`;
    let lastError = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      await this.acquireRateLimitSlot();

      const headers = {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      };

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), this.requestTimeoutMs);

      let response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          signal: controller.signal,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (networkErr) {
        clearTimeout(timeoutHandle);
        const isAbort = networkErr?.name === "AbortError";
        lastError = new HotelApiError(
          `${method} ${path} network failure: ${isAbort ? "request timeout" : networkErr.message}`,
          { status: 0, method, path, retryable: true }
        );

        if (attempt < retries) {
          const delayMs = this.computeBackoffMs(attempt);
          this.logger?.warn("API_RETRY", `Retrying ${method} ${path} after network error`, {
            attempt: attempt + 1,
            delayMs,
            error: lastError.message,
          });
          await this.sleepImpl(delayMs);
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timeoutHandle);
      }

      const rawText = await response.text().catch(() => "");
      let data = {};
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = { raw: rawText };
        }
      }

      if (data && typeof data === "object" && data.hotel_time && typeof this.onHotelTime === "function") {
        this.onHotelTime(data.hotel_time);
      }

      if (response.ok) {
        return data;
      }

      const retryable = this.isRetryableStatus(response.status);
      const errDetail = data?.error || data?.message || rawText || response.statusText || "HTTP error";
      lastError = new HotelApiError(
        `${method} ${path}: ${response.status} ${typeof errDetail === "string" ? errDetail : JSON.stringify(errDetail)}`,
        { status: response.status, method, path, data, retryable }
      );

      if (retryable && attempt < retries) {
        const retryAfterMs = this.parseRetryAfterMs(response);
        const delayMs = retryAfterMs ?? this.computeBackoffMs(attempt);
        this.logger?.warn("API_RETRY", `Temporary error on ${method} ${path}, retrying`, {
          status: response.status,
          attempt: attempt + 1,
          delayMs,
          error: typeof errDetail === "string" ? errDetail : JSON.stringify(errDetail),
        });
        await this.sleepImpl(delayMs);
        continue;
      }

      throw lastError;
    }

    throw lastError;
  }

  computeBackoffMs(attempt) {
    const exp = this.baseBackoffMs * (2 ** attempt);
    const jitter = Math.floor(Math.random() * 150);
    return Math.min(exp + jitter, 8000);
  }

  async getStatus() {
    return this.request("/status", "GET");
  }

  async getRooms() {
    const data = await this.request("/rooms", "GET");
    return {
      rooms: extractArray(data, "rooms"),
      hotelTime: data?.hotel_time ?? null,
      raw: data,
    };
  }

  async getBookingsPage(page = 1) {
    return this.request(`/bookings?page=${encodeURIComponent(page)}`, "GET");
  }

  async getAllBookings() {
    const first = await this.getBookingsPage(1);
    const collected = [...extractArray(first, "bookings")];
    const totalPages = Number(first?.pages ?? first?.total_pages ?? 1);
    let latestHotelTime = first?.hotel_time ?? null;

    if (Number.isFinite(totalPages) && totalPages > 1) {
      for (let page = 2; page <= totalPages; page++) {
        const pageData = await this.getBookingsPage(page);
        if (pageData?.hotel_time) latestHotelTime = pageData.hotel_time;
        collected.push(...extractArray(pageData, "bookings"));
      }
    }

    // Deduplicate by booking_id in case pagination shifts between requests
    const byId = new Map();
    const noId = [];
    for (const b of collected) {
      if (b?.booking_id !== undefined && b?.booking_id !== null) {
        byId.set(String(b.booking_id), b);
      } else {
        noId.push(b);
      }
    }

    return {
      bookings: [...byId.values(), ...noId],
      hotelTime: latestHotelTime,
      reportTime: first?.report_time ?? null,
    };
  }

  async getEvents(after = 0) {
    const data = await this.request(`/events?after=${encodeURIComponent(after)}`, "GET");
    return {
      events: extractArray(data, "events"),
      next: data?.next ?? null,
      hotelTime: data?.hotel_time ?? null,
      raw: data,
    };
  }

  async assignRoom(bookingId, room) {
    return this.request("/assign", "POST", {
      booking_id: bookingId,
      room: normalizeRoomValue(room),
    });
  }

  async startCleaning(room) {
    return this.request("/clean", "POST", {
      room: normalizeRoomValue(room),
    });
  }

  async startRepair(room) {
    return this.request("/repair", "POST", {
      room: normalizeRoomValue(room),
    });
  }

  async sendReply({ message_id, text, topics, escalate }) {
    return this.request("/reply", "POST", {
      message_id,
      text,
      topics,
      escalate: Boolean(escalate),
    });
  }
}
