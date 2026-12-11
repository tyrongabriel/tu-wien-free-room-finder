(function () {
  "use strict";

  const TIME_ZONE = "Europe/Vienna";

  // Deployed site root contains data/ next to index.html (Pages workflow
  // assembles public/ + data/); locally the repo root is served and the
  // page lives under /public/, so data/ is one level up.
  const DATA_BASE = window.location.pathname.includes("/public/") ? "../data/" : "data/";

  const VIENNA_FORMATTER = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const VIENNA_DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
  });

  const VIENNA_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const TIER_RANK = { full: 0, partly: 1, none: 2 };
  const TIER_BADGE_TEXT = {
    full: "roomTUlearn",
    partly: "partly roomTUlearn",
    none: "No TISS occupancy",
  };
  // DaisyUI badge modifiers (styles.css no longer defines badge classes).
  const TIER_BADGE_CLASS = {
    full: "badge-success",
    partly: "badge-warning",
    none: "badge-outline",
  };

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  function padYear(value) {
    return String(value).padStart(4, "0");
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

  function utcFromParts(year, month, day, hour, minute, second) {
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, 0);
    return date.getTime();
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

  function formatWallFromUtcMs(ms) {
    const date = new Date(ms);
    return (
      `${padYear(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}` +
      `T${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
    );
  }

  function todayViennaIso() {
    const parts = viennaParts(new Date());
    return `${padYear(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}`;
  }

  function defaultDayRange() {
    const parts = viennaParts(new Date());
    // Default interval: now → now+2h, rounded down to the full hour.
    // Wall-clock arithmetic via UTC components: Date.UTC normalizes overflow.
    const startMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, 0, 0, 0);
    const endMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour + 2, 0, 0, 0);
    const start = formatWallFromUtcMs(startMs);
    const end = formatWallFromUtcMs(endMs);
    if (start.slice(0, 10) !== end.slice(0, 10)) {
      // Late evening: the 2h window would cross midnight (e.g. at 22:xx
      // the end is 00:00 tomorrow, which previously collapsed to a
      // 00:00-00:00 range). Clamp the end to 23:59 on the same day.
      return { day: start.slice(0, 10), startTime: start.slice(11, 16), endTime: "23:59" };
    }
    return { day: start.slice(0, 10), startTime: start.slice(11, 16), endTime: end.slice(11, 16) };
  }

  function isValidDayParam(value) {
    return (
      /^\d{4}-\d{2}-\d{2}$/.test(value || "") &&
      Number.isFinite(viennaWallToEpochSec(`${value}T00:00`))
    );
  }

  function isValidTimeParam(value) {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(value || "");
  }

  const THEME_STORAGE_KEY = "room-finder-theme";

  function storedTheme() {
    try {
      const value = window.localStorage.getItem(THEME_STORAGE_KEY);
      return value === "light" || value === "dark" ? value : "system";
    } catch (error) {
      return "system";
    }
  }

  // DaisyUI theme names: winter (light) / night (dark). The Alpine
  // state stays system|light|dark; "system" resolves via the media query
  // here (and in the inline head script) because DaisyUI themes are
  // attribute-driven, not media-driven.
  function resolveThemeName(value) {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    return value === "dark" || (value !== "light" && prefersDark) ? "night" : "winter";
  }

  function applyTheme(value) {
    try {
      document.documentElement.dataset.theme = resolveThemeName(value);
      if (value === "light" || value === "dark") {
        window.localStorage.setItem(THEME_STORAGE_KEY, value);
      } else {
        window.localStorage.removeItem(THEME_STORAGE_KEY);
      }
    } catch (error) {
      // Theme persistence is a convenience; never break the search over it.
    }
  }

  // The native date input follows the browser UI locale (en-US in the
  // preview Electron profile shows mm/dd/yyyy), so the visible field is a
  // text input in de-AT numeric format (dd.mm.yyyy) backed by a hidden
  // native picker. Internal state stays ISO yyyy-mm-dd.
  const DAY_DISPLAY_FORMATTER = new Intl.DateTimeFormat("de-AT", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

  function formatDayDisplay(iso) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    if (!match || !isValidDayParam(iso)) {
      return "";
    }
    const [year, month, day] = match.slice(1).map(Number);
    return DAY_DISPLAY_FORMATTER.format(new Date(year, month - 1, day));
  }

  function parseDayDisplay(text) {
    const value = String(text || "").trim();
    if (isValidDayParam(value)) {
      return value;
    }
    const match = /^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/.exec(value);
    if (!match) {
      return "";
    }
    const [day, month, year] = match.slice(1).map(Number);
    const iso = `${padYear(year)}-${pad2(month)}-${pad2(day)}`;
    return isValidDayParam(iso) ? iso : "";
  }

  // Visible time fields are text inputs in 24h HH:MM (native time inputs
  // follow the browser locale and may show AM/PM, and their picker wheel
  // cannot be reformatted); a custom dropdown picker backs them.
  // Internal state stays HH:MM.
  function parseTimeDisplay(text) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
    if (!match) {
      return "";
    }
    const [hour, minute] = match.slice(1).map(Number);
    if (hour > 23 || minute > 59) {
      return "";
    }
    return `${pad2(hour)}:${pad2(minute)}`;
  }

  const HOUR_OPTIONS = Array.from({ length: 24 }, (_, index) => pad2(index));
  const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, index) => pad2(index));

  function viennaWallToEpochSec(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value || "");
    if (!match) {
      return NaN;
    }

    const [year, month, day, hour, minute] = match.slice(1).map(Number);
    if (
      month < 1 || month > 12 ||
      day < 1 || day > 31 ||
      hour < 0 || hour > 23 ||
      minute < 0 || minute > 59
    ) {
      return NaN;
    }

    const wallMs = utcFromParts(year, month, day, hour, minute, 0);
    if (!Number.isFinite(wallMs)) {
      return NaN;
    }

    // Reject impossible calendar dates (e.g. Feb 30 normalizes to March).
    const wallDate = new Date(wallMs);
    if (
      wallDate.getUTCFullYear() !== year ||
      wallDate.getUTCMonth() + 1 !== month ||
      wallDate.getUTCDate() !== day ||
      wallDate.getUTCHours() !== hour ||
      wallDate.getUTCMinutes() !== minute
    ) {
      return NaN;
    }

    // Iterative offset method: guess UTC, find
    // the Vienna wall time that guess represents, adjust; twice is enough.
    let timestamp = wallMs;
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
      timestamp = wallMs - (represented - timestamp);
    }

    // Ambiguous fall-back times occur twice; prefer the earlier occurrence.
    const earlier = timestamp - 60 * 60 * 1000;
    if (sameWallTime(viennaParts(new Date(earlier)), year, month, day, hour, minute)) {
      timestamp = earlier;
    }

    // Nonexistent spring-forward gap times fail this verification.
    if (!sameWallTime(viennaParts(new Date(timestamp)), year, month, day, hour, minute)) {
      return NaN;
    }

    return Math.round(timestamp / 1000);
  }

  function parseEpochSec(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.floor(value);
    }
    const ms = Date.parse(String(value || ""));
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
  }

  function formatViennaDateTime(isoValue) {
    const ms = Date.parse(String(isoValue || ""));
    if (!Number.isFinite(ms)) {
      return String(isoValue || "");
    }
    return VIENNA_DATE_TIME_FORMATTER.format(new Date(ms));
  }

  function formatViennaDate(epochSec, fallback) {
    if (!Number.isFinite(epochSec)) {
      return String(fallback || "");
    }
    return VIENNA_DATE_FORMATTER.format(new Date(epochSec * 1000));
  }

  function overlaps(start, end, queryStart, queryEnd) {
    return start < queryEnd && end > queryStart;
  }

  function roomTuLearnTier(spans, queryStart, queryEnd) {
    const learnSpans = [];
    for (const span of spans || []) {
      if (!Array.isArray(span) || span[2] !== "l") {
        continue;
      }
      const start = Number(span[0]);
      const end = Number(span[1]);
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        continue;
      }
      if (!overlaps(start, end, queryStart, queryEnd)) {
        continue;
      }
      learnSpans.push([start, end]);
    }

    if (learnSpans.length === 0) {
      return "none";
    }

    learnSpans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cursor = queryStart;
    for (const [start, end] of learnSpans) {
      if (start <= cursor && end > cursor) {
        cursor = end;
      }
      if (cursor >= queryEnd) {
        break;
      }
    }
    return cursor >= queryEnd ? "full" : "partly";
  }

    // Search folding for the building combobox: typing "gusshaus", "gußhaus"
  // or "guss" should all find "Gußhausstraße"; likewise "grun" and "gruen"
  // should find "grün". Compare several folded variants on both sides.
  function searchVariants(value) {
    const lower = String(value || "").toLowerCase();
    const expanded = lower
      .replace(/ß/g, "ss")
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue");
    const stripped = lower
      .replace(/ß/g, "ss")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    return [lower, expanded, stripped];
  }

  function matchesBuildingQuery(building, query) {
    const tokens = String(query || "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) {
      return true;
    }
    const haystacks = searchVariants(`${building.code || ""} ${building.name || ""}`);
    return tokens.every((token) =>
      searchVariants(token).some((variant) => haystacks.some((haystack) => haystack.includes(variant))),
    );
  }

document.addEventListener("alpine:init", () => {
    const params = new URLSearchParams(window.location.search);
    const defaults = defaultDayRange();

    // Current URL shape: ?date=YYYY-MM-DD&start=HH:MM&end=HH:MM (one day).
    // Legacy links used full datetime-local start/end values; accept those
    // too, taking the day and times from the start value.
    let day = defaults.day;
    let startTime = defaults.startTime;
    let endTime = defaults.endTime;

    const dateParam = params.get("date");
    if (isValidDayParam(dateParam)) {
      day = dateParam;
    }

    const startParam = params.get("start");
    const endParam = params.get("end");
    if (startParam && startParam.includes("T")) {
      if (Number.isFinite(viennaWallToEpochSec(startParam))) {
        day = startParam.slice(0, 10);
        startTime = startParam.slice(11, 16);
      }
      if (
        endParam &&
        endParam.includes("T") &&
        endParam.slice(0, 10) === day &&
        Number.isFinite(viennaWallToEpochSec(endParam))
      ) {
        endTime = endParam.slice(11, 16);
      }
    } else {
      if (isValidTimeParam(startParam)) {
        startTime = startParam;
      }
      if (isValidTimeParam(endParam)) {
        endTime = endParam;
      }
    }

    const initialTheme = storedTheme();

    // Seed validity from the URL so the validation hint is correct on first
    // paint for shared links with an invalid range (x-show otherwise races
    // the first recompute, which only runs after the index loads).
    const initialStartSec = viennaWallToEpochSec(`${day}T${startTime}`);
    const initialEndSec = viennaWallToEpochSec(`${day}T${endTime}`);
    const initialRangeInvalid =
      !Number.isFinite(initialStartSec) ||
      !Number.isFinite(initialEndSec) ||
      initialEndSec <= initialStartSec;

    const initialDayDisplay = formatDayDisplay(day);
    const initialCalendarCursor = isValidDayParam(day) ? day : todayViennaIso();

    const minCapacityParam = params.get("minCapacity");
    const parsedMinCapacity = minCapacityParam === null ? 0 : Number(minCapacityParam);
    const minCapacity =
      Number.isFinite(parsedMinCapacity) && parsedMinCapacity > 0 ? Math.floor(parsedMinCapacity) : 0;

    const tuLearnFullOnly = params.get("tuLearnFull") === "1";
    const text = params.get("q") || "";
    const buildingCandidate = params.get("building") || "";

    const buildingCache = new Map();
    let buildingFetchSeq = 0;
    let pendingBuildingCode = "";

    Alpine.data("roomSearch", () => ({
      buildings: [],
      buildingCode: "",
      buildingQuery: "",
      buildingOpen: false,
      buildingDirty: false,
      buildingHighlight: 0,
      day: day,
      dayDisplay: initialDayDisplay,
      dayDisplayInvalid: false,
      dayPickerOpen: false,
      calendarCursor: initialCalendarCursor,
      themeOpen: false,
      startTime: startTime,
      endTime: endTime,
      startTimeDisplay: startTime,
      endTimeDisplay: endTime,
      startPickerOpen: false,
      endPickerOpen: false,
      hourOptions: HOUR_OPTIONS,
      minuteOptions: MINUTE_OPTIONS,
      theme: initialTheme,
      minCapacity: minCapacity,
      tuLearnFullOnly: tuLearnFullOnly,
      text: text,

      rooms: [],
      results: [],
      loadedBuildingCode: "",

      indexLoaded: false,
      loadingIndex: true,
      loadingBuilding: false,
      indexError: "",
      buildingError: "",

      generatedAt: "",
      generatedLabel: "",
      horizonStartSec: NaN,
      horizonEndSec: NaN,
      horizonStartLabel: "",
      horizonEndLabel: "",
      holidays: [],
      stats: {},

      queryStartSec: NaN,
      queryEndSec: NaN,
      rangeInvalid: initialRangeInvalid,
      outOfCoverage: false,
      holidayInRange: false,

      init() {
        this.$watch("buildingCode", (value) => {
          const label = this.buildingLabel(value);
          if (label && label !== this.buildingQuery) {
            this.buildingQuery = label;
          }
          this.syncUrl();
          if (value) {
            this.loadBuilding(value);
          } else {
            this.recompute();
          }
        });
        this.$watch("day", () => {
          const formatted = formatDayDisplay(this.day);
          if (formatted && formatted !== this.dayDisplay) {
            this.dayDisplay = formatted;
          }
          this.syncUrl();
          this.recompute();
        });
        this.$watch("dayDisplay", () => {
          const iso = parseDayDisplay(this.dayDisplay);
          this.dayDisplayInvalid = !iso;
          if (iso && iso !== this.day) {
            this.day = iso; // the day watcher above reformats and recomputes
            return;
          }
          this.syncUrl();
          this.recompute();
        });
        this.$watch("startTime", () => {
          if (this.startTimeDisplay !== this.startTime) {
            this.startTimeDisplay = this.startTime;
          }
          this.syncUrl();
          this.recompute();
        });
        this.$watch("startTimeDisplay", () => {
          const parsed = parseTimeDisplay(this.startTimeDisplay);
          if (parsed && parsed !== this.startTime) {
            this.startTime = parsed; // startTime watcher syncs + recomputes
            return;
          }
          this.syncUrl();
          this.recompute();
        });
        this.$watch("endTime", () => {
          if (this.endTimeDisplay !== this.endTime) {
            this.endTimeDisplay = this.endTime;
          }
          this.syncUrl();
          this.recompute();
        });
        this.$watch("endTimeDisplay", () => {
          const parsed = parseTimeDisplay(this.endTimeDisplay);
          if (parsed && parsed !== this.endTime) {
            this.endTime = parsed;
            return;
          }
          this.syncUrl();
          this.recompute();
        });
        this.$watch("minCapacity", () => {
          this.syncUrl();
          this.recompute();
        });
        this.$watch("tuLearnFullOnly", () => {
          this.syncUrl();
          this.recompute();
        });
        this.$watch("text", () => {
          this.syncUrl();
          this.recompute();
        });

        // Advanced filters: expanded on lg screens, collapsed below.
        // Keeping the native open state in sync avoids forcing a closed
        // <details> open via CSS (which assistive tech ignores).
        try {
          const syncAdvanced = () => {
            const details = document.querySelector("#advanced-details");
            if (details) {
              details.open = window.matchMedia("(min-width: 1024px)").matches;
            }
          };
          syncAdvanced();
          window
            .matchMedia("(min-width: 1024px)")
            .addEventListener("change", syncAdvanced);
        } catch (error) {}

        // Follow OS theme changes while in "system" mode.
        try {
          const media = window.matchMedia("(prefers-color-scheme: dark)");
          media.addEventListener("change", () => {
            if (this.theme === "system") {
              applyTheme("system");
            }
          });
        } catch (error) {}

        this.loadIndex();
      },

      syncUrl() {
        try {
          const next = new URLSearchParams();
          if (this.buildingCode) {
            next.set("building", this.buildingCode);
          }
          if (isValidDayParam(this.day)) {
            next.set("date", this.day);
          }
          const startParam = parseTimeDisplay(this.startTimeDisplay);
          if (startParam) {
            next.set("start", startParam);
          }
          const endParam = parseTimeDisplay(this.endTimeDisplay);
          if (endParam) {
            next.set("end", endParam);
          }
          const capacity = Number(this.minCapacity);
          if (Number.isFinite(capacity) && capacity > 0) {
            next.set("minCapacity", String(Math.floor(capacity)));
          }
          if (this.tuLearnFullOnly) {
            next.set("tuLearnFull", "1");
          }
          const queryText = String(this.text || "").trim();
          if (queryText) {
            next.set("q", queryText);
          }
          const query = next.toString();
          history.replaceState(null, "", query ? `?${query}` : window.location.pathname);
        } catch (error) {
          // URL sync is a convenience only; never let it break the search.
        }
      },

      async loadIndex() {
        this.loadingIndex = true;
        this.indexError = "";
        try {
          const response = await fetch(`${DATA_BASE}index.json`);
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const payload = await response.json();

          this.buildings = Array.isArray(payload.buildings) ? payload.buildings : [];
          this.holidays = Array.isArray(payload.holidays) ? payload.holidays : [];
          this.stats = payload.stats && typeof payload.stats === "object" ? payload.stats : {};
          this.generatedAt = typeof payload.generatedAt === "string" ? payload.generatedAt : "";
          this.generatedLabel = formatViennaDateTime(this.generatedAt);
          this.horizonStartSec = parseEpochSec(payload.horizonStart);
          this.horizonEndSec = parseEpochSec(payload.horizonEnd);
          this.horizonStartLabel = formatViennaDate(this.horizonStartSec, payload.horizonStart);
          this.horizonEndLabel = formatViennaDate(this.horizonEndSec, payload.horizonEnd);
          this.indexLoaded = true;

          const chosen = this.buildings.some((building) => building.code === buildingCandidate)
            ? buildingCandidate
            : this.buildings.some((building) => building.code === "AA")
              ? "AA"
              : this.buildings.length > 0
                ? this.buildings[0].code
                : "";

          this.recompute();
          if (chosen) {
            this.buildingCode = chosen;
            // The $watch above also triggers this; loadBuilding guards
            // against duplicate fetches for stored/pending buildings.
            this.loadBuilding(chosen);
          }
        } catch (error) {
          this.indexLoaded = false;
          this.buildings = [];
          this.indexError = "Could not load room data. Please reload the page or try again later.";
        } finally {
          this.loadingIndex = false;
          this.recompute();
        }
      },

      async loadBuilding(code, options) {
        const force = Boolean(options && options.force);
        if (!code) {
          return;
        }

        if (!force) {
          if (this.loadedBuildingCode === code) {
            return;
          }
          if (pendingBuildingCode === code) {
            return;
          }
          const cached = buildingCache.get(code);
          if (cached) {
            buildingFetchSeq += 1;
            pendingBuildingCode = "";
            this.buildingError = "";
            this.rooms = Array.isArray(cached.rooms) ? cached.rooms : [];
            this.loadedBuildingCode = code;
            this.loadingBuilding = false;
            this.recompute();
            return;
          }
        }

        const seq = ++buildingFetchSeq;
        pendingBuildingCode = code;
        this.loadingBuilding = true;
        this.buildingError = "";
        this.rooms = [];
        this.loadedBuildingCode = "";
        this.recompute();

        const meta = (this.buildings || []).find((building) => building.code === code);
        const file = meta && meta.file ? String(meta.file) : `buildings/${code}.json`;
        const cleanFile = file.replace(/^\/+/, "").replace(/^(\.\.\/)+/, "").replace(/^data\//, "");
        const path = `${DATA_BASE}${cleanFile}`;

        try {
          const response = await fetch(path);
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const payload = await response.json();
          if (seq !== buildingFetchSeq || code !== this.buildingCode) {
            return;
          }
          buildingCache.set(code, payload);
          this.rooms = Array.isArray(payload.rooms) ? payload.rooms : [];
          this.loadedBuildingCode = code;
          this.buildingError = "";
        } catch (error) {
          if (seq !== buildingFetchSeq || code !== this.buildingCode) {
            return;
          }
          this.rooms = [];
          this.loadedBuildingCode = "";
          this.buildingError = `Could not load rooms for building ${code}. Please try again.`;
        } finally {
          if (seq === buildingFetchSeq) {
            pendingBuildingCode = "";
            this.loadingBuilding = false;
            this.recompute();
          }
        }
      },

      retryBuilding() {
        if (this.buildingCode) {
          this.buildingError = "";
          this.loadBuilding(this.buildingCode, { force: true });
        }
      },

      buildingLabel(code) {
        const building = (this.buildings || []).find((entry) => entry.code === code);
        return building ? String(building.name || building.code || "") : "";
      },

      // Opening the combobox (click/focus) lists every building with the
      // current one highlighted; only once the user actually types does
      // the list switch to search hits. Closing without selecting (Escape,
      // click outside, blur) restores the selected building's label.
      openBuildingList() {
        this.buildingOpen = true;
        this.buildingDirty = false;
        const index = (this.buildings || []).findIndex((building) => building.code === this.buildingCode);
        this.buildingHighlight = index >= 0 ? index : 0;
      },

      closeBuildingList() {
        this.buildingOpen = false;
        this.buildingDirty = false;
        const label = this.buildingLabel(this.buildingCode);
        if (label) {
          this.buildingQuery = label;
        }
      },

      filteredBuildings() {
        if (!this.buildingDirty) {
          return this.buildings || [];
        }
        return (this.buildings || []).filter((building) =>
          matchesBuildingQuery(building, this.buildingQuery),
        );
      },

      selectBuilding(code) {
        this.buildingOpen = false;
        this.buildingDirty = false;
        this.buildingQuery = this.buildingLabel(code);
        this.buildingCode = code; // watcher syncs URL and loads the building
      },

      setTheme(value) {
        this.theme = value === "light" || value === "dark" ? value : "system";
        applyTheme(this.theme);
        this.closeThemeMenu(true);
      },

      closeThemeMenu(refocus) {
        this.themeOpen = false;
        if (refocus) {
          const trigger = document.querySelector("#theme-trigger");
          if (trigger) {
            trigger.focus();
          }
        }
      },

      activeAdvancedCount() {
        const capacity = Number(this.minCapacity);
        return (Number.isFinite(capacity) && capacity > 0 ? 1 : 0) + (this.tuLearnFullOnly ? 1 : 0);
      },

      clearAdvanced() {
        this.minCapacity = 0;
        this.tuLearnFullOnly = false;
      },

      clearFilters() {
        this.text = "";
        this.clearAdvanced();
      },

      themeLabel() {
        return this.theme === "light" ? "Light" : this.theme === "dark" ? "Dark" : "System";
      },

      // Custom 24h time picker: native time pickers follow the browser
      // locale (AM/PM in en-US) and cannot be reformatted via HTML/CSS/JS.
      timePart(which, part) {
        const parsed = parseTimeDisplay(which === "start" ? this.startTimeDisplay : this.endTimeDisplay) || "00:00";
        return part === "hour" ? parsed.slice(0, 2) : parsed.slice(3, 5);
      },

      setTimePart(which, part, value) {
        const key = which === "start" ? "startTimeDisplay" : "endTimeDisplay";
        const current = parseTimeDisplay(this[key]) || "00:00";
        const [hour, minute] = current.split(":");
        this[key] = part === "hour" ? `${value}:${minute}` : `${hour}:${value}`;
        if (part === "minute") {
          if (which === "start") {
            this.startPickerOpen = false;
          } else {
            this.endPickerOpen = false;
          }
        }
      },

      toggleTimePicker(which) {
        if (which === "start") {
          this.startPickerOpen = !this.startPickerOpen;
          this.endPickerOpen = false;
          if (this.startPickerOpen) {
            this.scrollTimePicker("start");
          }
        } else {
          this.endPickerOpen = !this.endPickerOpen;
          this.startPickerOpen = false;
          if (this.endPickerOpen) {
            this.scrollTimePicker("end");
          }
        }
      },

      scrollTimePicker(which) {
        const current = parseTimeDisplay(which === "start" ? this.startTimeDisplay : this.endTimeDisplay) || "00:00";
        const [hour, minute] = current.split(":");
        setTimeout(() => {
          const center = (containerId, itemId) => {
            const container = document.querySelector(`#${containerId}`);
            const item = document.querySelector(`#${itemId}`);
            if (container && item) {
              container.scrollTop = Math.max(item.offsetTop - container.clientHeight / 2 + item.clientHeight / 2, 0);
            }
          };
          center(`${which}-hours`, `${which}-hour-${hour}`);
          center(`${which}-minutes`, `${which}-minute-${minute}`);
        }, 60);
      },

      // Custom Monday-first calendar (native date pickers start the week
      // on Sunday in Chromium en-US and cannot be reformatted).
      toggleDayPicker() {
        this.dayPickerOpen = !this.dayPickerOpen;
        if (this.dayPickerOpen) {
          this.calendarCursor = isValidDayParam(this.day) ? this.day : todayViennaIso();
        }
      },

      shiftCalendarMonth(delta) {
        const [year, month] = this.calendarCursor.split("-").map(Number);
        const date = new Date(Date.UTC(year, month - 1 + delta, 1));
        this.calendarCursor = `${padYear(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-01`;
      },

      calendarMonthLabel() {
        const [year, month] = this.calendarCursor.split("-").map(Number);
        return new Intl.DateTimeFormat("de-AT", { month: "long", year: "numeric" }).format(
          new Date(year, month - 1, 1),
        );
      },

      calendarCells() {
        const [year, month] = this.calendarCursor.split("-").map(Number);
        const first = new Date(Date.UTC(year, month - 1, 1));
        const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
        // Monday-first offset: JS weekday Sunday=0 → Monday=0..Sunday=6
        const lead = (first.getUTCDay() + 6) % 7;
        const total = Math.ceil((lead + daysInMonth) / 7) * 7;
        const startMs = Date.UTC(year, month - 1, 1 - lead);
        const today = todayViennaIso();
        const cells = [];
        for (let index = 0; index < total; index += 1) {
          const date = new Date(startMs + index * 24 * 60 * 60 * 1000);
          const iso = `${padYear(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
          cells.push({
            iso,
            dayNum: date.getUTCDate(),
            inMonth: date.getUTCMonth() === month - 1,
            isToday: iso === today,
            isSelected: iso === this.day,
          });
        }
        return cells;
      },

      selectCalendarDay(iso) {
        this.day = iso; // day watcher updates the dd.mm.yyyy field + results
        this.dayPickerOpen = false;
      },

      recompute() {
        const queryStart = viennaWallToEpochSec(`${this.day || ""}T${parseTimeDisplay(this.startTimeDisplay)}`);
        const queryEnd = viennaWallToEpochSec(`${this.day || ""}T${parseTimeDisplay(this.endTimeDisplay)}`);
        this.queryStartSec = queryStart;
        this.queryEndSec = queryEnd;

        this.rangeInvalid =
          !Number.isFinite(queryStart) || !Number.isFinite(queryEnd) || queryEnd <= queryStart;

        this.outOfCoverage =
          !this.rangeInvalid &&
          this.indexLoaded &&
          Number.isFinite(this.horizonStartSec) &&
          Number.isFinite(this.horizonEndSec) &&
          !(queryStart >= this.horizonStartSec && queryEnd <= this.horizonEndSec);

        this.holidayInRange =
          !this.rangeInvalid &&
          !this.outOfCoverage &&
          this.indexLoaded &&
          (this.holidays || []).some(
            (holiday) =>
              Array.isArray(holiday) &&
              overlaps(Number(holiday[0]), Number(holiday[1]), queryStart, queryEnd),
          );

        if (
          this.rangeInvalid ||
          this.outOfCoverage ||
          !this.indexLoaded ||
          !this.buildingCode ||
          this.loadedBuildingCode !== this.buildingCode
        ) {
          this.results = [];
          return;
        }

        const parsedCapacity = Number(this.minCapacity);
        const minCapacity = Number.isFinite(parsedCapacity) && parsedCapacity > 0 ? parsedCapacity : 0;
        const needle = String(this.text || "").trim().toLowerCase();
        const filtered = [];

        for (const room of this.rooms || []) {
          if (!room || typeof room !== "object") {
            continue;
          }
          const spans = Array.isArray(room.spans) ? room.spans : [];

          let blocked = false;
          for (const span of spans) {
            if (Array.isArray(span) && span[2] === "b" && overlaps(Number(span[0]), Number(span[1]), queryStart, queryEnd)) {
              blocked = true;
              break;
            }
          }
          if (blocked) {
            continue;
          }

          const capacity = Number(room.capacity);
          if ((Number.isFinite(capacity) ? capacity : 0) < minCapacity) {
            continue;
          }

          if (needle) {
            const haystacks = [room.code, room.roomNumber, room.name, room.address];
            const matches = haystacks.some(
              (value) => value != null && String(value).toLowerCase().includes(needle),
            );
            if (!matches) {
              continue;
            }
          }

          const tier = roomTuLearnTier(spans, queryStart, queryEnd);
          if (this.tuLearnFullOnly && tier !== "full") {
            continue;
          }

          filtered.push({
            ...room,
            tier: tier,
            tierRank: TIER_RANK[tier],
            badgeText: TIER_BADGE_TEXT[tier],
            badgeClass: TIER_BADGE_CLASS[tier],
            roomNumberLabel:
              room.roomNumber && room.roomNumber !== room.code
                ? `${room.roomNumber} (${room.code})`
                : room.code,
          });
        }

        filtered.sort((a, b) => {
          if (a.tierRank !== b.tierRank) {
            return a.tierRank - b.tierRank;
          }
          const capacityDiff = (Number(b.capacity) || 0) - (Number(a.capacity) || 0);
          if (capacityDiff !== 0) {
            return capacityDiff;
          }
          return String(a.name || "").localeCompare(String(b.name || ""));
        });

        this.results = filtered;
      },

      errorText() {
        return this.indexError || this.buildingError || "";
      },

      roomsFailedCount() {
        const count = Number(this.stats ? this.stats.roomsFailed : 0);
        return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      },

      roomsFailedText() {
        const count = this.roomsFailedCount();
        return count > 0 ? `${count} room(s) could not be checked and are omitted.` : "";
      },

      // CET in winter, CEST in summer — derived from the Vienna UTC offset
      // at midday on the selected day (Intl's short zone name is not
      // consistently CET/CEST across environments; it may give GMT+1).
      timezoneAbbrev() {
        const noonSec = isValidDayParam(this.day)
          ? viennaWallToEpochSec(`${this.day}T12:00`)
          : NaN;
        const date = new Date((Number.isFinite(noonSec) ? noonSec : Math.floor(Date.now() / 1000)) * 1000);
        const parts = viennaParts(date);
        const represented = utcFromParts(
          parts.year,
          parts.month,
          parts.day,
          parts.hour,
          parts.minute,
          parts.second,
        );
        const offsetSec = Math.round((represented - date.getTime()) / 1000);
        if (offsetSec === 3600) {
          return "CET";
        }
        if (offsetSec === 7200) {
          return "CEST";
        }
        const sign = offsetSec >= 0 ? "+" : "-";
        return `GMT${sign}${Math.abs(offsetSec) / 3600}`;
      },

      coverageText() {
        return `Data generated ${this.generatedLabel} · valid until ${this.horizonEndLabel}.`;
      },

      validationHintText() {
        if (!Number.isFinite(this.queryStartSec) || !Number.isFinite(this.queryEndSec)) {
          return "Please choose a valid day and time range.";
        }
        return "‘To’ must be later than ‘From’.";
      },

      outOfCoverageText() {
        if (this.horizonStartLabel && this.horizonEndLabel) {
          return (
            `Selected interval is outside the covered period. Room data covers ${this.horizonStartLabel} ` +
            `to ${this.horizonEndLabel}; please choose an interval inside the covered period.`
          );
        }
        if (this.horizonEndLabel) {
          return (
            `Selected interval is outside the covered period. Room data covers until ${this.horizonEndLabel}; ` +
            "please choose an interval inside the covered period."
          );
        }
        return "Selected interval is outside the covered period. Please choose an interval inside the covered period.";
      },

      canShowResults() {
        return Boolean(
          this.indexLoaded &&
          !this.loadingBuilding &&
          !this.rangeInvalid &&
          !this.dayDisplayInvalid &&
          !this.outOfCoverage &&
          !this.buildingError &&
          this.buildingCode &&
          this.loadedBuildingCode === this.buildingCode,
        );
      },

      statusText() {
        if (this.loadingIndex) {
          return "Loading building data…";
        }
        if (this.loadingBuilding) {
          return "Loading rooms…";
        }
        if (this.indexError || this.buildingError) {
          return "";
        }
        if (!this.indexLoaded) {
          return "Loading building data…";
        }
        if (this.dayDisplayInvalid || this.rangeInvalid || this.outOfCoverage) {
          return "";
        }
        if (this.buildingCode && this.loadedBuildingCode === this.buildingCode) {
          const filtered =
            String(this.text || "").trim() ||
            (Number(this.minCapacity) > 0) ||
            this.tuLearnFullOnly;
          return filtered
            ? `${this.results.length} room(s) match`
            : `${this.results.length} of ${this.rooms.length} rooms free`;
        }
        return "";
      },
    }));
  });
})();
