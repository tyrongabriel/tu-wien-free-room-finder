const form = document.querySelector("#search-form");
const buildingSelect = document.querySelector("#building");
const startInput = document.querySelector("#start");
const endInput = document.querySelector("#end");
const searchButton = document.querySelector("#search");
const cancelButton = document.querySelector("#cancel");
const statusElement = document.querySelector("#status");
const errorElement = document.querySelector("#error");
const resultsSection = document.querySelector("#results-section");
const resultsBody = document.querySelector("#results-body");
const summaryElement = document.querySelector("#summary");
const failuresElement = document.querySelector("#failures");
const emptyElement = document.querySelector("#empty");

const state = {
  buildings: [],
  controller: null,
  searchId: 0,
};

function viennaToday() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Vienna",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function setDefaults() {
  const today = viennaToday();
  startInput.value = `${today}T13:00`;
  endInput.value = `${today}T17:00`;
}

function showError(message) {
  errorElement.textContent = message;
  errorElement.hidden = !message;
}

function setLoading(loading) {
  searchButton.disabled = loading || state.buildings.length === 0;
  cancelButton.hidden = !loading;
  form.setAttribute("aria-busy", String(loading));
}

function errorMessage(payload, fallback) {
  return payload?.error?.message || fallback;
}

function makeCell(text) {
  const cell = document.createElement("td");
  cell.textContent = text;
  return cell;
}

function makeBadge(room) {
  const badge = document.createElement("span");
  badge.className = "badge";
  if (room.kind === "roomTUlearn") {
    badge.classList.add("room-tu-learn");
    badge.textContent = "roomTUlearn";
  } else {
    badge.textContent = "No TISS occupancy";
  }
  return badge;
}

function makeLinks(room) {
  const container = document.createElement("div");
  container.className = "links";

  const schedule = document.createElement("a");
  schedule.href = room.scheduleUrl;
  schedule.target = "_blank";
  schedule.rel = "noopener";
  schedule.textContent = "TISS schedule";

  const maps = document.createElement("a");
  maps.href = room.mapsUrl;
  maps.target = "_blank";
  maps.rel = "noopener";
  maps.textContent = "TU Maps";

  container.append(schedule, maps);
  return container;
}

function renderResults(data) {
  resultsBody.replaceChildren();
  summaryElement.textContent = `${data.stats.available} of ${data.stats.active} active rooms free (${data.stats.total} rooms in TISS).`;

  if (data.failures.length > 0) {
    const codes = data.failures.map((failure) => failure.code).join(", ");
    failuresElement.textContent = `${data.failures.length} room check(s) failed: ${codes}. Results may be incomplete.`;
    failuresElement.hidden = false;
  } else {
    failuresElement.hidden = true;
    failuresElement.textContent = "";
  }

  for (const room of data.rooms) {
    const row = document.createElement("tr");
    row.append(
      makeCell(room.name),
      makeCell(room.roomNumber && room.roomNumber !== room.code ? `${room.roomNumber} (${room.code})` : room.code),
      makeCell(String(room.capacity)),
      makeCell(room.address),
      makeCell(room.mode),
    );

    const availabilityCell = document.createElement("td");
    availabilityCell.append(makeBadge(room));
    row.append(availabilityCell);

    const linksCell = document.createElement("td");
    linksCell.append(makeLinks(room));
    row.append(linksCell);

    resultsBody.append(row);
  }

  const hasRooms = data.rooms.length > 0;
  resultsSection.hidden = !hasRooms;
  emptyElement.hidden = hasRooms;
}

async function loadBuildings() {
  try {
    const response = await fetch("/api/buildings");
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(errorMessage(payload, "Could not load buildings."));
    }

    state.buildings = payload.buildings;
    buildingSelect.replaceChildren();

    for (const building of state.buildings) {
      const option = document.createElement("option");
      option.value = building.code;
      option.textContent = building.name;
      buildingSelect.append(option);
    }

    const preferred = state.buildings.find((building) => building.code === "AA");
    if (preferred) {
      buildingSelect.value = "AA";
    } else if (state.buildings.length > 0) {
      buildingSelect.selectedIndex = 0;
    }

    buildingSelect.disabled = state.buildings.length === 0;
    searchButton.disabled = state.buildings.length === 0;
    statusElement.textContent = state.buildings.length > 0 ? "Choose a building and time range." : "No buildings available.";
  } catch (error) {
    statusElement.textContent = "";
    showError(error.message || "Could not load buildings.");
    buildingSelect.disabled = true;
    searchButton.disabled = true;
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");

  if (!startInput.value || !endInput.value || endInput.value <= startInput.value) {
    showError("End must be later than start.");
    return;
  }

  state.controller?.abort();
  const searchId = ++state.searchId;
  const controller = new AbortController();
  state.controller = controller;

  setLoading(true);
  statusElement.textContent = "Searching TISS room schedules…";
  resultsSection.hidden = true;
  emptyElement.hidden = true;

  const params = new URLSearchParams({
    building: buildingSelect.value,
    start: startInput.value,
    end: endInput.value,
  });

  try {
    const response = await fetch(`/api/availability?${params}`, { signal: controller.signal });
    const payload = await response.json();
    if (!response.ok) {
      throw new Error(errorMessage(payload, "Room search failed."));
    }
    if (searchId !== state.searchId) {
      return;
    }

    renderResults(payload);
    statusElement.textContent = "Search complete.";
  } catch (error) {
    if (searchId !== state.searchId) {
      return;
    }
    if (error.name === "AbortError") {
      statusElement.textContent = "Search cancelled.";
    } else {
      statusElement.textContent = "";
      showError(error.message || "Room search failed.");
    }
  } finally {
    if (searchId === state.searchId) {
      setLoading(false);
      state.controller = null;
    }
  }
});

cancelButton.addEventListener("click", () => {
  state.controller?.abort();
});

setDefaults();
loadBuildings();
