(function () {
  "use strict";

  const TIME_ZONE = "Europe/Vienna";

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
  const TIER_BADGE_CLASS = {
    full: "room-tu-learn",
    partly: "room-tu-learn-partly",
    none: "",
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

  function defaultWallRange() {
    const parts = viennaParts(new Date());
    // Wall-clock arithmetic via UTC components: Date.UTC normalizes overflow
    // (e.g. hour 24, month ends), which keeps the +1h / +3h result sensible.
    const startMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour + 1, 0, 0, 0);
    const endMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour + 3, 0, 0, 0);
    return { start: formatWallFromUtcMs(startMs), end: formatWallFromUtcMs(endMs) };
  }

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

    // Iterative offset method (like the prototype server): guess UTC, find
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

  document.addEventListener("alpine:init", () => {
    const params = new URLSearchParams(window.location.search);
    const defaults = defaultWallRange();

    const startParam = params.get("start");
    const endParam = params.get("end");
    const start = startParam && Number.isFinite(viennaWallToEpochSec(startParam)) ? startParam : defaults.start;
    const end = endParam && Number.isFinite(viennaWallToEpochSec(endParam)) ? endParam : defaults.end;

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
      start: start,
      end: end,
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
      rangeInvalid: false,
      outOfCoverage: false,
      holidayInRange: false,

      init() {
        this.$watch("buildingCode", (value) => {
          this.syncUrl();
          if (value) {
            this.loadBuilding(value);
          } else {
            this.recompute();
          }
        });
        this.$watch("start", () => {
          this.syncUrl();
          this.recompute();
        });
        this.$watch("end", () => {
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

        this.loadIndex();
      },

      syncUrl() {
        try {
          const next = new URLSearchParams();
          if (this.buildingCode) {
            next.set("building", this.buildingCode);
          }
          if (this.start) {
            next.set("start", this.start);
          }
          if (this.end) {
            next.set("end", this.end);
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
          const response = await fetch("data/index.json");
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
        const path = file.startsWith("data/") ? file : `data/${file.replace(/^\/+/, "")}`;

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

      recompute() {
        const queryStart = viennaWallToEpochSec(this.start || "");
        const queryEnd = viennaWallToEpochSec(this.end || "");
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

      coverageText() {
        return `Room data generated ${this.generatedLabel} · covers until ${this.horizonEndLabel}.`;
      },

      validationHintText() {
        if (!Number.isFinite(this.queryStartSec) || !Number.isFinite(this.queryEndSec)) {
          return "Please choose a valid start and end time.";
        }
        return "End must be later than start.";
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
        if (this.rangeInvalid || this.outOfCoverage) {
          return "";
        }
        if (this.buildingCode && this.loadedBuildingCode === this.buildingCode) {
          return `${this.results.length} of ${this.rooms.length} rooms in this building are free for the selected interval.`;
        }
        return "";
      },
    }));
  });
})();
