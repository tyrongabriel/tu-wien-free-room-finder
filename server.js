import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TISS_BASE = "https://tiss.tuwien.ac.at/events";
const HOST = "127.0.0.1";
const PORT = Number.parseInt(process.env.PORT || "3000", 10);
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PUBLIC_DIR = fileURLToPath(new URL("./public/", import.meta.url));
const DEFAULT_REQUEST_INTERVAL_MS = 200;
const RATE_LIMIT_FALLBACK_MS = 60_000;
let nextRequestAt = 0;
let rateLimitedUntil = 0;

const VIENNA_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Vienna",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

class TissUpstreamError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "TissUpstreamError";
    this.code = "TISS_UPSTREAM";
    this.status = options.status ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.rateLimited = options.rateLimited ?? false;
    this.retryable = options.retryable ?? true;
  }
}

class InvalidBuildingError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidBuildingError";
    this.code = "INVALID_BUILDING";
  }
}

class InvalidRangeError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidRangeError";
    this.code = "INVALID_RANGE";
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeEntities(value) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  return String(value).replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
    (entity, code) => {
      const lower = code.toLowerCase();
      if (lower.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
      }
      if (lower.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
      }
      return named[lower] ?? entity;
    },
  );
}

function cleanText(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function getAttr(tag, name) {
  const match = new RegExp(
    `(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    "i",
  ).exec(tag);
  return match ? (match[1] ?? match[2]) : null;
}

function stripCdata(value) {
  const match = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(value);
  return match ? match[1] : value;
}

function isLoading(html) {
  return /<title>\s*Loading\.\.\.\s*<\/title>/i.test(html);
}

function buildUrl(baseUrl, requestPath, query = {}) {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const relative = requestPath.startsWith("/events/")
    ? requestPath.slice("/events/".length)
    : requestPath.replace(/^\/+/, "");
  const url = new URL(relative, base);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function splitSetCookie(header) {
  return header.split(/,(?=\s*[^;,=\s]+=[^;,]+)/);
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  set(name, value) {
    this.cookies.set(name, value);
  }

  setFromHeaders(headers) {
    let lines = [];
    if (headers && typeof headers.getSetCookie === "function") {
      lines = headers.getSetCookie();
    } else if (headers && typeof headers.get === "function") {
      const combined = headers.get("set-cookie");
      if (combined) {
        lines = splitSetCookie(combined);
      }
    }

    for (const line of lines) {
      const pair = line.split(";", 1)[0];
      const separator = pair.indexOf("=");
      if (separator > 0) {
        this.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
      }
    }
  }

  header() {
    return [...this.cookies]
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

function configuredRequestInterval() {
  const configured = Number.parseInt(
    process.env.TISS_REQUEST_INTERVAL_MS || String(DEFAULT_REQUEST_INTERVAL_MS),
    10,
  );
  return Math.min(
    5000,
    Math.max(
      0,
      Number.isFinite(configured) ? configured : DEFAULT_REQUEST_INTERVAL_MS,
    ),
  );
}

function parseRetryAfter(value) {
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? Math.max(0, timestamp - Date.now())
    : null;
}

function rateLimitError() {
  const retryAfterMs = Math.max(0, rateLimitedUntil - Date.now());
  return new TissUpstreamError(
    `TISS rate limit cooldown active; retry in ${Math.ceil(retryAfterMs / 1000)}s`,
    { status: 429, rateLimited: true, retryAfterMs },
  );
}

async function throttle(minIntervalMs) {
  if (Date.now() < rateLimitedUntil) {
    throw rateLimitError();
  }
  if (minIntervalMs <= 0) {
    return;
  }

  const now = Date.now();
  const wait = Math.max(0, nextRequestAt - now);
  nextRequestAt = Math.max(now, nextRequestAt) + minIntervalMs;
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  if (Date.now() < rateLimitedUntil) {
    throw rateLimitError();
  }
}

async function fetchWithRetry(url, options, fetchImpl, minIntervalMs = 0) {
  let lastError;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      await throttle(minIntervalMs);
      response = await fetchImpl(url.toString(), {
        ...options,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof TissUpstreamError && error.rateLimited) {
        throw error;
      }
      lastError = error;
      if (attempt === 0) {
        continue;
      }
      throw new TissUpstreamError(`TISS request failed: ${error.message}`, {
        cause: error,
      });
    }

    if (response.status === 429) {
      const retryAfterMs =
        parseRetryAfter(response.headers?.get?.("retry-after")) ??
        RATE_LIMIT_FALLBACK_MS;
      rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + retryAfterMs);
      try {
        await response.arrayBuffer();
      } catch {
        // Ignore a failed drain; the cooldown still applies.
      }
      throw new TissUpstreamError(
        `TISS rate limited the request (HTTP 429); pausing for ${Math.ceil(retryAfterMs / 1000)}s`,
        { status: 429, rateLimited: true, retryable: false, retryAfterMs },
      );
    }

    if (response.status >= 300 && response.status < 400) {
      throw new TissUpstreamError(`TISS redirected with HTTP ${response.status}`, {
        status: response.status,
        retryable: false,
      });
    }

    if (response.status >= 500) {
      if (attempt === 0) {
        try {
          await response.arrayBuffer();
        } catch {
          // Ignore a failed drain and retry the request.
        }
        continue;
      }
      throw new TissUpstreamError(`TISS returned HTTP ${response.status}`, {
        status: response.status,
      });
    }

    if (!response.ok) {
      throw new TissUpstreamError(`TISS returned HTTP ${response.status}`, {
        status: response.status,
        retryable: false,
      });
    }

    return response;
  }

  throw lastError;
}

class TissSession {
  constructor({
    fetchImpl = fetch,
    baseUrl = TISS_BASE,
    minIntervalMs = configuredRequestInterval(),
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl;
    this.minIntervalMs = minIntervalMs;
    this.jar = new CookieJar();
    this.dswid = String(1000 + Math.floor(Math.random() * 9000));
    this.dsrid = String(Math.floor(Math.random() * 999));
    this.viewState = null;
    this.jar.set(`dsrwid-${this.dsrid}`, this.dswid);
  }

  async rawGet(requestPath, query = {}, { sendCookies = true } = {}) {
    const url = buildUrl(this.baseUrl, requestPath, query);
    const headers = {
      "User-Agent": USER_AGENT,
      "Accept-Language": "de",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    };
    if (sendCookies) {
      const cookie = this.jar.header();
      if (cookie) {
        headers.Cookie = cookie;
      }
    }

    const response = await fetchWithRetry(
      url,
      { method: "GET", headers, redirect: "manual" },
      this.fetchImpl,
      this.minIntervalMs,
    );
    this.jar.setFromHeaders(response.headers);
    const text = await response.text();
    return { text, url: url.toString(), response };
  }

  async bootstrap(requestPath, query = {}) {
    await this.rawGet(requestPath, query, { sendCookies: false });
    const page = await this.rawGet(requestPath, {
      ...query,
      dswid: this.dswid,
      dsrid: this.dsrid,
    });

    if (isLoading(page.text)) {
      throw new TissUpstreamError("TISS session bootstrap returned the loading page");
    }

    const viewState = extractViewState(page.text);
    if (!viewState) {
      throw new TissUpstreamError("TISS page did not contain a ViewState");
    }

    this.viewState = viewState;
    return page;
  }

  async get(requestPath, query = {}) {
    const page = await this.rawGet(requestPath, {
      ...query,
      dswid: this.dswid,
      dsrid: this.dsrid,
    });

    if (isLoading(page.text)) {
      throw new TissUpstreamError("TISS returned the loading page");
    }

    const viewState = extractViewState(page.text);
    if (viewState) {
      this.viewState = viewState;
    }
    return page;
  }

  async postForm(requestPath, fields, referer) {
    const url = buildUrl(this.baseUrl, requestPath);
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) {
      body.set(name, value ?? "");
    }
    if (!body.has("jakarta.faces.ClientWindow")) {
      body.set("jakarta.faces.ClientWindow", this.dswid);
    }

    const headers = {
      "User-Agent": USER_AGENT,
      "Accept-Language": "de",
      Accept: "application/xml, text/xml, */*; q=0.01",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "Faces-Request": "partial/ajax",
      "X-Requested-With": "XMLHttpRequest",
      Origin: new URL(this.baseUrl).origin,
    };
    const cookie = this.jar.header();
    if (cookie) {
      headers.Cookie = cookie;
    }
    if (referer) {
      headers.Referer = referer;
    }

    const response = await fetchWithRetry(
      url,
      { method: "POST", headers, body: body.toString(), redirect: "manual" },
      this.fetchImpl,
      this.minIntervalMs,
    );
    this.jar.setFromHeaders(response.headers);
    const text = await response.text();
    const viewState = extractViewState(text);
    if (viewState) {
      this.viewState = viewState;
    }
    return { text, url: url.toString(), response };
  }
}

function createTissSession(options) {
  return new TissSession(options);
}

function extractViewState(htmlOrXml) {
  const inputPattern = /<input\b[^>]*>/gi;
  for (const match of htmlOrXml.matchAll(inputPattern)) {
    const tag = match[0];
    if (
      /\bname\s*=\s*["']jakarta\.faces\.ViewState["']/i.test(tag) ||
      /\bid\s*=\s*["'][^"']*jakarta\.faces\.ViewState["']/i.test(tag)
    ) {
      const value = getAttr(tag, "value");
      if (value !== null) {
        return decodeEntities(value);
      }
    }
  }

  const update =
    /<update\b[^>]*\bid\s*=\s*["'][^"']*jakarta\.faces\.ViewState[^"']*["'][^>]*>([\s\S]*?)<\/update>/i.exec(
      htmlOrXml,
    );
  if (update) {
    return decodeEntities(stripCdata(update[1]).trim());
  }
  return null;
}

function parseBuildingOptions(html) {
  const selectPattern = /<select\b[^>]*>[\s\S]*?<\/select>/gi;
  for (const match of html.matchAll(selectPattern)) {
    const block = match[0];
    const openTag = block.slice(0, block.indexOf(">") + 1);
    if (!openTag.includes("filterForm:roomFilter:selectBuildingLb")) {
      continue;
    }

    const buildings = [];
    const optionPattern = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
    for (const option of block.matchAll(optionPattern)) {
      const rawValue = getAttr(option[1], "value");
      if (rawValue === null || rawValue.trim() === "") {
        continue;
      }
      buildings.push({
        code: decodeEntities(rawValue.trim()),
        name: cleanText(option[2]),
      });
    }
    return buildings;
  }

  throw new TissUpstreamError("TISS building select was not found");
}

function extractRoomCode(href) {
  const match = /[?&]roomCode=([^&]*)/i.exec(href);
  if (!match) {
    return null;
  }
  const raw = match[1].replace(/\+/g, " ");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseRoomRows(xmlOrHtml) {
  const rooms = [];
  const seen = new Set();
  const rowPattern = /<tr\b[^>]*\bdata-ri\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>([\s\S]*?)<\/tr>/gi;
  let foundRow = false;

  for (const row of xmlOrHtml.matchAll(rowPattern)) {
    foundRow = true;
    const cells = Array.from(
      row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi),
      (cell) => cell[1],
    );
    if (cells.length < 8) {
      continue;
    }

    const linkTag = /<a\b[^>]*>/i.exec(cells[0])?.[0];
    const href = linkTag ? getAttr(linkTag, "href") : null;
    if (!href) {
      continue;
    }
    const code = extractRoomCode(decodeEntities(href));
    if (!code || seen.has(code)) {
      continue;
    }

    const capacityDigits = cleanText(cells[1]).replace(/[^\d]/g, "");
    const roomNumber = cleanText(cells[7]);
    seen.add(code);
    rooms.push({
      code,
      name: cleanText(cells[0]),
      capacity: capacityDigits ? Number.parseInt(capacityDigits, 10) : 0,
      institute: cleanText(cells[2]),
      mode: cleanText(cells[3]),
      status: cleanText(cells[4]),
      buildingName: cleanText(cells[5]),
      address: cleanText(cells[6]),
      roomNumber: roomNumber || code,
    });
  }

  if (!foundRow && !/tableForm:roomTbl/.test(xmlOrHtml)) {
    throw new TissUpstreamError("TISS room table was not found");
  }

  return rooms;
}

function countRoomRows(xmlOrHtml) {
  return Array.from(
    xmlOrHtml.matchAll(/<tr\b[^>]*\bdata-ri\s*=\s*(?:"[^"]*"|'[^']*')[^>]*>/gi),
  ).length;
}

function extractUpdateContent(xml, idSuffix) {
  const pattern = new RegExp(
    `<update\\b[^>]*\\bid\\s*=\\s*["'][^"']*${escapeRegExp(idSuffix)}["'][^>]*>([\\s\\S]*?)<\\/update>`,
    "i",
  );
  const match = pattern.exec(xml);
  return match ? stripCdata(match[1]).trim() : null;
}

function parseScheduleEvents(xml) {
  const content = extractUpdateContent(xml, "calendarForm:schedule");
  if (content === null) {
    throw new TissUpstreamError("TISS schedule update was not found");
  }

  let payload;
  try {
    payload = JSON.parse(content);
  } catch (error) {
    throw new TissUpstreamError("TISS schedule JSON was malformed", { cause: error });
  }

  if (!Array.isArray(payload.events)) {
    throw new TissUpstreamError("TISS schedule response did not contain an events array");
  }
  return payload.events;
}

function viennaParts(date) {
  const parts = VIENNA_FORMATTER.formatToParts(date);
  const values = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return values;
}

function sameWallTime(parts, year, month, day, hour, minute) {
  return (
    parts.year === year &&
    parts.month === month &&
    parts.day === day &&
    parts.hour === hour &&
    parts.minute === minute
  );
}

function utcFromParts(year, month, day, hour, minute, second) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

function viennaToUtc(localDateTime) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(
    localDateTime || "",
  );
  if (!match) {
    throw new InvalidRangeError("Date-time must use YYYY-MM-DDTHH:MM");
  }

  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const wall = Date.parse(`${localDateTime}:00Z`);
  if (!Number.isFinite(wall)) {
    throw new InvalidRangeError("Invalid date-time");
  }

  const wallDate = new Date(wall);
  if (
    wallDate.getUTCFullYear() !== year ||
    wallDate.getUTCMonth() + 1 !== month ||
    wallDate.getUTCDate() !== day ||
    wallDate.getUTCHours() !== hour ||
    wallDate.getUTCMinutes() !== minute
  ) {
    throw new InvalidRangeError("Invalid calendar date or time");
  }

  let timestamp = wall;
  for (let iteration = 0; iteration < 2; iteration += 1) {
    const parts = viennaParts(new Date(timestamp));
    const represented = utcFromParts(
      parts.year,
      parts.month,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    timestamp = wall - (represented - timestamp);
  }

  const earlier = timestamp - 60 * 60 * 1000;
  if (sameWallTime(viennaParts(new Date(earlier)), year, month, day, hour, minute)) {
    timestamp = earlier;
  }

  const result = new Date(timestamp);
  if (!sameWallTime(viennaParts(result), year, month, day, hour, minute)) {
    throw new InvalidRangeError("Time does not exist in Europe/Vienna");
  }
  return result;
}

function formatScheduleDate(localDateTime) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T/.exec(localDateTime || "");
  if (!match) {
    throw new InvalidRangeError("Invalid start date");
  }
  return `${match[3]}.${match[2]}.${match[1]}`;
}

function classifyEvent(event) {
  const classes = new Set(
    String(event?.classNames || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean),
  );
  const roomTuLearnClass =
    classes.has("event_room_tu_learn") &&
    [...classes].every(
      (name) => name === "event_room_tu_learn" || name === "no_attendance",
    );
  const roomTuLearnTitle = event?.title === "roomTUlearn" && classes.size === 0;

  if (roomTuLearnClass || roomTuLearnTitle) {
    return "roomTuLearn";
  }
  if (classes.has("no_attendance")) {
    return "online";
  }
  if (classes.size === 1 && classes.has("holiday")) {
    return "holiday";
  }
  return "blocking";
}

function parseEventTime(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    return null;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function computeAvailability(events, startUtc, endUtc) {
  const rangeStart = startUtc.getTime();
  const rangeEnd = endUtc.getTime();
  const blockingEvents = [];
  const slots = [];

  for (const event of events) {
    const classification = classifyEvent(event);
    const start = parseEventTime(event?.start);
    const end = parseEventTime(event?.end);
    const validInterval = start !== null && end !== null && end > start;

    if (classification === "blocking") {
      if (!validInterval || (start < rangeEnd && end > rangeStart)) {
        blockingEvents.push(event);
      }
    } else if (
      classification === "roomTuLearn" &&
      validInterval &&
      start < rangeEnd &&
      end > rangeStart
    ) {
      slots.push({ start, end });
    }
  }

  slots.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const slot of slots) {
    const previous = merged[merged.length - 1];
    if (previous && slot.start <= previous.end) {
      previous.end = Math.max(previous.end, slot.end);
    } else {
      merged.push({ ...slot });
    }
  }

  let roomTuLearn = false;
  let cursor = rangeStart;
  for (const slot of merged) {
    if (slot.end <= cursor) {
      continue;
    }
    if (slot.start > cursor) {
      break;
    }
    cursor = Math.max(cursor, slot.end);
    if (cursor >= rangeEnd) {
      roomTuLearn = true;
      break;
    }
  }

  return { blockingEvents, roomTuLearnSlots: merged, roomTuLearn };
}

function verifyRoomPage(html) {
  if (isLoading(html)) {
    throw new TissUpstreamError("TISS room page is still loading");
  }
  if (/Raum nicht gefunden/i.test(html)) {
    throw new TissUpstreamError("TISS room was not found");
  }
  if (!html.includes("calendarForm:schedule")) {
    throw new TissUpstreamError("TISS room page has no schedule component");
  }

  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? cleanText(titleMatch[1]) : "";
  if (!/^Raumbelegung\s*-\s*\S[\s\S]*\|\s*TU Wien$/i.test(title)) {
    throw new TissUpstreamError("TISS room page title is invalid");
  }
}

async function checkRoomAvailability({
  session,
  room,
  building,
  startUtc,
  endUtc,
  startLocal,
  bootstrap = false,
}) {
  const page = bootstrap
    ? await session.bootstrap("/roomSchedule.xhtml", { roomCode: room.code })
    : await session.get("/roomSchedule.xhtml", { roomCode: room.code });

  verifyRoomPage(page.text);
  const viewState = extractViewState(page.text) || session.viewState;
  if (!viewState) {
    throw new TissUpstreamError("TISS room page did not contain a ViewState");
  }
  session.viewState = viewState;

  const fields = {
    "jakarta.faces.partial.ajax": "true",
    "jakarta.faces.source": "calendarForm:schedule",
    "jakarta.faces.partial.execute": "calendarForm:schedule",
    "jakarta.faces.partial.render": "calendarForm:schedule",
    "calendarForm:schedule": "calendarForm:schedule",
    "calendarForm:schedule_event": "true",
    "calendarForm:schedule_start": startUtc.toISOString(),
    "calendarForm:schedule_end": endUtc.toISOString(),
    "calendarForm:scheduleDate_input": formatScheduleDate(startLocal),
    "calendarForm:selectBuildingLb": building.code,
    "calendarForm:selectRoomLb": room.code,
    "calendarForm:schedule_view": "timeGridWeek",
    "calendarForm_SUBMIT": "1",
    "jakarta.faces.ViewState": viewState,
    "jakarta.faces.ClientWindow": session.dswid,
  };

  const posted = await session.postForm("/roomSchedule.xhtml", fields, page.url);
  const events = parseScheduleEvents(posted.text);
  const availability = computeAvailability(events, startUtc, endUtc);

  return {
    roomTuLearn: availability.roomTuLearn,
    roomTuLearnSlots: availability.roomTuLearnSlots,
    blockingEvents: availability.blockingEvents,
  };
}

function searchFields(building, viewState, dswid) {
  return {
    "filterForm:quickSearchTerm": "",
    "filterForm:roomFilter:minimumCapacity": "0",
    "filterForm:roomFilter:selectBuildingLb": building,
    "filterForm:roomFilter:selectRoomLb": "",
    filterForm_SUBMIT: "1",
    "jakarta.faces.behavior.event": "action",
    "jakarta.faces.partial.event": "click",
    "jakarta.faces.source": "filterForm:roomFilter:searchButton",
    "jakarta.faces.partial.ajax": "true",
    filterForm: "filterForm",
    "jakarta.faces.partial.execute":
      "filterForm:roomFilter filterForm:roomFilter:searchButton",
    "jakarta.faces.partial.render": "filterForm tableForm",
    "filterForm:roomFilter:searchButton": "Anzeigen",
    "jakarta.faces.ViewState": viewState,
    "jakarta.faces.ClientWindow": dswid,
  };
}

function paginationFields(viewState, dswid, first) {
  return {
    "jakarta.faces.partial.ajax": "true",
    "jakarta.faces.source": "tableForm:roomTbl",
    "jakarta.faces.partial.execute": "tableForm:roomTbl",
    "jakarta.faces.partial.render": "tableForm:roomTbl",
    "tableForm:roomTbl": "tableForm:roomTbl",
    "tableForm:roomTbl_pagination": "true",
    "tableForm:roomTbl_first": String(first),
    "tableForm:roomTbl_rows": "30",
    "tableForm:roomTbl_skipChildren": "true",
    "tableForm:roomTbl_encodeFeature": "true",
    tableForm_SUBMIT: "1",
    "jakarta.faces.ViewState": viewState,
    "jakarta.faces.ClientWindow": dswid,
  };
}

const buildingsCache = {
  value: null,
  expiresAt: 0,
  promise: null,
};
const roomCache = new Map();
const availabilityCache = new Map();

async function fetchBuildings(options) {
  const session = createTissSession(options);
  const page = await session.bootstrap("/selectRoom.xhtml");
  return parseBuildingOptions(page.text);
}

async function getBuildings(options = {}) {
  const now = Date.now();
  if (buildingsCache.value && buildingsCache.expiresAt > now) {
    return buildingsCache.value;
  }
  if (buildingsCache.promise) {
    return buildingsCache.promise;
  }

  buildingsCache.promise = fetchBuildings(options)
    .then((buildings) => {
      buildingsCache.value = buildings;
      buildingsCache.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
      buildingsCache.promise = null;
      return buildings;
    })
    .catch((error) => {
      buildingsCache.promise = null;
      throw error;
    });

  return buildingsCache.promise;
}

async function fetchRooms(building, options) {
  const session = createTissSession(options);
  const page = await session.bootstrap("/selectRoom.xhtml");
  const search = await session.postForm(
    "/selectRoom.xhtml",
    searchFields(building, session.viewState, session.dswid),
    page.url,
  );

  let rooms = parseRoomRows(search.text);
  if (countRoomRows(search.text) === 30) {
    let first = 30;
    while (true) {
      const response = await session.postForm(
        "/selectRoom.xhtml",
        paginationFields(session.viewState, session.dswid, first),
        page.url,
      );
      const update = extractUpdateContent(response.text, "tableForm:roomTbl");
      if (update === null) {
        throw new TissUpstreamError("TISS room pagination update was not found");
      }
      if (update.trim() === "") {
        break;
      }

      const pageRooms = parseRoomRows(update);
      const rowCount = countRoomRows(update);
      rooms = rooms.concat(pageRooms);
      if (rowCount < 30) {
        break;
      }
      first += 30;
    }
  }

  const unique = new Map();
  for (const room of rooms) {
    if (!unique.has(room.code)) {
      unique.set(room.code, room);
    }
  }
  return [...unique.values()];
}

async function getRooms(building, options = {}) {
  const now = Date.now();
  const cached = roomCache.get(building);
  if (cached?.value && cached.expiresAt > now) {
    return cached.value;
  }
  if (cached?.promise) {
    return cached.promise;
  }

  const promise = fetchRooms(building, options)
    .then((rooms) => {
      roomCache.set(building, {
        value: rooms,
        expiresAt: Date.now() + 60 * 60 * 1000,
        promise: null,
      });
      return rooms;
    })
    .catch((error) => {
      roomCache.delete(building);
      throw error;
    });

  roomCache.set(building, { value: null, expiresAt: 0, promise });
  return promise;
}

function workerCount() {
  const configured = Number.parseInt(process.env.TISS_WORKERS || "2", 10);
  return Math.min(8, Math.max(1, Number.isFinite(configured) ? configured : 2));
}

async function runRoomChecks(rooms, context, options = {}) {
  const results = new Array(rooms.length).fill(null);
  const failures = new Array(rooms.length).fill(null);
  let nextIndex = 0;

  async function worker() {
    let session = null;
    let bootstrapped = false;

    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= rooms.length) {
        return;
      }

      const room = rooms[index];
      try {
        if (!session) {
          session = createTissSession(options);
          bootstrapped = false;
        }
        results[index] = await checkRoomAvailability({
          session,
          room,
          ...context,
          bootstrap: !bootstrapped,
        });
        bootstrapped = true;
      } catch (error) {
        if (
          error instanceof TissUpstreamError &&
          (error.rateLimited || error.retryable === false)
        ) {
          failures[index] = {
            code: room.code,
            message: error.message,
          };
          session = null;
          bootstrapped = false;
          continue;
        }

        try {
          session = createTissSession(options);
          results[index] = await checkRoomAvailability({
            session,
            room,
            ...context,
            bootstrap: true,
          });
          bootstrapped = true;
        } catch (retryError) {
          failures[index] = {
            code: room.code,
            message:
              retryError instanceof Error ? retryError.message : String(retryError),
          };
          session = null;
          bootstrapped = false;
        }
      }
    }
  }

  const count = Math.min(workerCount(), rooms.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return { results, failures };
}

function toRoomDto(room, availability) {
  return {
    code: room.code,
    roomNumber: room.roomNumber,
    name: room.name,
    capacity: room.capacity,
    institute: room.institute,
    mode: room.mode,
    status: room.status,
    buildingName: room.buildingName,
    address: room.address,
    kind: availability.roomTuLearn ? "roomTUlearn" : "unoccupied",
    roomTuLearnSlots: availability.roomTuLearnSlots.map((slot) => ({
      start: new Date(slot.start).toISOString(),
      end: new Date(slot.end).toISOString(),
    })),
    scheduleUrl: `${TISS_BASE}/roomSchedule.xhtml?roomCode=${encodeURIComponent(room.code)}`,
    mapsUrl: `https://maps.tuwien.ac.at/?q=${encodeURIComponent(room.roomNumber || room.code)}#map`,
  };
}

async function getAvailability({ building, start, end }, options = {}) {
  const startUtc = viennaToUtc(start);
  const endUtc = viennaToUtc(end);
  if (endUtc.getTime() <= startUtc.getTime()) {
    throw new InvalidRangeError("End must be later than start");
  }

  const buildings = await getBuildings(options);
  const buildingInfo = buildings.find((candidate) => candidate.code === building);
  if (!buildingInfo) {
    throw new InvalidBuildingError(`Unknown building: ${building || "(missing)"}`);
  }

  const rooms = await getRooms(buildingInfo.code, options);
  const activeRooms = rooms.filter((room) => room.status === "Verfügbar");
  const startUtcIso = startUtc.toISOString();
  const endUtcIso = endUtc.toISOString();
  const results = new Array(activeRooms.length).fill(null);
  const toFetch = [];

  activeRooms.forEach((room, index) => {
    const key = `${buildingInfo.code}|${room.code}|${startUtcIso}|${endUtcIso}`;
    const cached = availabilityCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      results[index] = cached.value;
    } else {
      toFetch.push({ index, room, key });
    }
  });

  let failures = [];
  if (toFetch.length > 0) {
    const checked = await runRoomChecks(
      toFetch.map((entry) => entry.room),
      {
        building: buildingInfo,
        startUtc,
        endUtc,
        startLocal: start,
      },
      options,
    );

    failures = checked.failures.filter(Boolean);
    toFetch.forEach((entry, index) => {
      const availability = checked.results[index];
      if (availability) {
        results[entry.index] = availability;
        availabilityCache.set(entry.key, {
          value: availability,
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
      }
    });
  }

  const availableRooms = [];
  for (let index = 0; index < activeRooms.length; index += 1) {
    if (results[index]?.blockingEvents.length === 0) {
      availableRooms.push(toRoomDto(activeRooms[index], results[index]));
    }
  }

  return {
    building: buildingInfo,
    range: {
      start,
      end,
      timeZone: "Europe/Vienna",
      startUtc: startUtcIso,
      endUtc: endUtcIso,
    },
    rooms: availableRooms,
    stats: {
      total: rooms.length,
      active: activeRooms.length,
      checked: activeRooms.length,
      available: availableRooms.length,
      failed: failures.length,
    },
    failures,
    generatedAt: new Date().toISOString(),
  };
}

function resetCaches() {
  buildingsCache.value = null;
  buildingsCache.expiresAt = 0;
  buildingsCache.promise = null;
  roomCache.clear();
  availabilityCache.clear();
  nextRequestAt = 0;
  rateLimitedUntil = 0;
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendError(response, status, code, message) {
  sendJson(response, status, { error: { code, message } });
}

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
]);

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", "http://localhost");

  if (url.pathname === "/api/buildings" || url.pathname === "/api/availability") {
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET" });
      response.end();
      return;
    }

    try {
      if (url.pathname === "/api/buildings") {
        sendJson(response, 200, { buildings: await getBuildings() });
        return;
      }

      const result = await getAvailability({
        building: url.searchParams.get("building") || "",
        start: url.searchParams.get("start") || "",
        end: url.searchParams.get("end") || "",
      });
      sendJson(response, 200, result);
    } catch (error) {
      if (error instanceof InvalidBuildingError) {
        sendError(response, 400, "INVALID_BUILDING", error.message);
      } else if (error instanceof InvalidRangeError) {
        sendError(response, 400, "INVALID_RANGE", error.message);
      } else if (error instanceof TissUpstreamError) {
        sendError(response, 502, "TISS_UPSTREAM", error.message);
      } else {
        sendError(
          response,
          500,
          "INTERNAL",
          error instanceof Error ? error.message : "Unexpected server error",
        );
      }
    }
    return;
  }

  if (request.method === "GET" && STATIC_FILES.has(url.pathname)) {
    const { file, type } = STATIC_FILES.get(url.pathname);
    try {
      const content = await readFile(path.join(PUBLIC_DIR, file));
      response.writeHead(200, {
        "Content-Type": type,
        "Content-Length": content.byteLength,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(content);
    } catch {
      sendError(response, 404, "NOT_FOUND", "File not found");
    }
    return;
  }

  sendError(response, 404, "NOT_FOUND", "Not found");
}

function createServer() {
  return http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      if (!response.headersSent) {
        sendError(
          response,
          500,
          "INTERNAL",
          error instanceof Error ? error.message : "Unexpected server error",
        );
      } else {
        response.end();
      }
    });
  });
}

function startServer() {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`TU Wien Free Room Finder listening on http://${HOST}:${PORT}`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}

export {
  CookieJar,
  InvalidBuildingError,
  InvalidRangeError,
  TissSession,
  TissUpstreamError,
  checkRoomAvailability,
  classifyEvent,
  computeAvailability,
  createTissSession,
  createServer,
  extractViewState,
  getAvailability,
  getBuildings,
  getRooms,
  parseBuildingOptions,
  parseRoomRows,
  parseScheduleEvents,
  resetCaches,
  runRoomChecks,
  startServer,
  viennaToUtc,
};
