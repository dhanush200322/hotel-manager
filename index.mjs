import "dotenv/config";
import { HotelApiClient } from "./src/apiClient.mjs";
import { HotelManager } from "./src/hotelManager.mjs";
import { HotelLogger } from "./src/logger.mjs";

const DEFAULT_HOTEL_API = "https://ai-interview.azzurrohotels.com:3007/api/hotel/v1";

const hotelApi = (process.env.HOTEL_API || DEFAULT_HOTEL_API).trim();
const hotelKey = (process.env.HOTEL_KEY || "").trim();

if (!hotelKey) {
  console.error("Missing HOTEL_KEY in .env");
  process.exit(1);
}

const logger = new HotelLogger({
  secretValues: [hotelKey],
});

const api = new HotelApiClient({
  baseUrl: hotelApi,
  apiKey: hotelKey,
  logger,
});

const manager = new HotelManager({
  api,
  logger,
  pollIntervalMs: 1000,
});

let shuttingDown = false;
function handleSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.warn("SHUTDOWN", `Received ${signal}, stopping after current cycle`, manager.stats);
  manager.requestStop();
}

process.on("SIGINT", () => handleSignal("SIGINT"));
process.on("SIGTERM", () => handleSignal("SIGTERM"));

logger.info("BOOT", "Starting Hotel Autonomous Manager", {
  apiBaseUrl: hotelApi,
});

manager
  .runUntilFinished()
  .then(stats => {
    logger.info("EXIT", "Hotel Autonomous Manager exited cleanly", stats);
  })
  .catch(error => {
    logger.error("FATAL", "Fatal startup/runtime error", {
      error: error?.message || String(error),
    });
    process.exit(1);
  });
