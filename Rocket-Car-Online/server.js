const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const https = require("https");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 25000,
  pingTimeout: 20000
});

const PORT = Number(process.env.PORT) || 3000;
const rooms = new Map();

const leaderboardFile =
  process.env.LEADERBOARD_FILE ||
  path.join(__dirname, "leaderboard.json");

const clubsFile =
  process.env.CLUBS_FILE ||
  path.join(__dirname, "clubs.json");

const leaderboard = new Map();
const onlinePlayers = new Map();
const clubs = new Map();

// Panel administratora
const bans = new Map();
const pendingCPGrants = new Map();
const pendingRPGrants = new Map();
let currentSeasonKey = "";
let announcements = [];

/*
  GITHUB PERSISTENCE
  Ustaw w Render -> Environment:
  GITHUB_TOKEN      = token GitHub z uprawnieniem Contents: Read and write
  GITHUB_OWNER      = imeixta6-bot
  GITHUB_REPO       = rocket-car-champion
  GITHUB_BRANCH     = main
  GITHUB_DATA_DIR   = Rocket-Car-Online

  Tokenu NIGDY nie wpisuj bezpośrednio do tego pliku ani na GitHub.
*/

const githubToken = process.env.GITHUB_TOKEN || "";
const githubOwner = process.env.GITHUB_OWNER || "";
const githubRepo = process.env.GITHUB_REPO || "";
const githubBranch = process.env.GITHUB_BRANCH || "main";

const githubDataDir = (process.env.GITHUB_DATA_DIR || "Rocket-Car-Online")
  .replace(/^\/+|\/+$/g, "");

const githubEnabled = Boolean(
  githubToken && githubOwner && githubRepo
);

function githubRequest(method, fileName, body) {
  return new Promise((resolve, reject) => {
    const filePath = [githubDataDir, fileName]
      .filter(Boolean)
      .join("/")
      .split("/")
      .map(encodeURIComponent)
      .join("/");

    const options = {
      hostname: "api.github.com",
      path: `/repos/${encodeURIComponent(githubOwner)}/${encodeURIComponent(githubRepo)}/contents/${filePath}`,
      method,
      headers: {
        "User-Agent": "Rocket-Car-Champion",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Authorization": `Bearer ${githubToken}`
      }
    };

    if (body) {
      options.headers["Content-Type"] = "application/json";
      options.headers["Content-Length"] =
        Buffer.byteLength(JSON.stringify(body));
    }

    const req = https.request(options, res => {
      let raw = "";

      res.setEncoding("utf8");
      res.on("data", chunk => raw += chunk);

      res.on("end", () => {
        let data = null;

        try {
          data = raw ? JSON.parse(raw) : null;
        } catch {
          return reject(
            new Error(`GitHub zwrócił nieprawidłową odpowiedź (${res.statusCode}).`)
          );
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve(data);
        }

        const error = new Error(
          data?.message || `GitHub API error ${res.statusCode}`
        );

        error.statusCode = res.statusCode;
        reject(error);
      });
    });

    req.on("error", reject);

    req.setTimeout(20000, () => {
      req.destroy(new Error("Timeout połączenia z GitHubem."));
    });

    if (body) req.write(JSON.stringify(body));

    req.end();
  });
}

async function githubReadJson(fileName) {
  try {
    const file = await githubRequest("GET", fileName);

    if (!file || !file.content) {
      throw new Error(`Plik ${fileName} jest pusty.`);
    }

    const decoded = Buffer
      .from(file.content.replace(/\n/g, ""), "base64")
      .toString("utf8");

    return JSON.parse(decoded);

  } catch (error) {
    if (error.statusCode === 404) return null;
    throw error;
  }
}

async function githubWriteJson(fileName, data) {
  const content = Buffer
    .from(JSON.stringify(data, null, 2), "utf8")
    .toString("base64");

  const message =
    `Aktualizacja ${fileName} - Rocket Car Champion`;

  let existing = null;

  try {
    existing = await githubRequest("GET", fileName);
  } catch (error) {
    if (error.statusCode !== 404) throw error;
  }

  const body = {
    message,
    content,
    branch: githubBranch
  };

  if (existing?.sha) {
    body.sha = existing.sha;
  }

  try {
    await githubRequest("PUT", fileName, body);

  } catch (error) {
    if (
      error.statusCode !== 409 &&
      error.statusCode !== 422
    ) {
      throw error;
    }

    const latest = await githubRequest("GET", fileName);

    if (!latest?.sha) throw error;

    body.sha = latest.sha;

    await githubRequest("PUT", fileName, body);
  }
}

function readLocalJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));

  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function writeLocalJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), {
    recursive: true
  });

  const tempFile = filePath + ".tmp";

  fs.writeFileSync(
    tempFile,
    JSON.stringify(data, null, 2),
    "utf8"
  );

  fs.renameSync(tempFile, filePath);
}

let leaderboardSaveQueue = Promise.resolve();
let clubsSaveQueue = Promise.resolve();
let adminSaveQueue = Promise.resolve();

function saveJson(fileName, filePath, data, kind) {
  if (!githubEnabled) {
    try {
      writeLocalJson(filePath, data);

    } catch (error) {
      console.error(
        `Nie udało się lokalnie zapisać ${kind}:`,
        error
      );
    }

    return;
  }

  const queueName =
    fileName === "leaderboard.json"
      ? "leaderboard"
      : (fileName === "clubs.json" ? "clubs" : "admin");

  if (queueName === "admin") {
    adminSaveQueue = adminSaveQueue
      .then(() => githubWriteJson(fileName, data))
      .catch(error => console.error(`Nie udało się zapisać ${kind} na GitHubie:`, error));
    return;
  }

  if (queueName === "leaderboard") {
    leaderboardSaveQueue = leaderboardSaveQueue
      .then(() => githubWriteJson(fileName, data))
      .catch(error => {
        console.error(
          `Nie udało się zapisać ${kind} na GitHubie:`,
          error
        );
      });

  } else {
    clubsSaveQueue = clubsSaveQueue
      .then(() => githubWriteJson(fileName, data))
      .catch(error => {
        console.error(
          `Nie udało się zapisać ${kind} na GitHubie:`,
          error
        );
      });
  }
}

/* =========================
   WCZYTYWANIE DANYCH
========================= */

function loadClubs(savedClubs) {
  if (!Array.isArray(savedClubs)) return;

  for (const club of savedClubs) {
    if (!club || typeof club.id !== "string") continue;

    clubs.set(club.id, {
      id: club.id,
      name: String(club.name || "Klub").slice(0, 28),
      description: String(club.description || "").slice(0, 180),

      fee: Math.max(
        0,
        Math.min(
          1000000,
          Math.floor(Number(club.fee) || 0)
        )
      ),

      treasury: Math.max(
        0,
        Math.floor(Number(club.treasury) || 0)
      ),

      ownerId: String(club.ownerId || ""),

      ownerName: String(
        club.ownerName || "GRACZ ROCKET CAR"
      ).slice(0, 24),

      members: Array.isArray(club.members)
        ? club.members
            .filter(m => m && typeof m.id === "string")
            .map(m => ({
              id: m.id,
              name: String(
                m.name || "GRACZ ROCKET CAR"
              ).slice(0, 24)
            }))
        : [],

      messages: Array.isArray(club.messages)
        ? club.messages.slice(-100)
        : []
    });
  }
}

function loadLeaderboard(saved) {
  if (!Array.isArray(saved)) return;

  for (const player of saved) {
    if (player && typeof player.id === "string") {
      leaderboard.set(player.id, {
        id: player.id,

        name: String(
          player.name || "GRACZ ROCKET CAR"
        ).slice(0, 24),

        rp: Math.max(
          0,
          Math.floor(Number(player.rp) || 0)
        ),

        updatedAt:
          Number(player.updatedAt) || Date.now(),

        seasonKey: String(player.seasonKey || "")
      });
    }
  }
}

function loadBans(saved) {
  if (!Array.isArray(saved)) return;
  for (const item of saved) {
    if (!item || typeof item.id !== "string") continue;
    bans.set(item.id, {
      id: item.id,
      name: String(item.name || "Gracz").slice(0, 24),
      reason: String(item.reason || "Brak powodu").slice(0, 180),
      at: Number(item.at) || Date.now()
    });
  }
}

function saveBans() {
  saveJson("bans.json", path.join(__dirname, "bans.json"), [...bans.values()], "banów");
}

function saveAnnouncements() {
  saveJson("announcements.json", path.join(__dirname, "announcements.json"), announcements.slice(-100), "ogłoszeń");
}

function saveCPGrants() {
  saveJson("cp-grants.json", path.join(__dirname, "cp-grants.json"), [...pendingCPGrants.values()], "przyznanych CP");
}

function loadCPGrants(saved) {
  if (!Array.isArray(saved)) return;
  for (const grant of saved) {
    if (!grant || typeof grant.id !== "string" || typeof grant.targetId !== "string") continue;
    const amount = Math.floor(Number(grant.amount));
    if (amount < 1 || amount > 1000000) continue;
    pendingCPGrants.set(grant.id, { id: grant.id, targetId: grant.targetId, amount, at: Number(grant.at) || Date.now() });
  }
}

function saveRPGrants() {
  saveJson("rp-grants.json", path.join(__dirname, "rp-grants.json"), [...pendingRPGrants.values()], "przyznanych RP");
}

function loadRPGrants(saved) {
  if (!Array.isArray(saved)) return;
  for (const grant of saved) {
    if (!grant || typeof grant.id !== "string" || typeof grant.targetId !== "string") continue;
    const amount = Math.floor(Number(grant.amount));
    if (amount < 1 || amount > 1000000) continue;
    pendingRPGrants.set(grant.id, { id: grant.id, targetId: grant.targetId, amount, at: Number(grant.at) || Date.now() });
  }
}

function getCurrentSeasonKey() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const localDate = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  const day = localDate.getUTCDay();
  localDate.setUTCDate(localDate.getUTCDate() - ((day + 6) % 7));
  return localDate.getUTCFullYear() + "-" +
    String(localDate.getUTCMonth() + 1).padStart(2, "0") + "-" +
    String(localDate.getUTCDate()).padStart(2, "0");
}

async function persistSeasonState() {
  const data = { weekKey: currentSeasonKey, updatedAt: Date.now() };
  if (githubEnabled) {
    await githubWriteJson("season.json", data);
  } else {
    writeLocalJson(path.join(__dirname, "season.json"), data);
  }
}

async function applySeasonReset(savedSeason) {
  const newSeasonKey = getCurrentSeasonKey();
  currentSeasonKey = newSeasonKey;

  let changed = false;
  let resetCount = 0;

  // Nie polegamy wyłącznie na season.json. Starsza wersja serwera
  // mogła zapisać sezon, zanim poprawnie wyzerowała globalny ranking.
  // Każdy gracz ma więc własny znacznik sezonu zapisany w leaderboard.json.
  for (const player of leaderboard.values()) {
    if (player.seasonKey !== newSeasonKey) {
      const nextRP = player.rp >= 800 ? 400 : 0;
      if (player.rp !== nextRP) player.rp = nextRP;
      player.seasonKey = newSeasonKey;
      player.updatedAt = Date.now();
      changed = true;
      resetCount++;
    }
  }

  // Zapisujemy cały ranking natychmiast, zanim serwer zacznie przyjmować
  // połączenia. Dzięki temu stare RP nie wróci po restarcie Rendera.
  if (changed) {
    const data = [...leaderboard.values()].sort((a, b) => b.rp - a.rp);
    if (githubEnabled) {
      await githubWriteJson("leaderboard.json", data);
    } else {
      writeLocalJson(leaderboardFile, data);
    }
  }

  if (!savedSeason || savedSeason.weekKey !== newSeasonKey) {
    await persistSeasonState();
  }

  console.log(`Sezon rankingu: ${currentSeasonKey}${changed ? ` — zaktualizowano ${resetCount} graczy` : " — bez zmian"}.`);
}

function adminPlayerList() {
  return [...leaderboard.values()].map(p => ({
    id: p.id,
    name: p.name,
    online: (onlinePlayers.get(p.id)?.size || 0) > 0,
    banned: bans.has(p.id)
  })).sort((a, b) => a.name.localeCompare(b.name, "pl"));
}

function clubSnapshot() {
  return [...clubs.values()].map(club => ({
    id: club.id,
    name: club.name,
    description: club.description,
    fee: club.fee,
    treasury: club.treasury,
    ownerName: club.ownerName,
    memberCount: club.members.length,
    members: club.members.map(m => m.name),
    memberIds: club.members.map(m => m.id),
    ownerId: club.ownerId,
    messages: club.messages.slice(-50)
  }));
}

function saveClubs() {
  saveJson(
    "clubs.json",
    clubsFile,
    [...clubs.values()],
    "klubów"
  );
}

function sendClubs() {
  io.emit("clubs:data", clubSnapshot());
}

let saveTimer = null;

function saveLeaderboard() {
  clearTimeout(saveTimer);

  saveTimer = setTimeout(() => {
    saveTimer = null;

    const data = [...leaderboard.values()]
      .sort((a, b) => b.rp - a.rp);

    saveJson(
      "leaderboard.json",
      leaderboardFile,
      data,
      "rankingu"
    );

  }, 300);
}

function leaderboardSnapshot() {
  return [...leaderboard.values()]
    .sort(
      (a, b) =>
        b.rp - a.rp ||
        a.name.localeCompare(b.name, "pl")
    )
    .map((player, index) => ({
      place: index + 1,
      name: player.name,
      rp: player.rp,
      online:
        (onlinePlayers.get(player.id)?.size || 0) > 0
    }));
}

function broadcastLeaderboard() {
  io.emit(
    "leaderboard:data",
    leaderboardSnapshot()
  );
}

function shutdown(signal) {
  console.log(
    `\nOtrzymano ${signal} – kończę pracę serwera.`
  );

  clearTimeout(saveTimer);

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

/* =========================
   HTTP
========================= */

// Jawna strona główna – / ma otwierać tę samą grę co /index.html.
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use(express.static(__dirname));

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "Rocket Car",
    rooms: rooms.size,
    clubs: clubs.size,
    storage: githubEnabled ? "github" : "local"
  });
});

/* =========================
   POKOJE MULTIPLAYER
========================= */

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

  let code;

  do {
    code = Array.from(
      { length: 5 },
      () =>
        chars[
          Math.floor(Math.random() * chars.length)
        ]
    ).join("");

  } while (rooms.has(code));

  return code;
}

function roomFor(socket) {
  return socket.data.room
    ? rooms.get(socket.data.room)
    : null;
}

function leaveRoom(socket) {
  const code = socket.data.room;

  if (!code) return;

  const room = rooms.get(code);

  socket.leave(code);
  socket.data.room = null;

  if (!room) return;

  room.players = room.players.filter(
    id => id !== socket.id
  );

  socket.to(code).emit("opponentLeft");

  if (room.players.length === 0) {
    rooms.delete(code);

  } else {
    io.to(code).emit(
      "playersUpdate",
      room.players.length
    );
  }
}

function joinAsPlayer(socket, code) {
  const room = rooms.get(code);

  if (
    !room ||
    room.players.length >= 2 ||
    room.players.includes(socket.id)
  ) {
    socket.emit(
      "roomError",
      "Pokój nie istnieje albo jest pełny."
    );

    return false;
  }

  leaveRoom(socket);

  room.players.push(socket.id);

  socket.data.room = code;
  socket.join(code);

  io.to(code).emit(
    "playersUpdate",
    room.players.length
  );

  if (room.players.length === 2) {
    const [hostId, guestId] = room.players;

    io.to(hostId).emit("matchFound", {
      role: "host",
      room: code
    });

    io.to(guestId).emit("matchFound", {
      role: "guest",
      room: code
    });

    io.to(code).emit("gameStart");

  } else {
    socket.emit("waitingForPlayer");
  }

  return true;
}

/* =========================
   SOCKET.IO
========================= */

io.on("connection", socket => {
  socket.data.room = null;
  socket.data.playerId = null;
  socket.data.playerName = "";
  socket.data.isAdmin = false;

  function requireAdmin() {
    if (!socket.data.isAdmin || socket.data.playerName !== "SzCzuRuŚ_EkSiaczEk__") {
      socket.emit("admin:error", "Brak uprawnień administratora.");
      return false;
    }
    return true;
  }

  socket.on("admin:getData", () => {
    if (!requireAdmin()) return;
    socket.emit("admin:data", {
      players: adminPlayerList(),
      bans: [...bans.values()],
      announcements: announcements.slice(-30)
    });
  });

  socket.on("admin:grantCP", payload => {
    if (!requireAdmin()) return;

    const targetId = String(payload?.targetId || "");
    const amount = Math.floor(Number(payload?.amount));
    const target = leaderboard.get(targetId);

    if (!target || !Number.isFinite(amount) || amount < 1 || amount > 1000000) {
      socket.emit("admin:actionResult", {
        ok: false,
        message: "Wybierz gracza i wpisz liczbę CP od 1 do 1 000 000."
      });
      return;
    }

    const grant = {
      id: crypto.randomBytes(12).toString("hex"),
      targetId,
      amount,
      at: Date.now()
    };

    pendingCPGrants.set(grant.id, grant);
    saveCPGrants();

    const sockets = onlinePlayers.get(targetId);

    if (sockets && sockets.size > 0) {
      for (const socketId of sockets) {
        io.to(socketId).emit("admin:cpGrant", grant);
      }

      socket.emit("admin:actionResult", {
        ok: true,
        message: `Przyznano ${amount} CP graczowi ${target.name}.`
      });

    } else {
      socket.emit("admin:actionResult", {
        ok: true,
        message: `Przygotowano ${amount} CP dla ${target.name}. Otrzyma je po następnym wejściu do gry.`
      });
    }
  });

  socket.on("admin:grantRP", payload => {
    if (!requireAdmin()) return;

    const targetId = String(payload?.targetId || "");
    const amount = Math.floor(Number(payload?.amount));
    const target = leaderboard.get(targetId);

    if (!target || !Number.isFinite(amount) || amount < 1 || amount > 1000000) {
      socket.emit("admin:actionResult", {
        ok: false,
        message: "Wybierz gracza i wpisz liczbę RP od 1 do 1 000 000."
      });
      return;
    }

    const grant = {
      id: crypto.randomBytes(12).toString("hex"),
      targetId,
      amount,
      at: Date.now()
    };

    pendingRPGrants.set(grant.id, grant);
    saveRPGrants();

    const sockets = onlinePlayers.get(targetId);
    if (sockets && sockets.size > 0) {
      for (const socketId of sockets) io.to(socketId).emit("admin:rpGrant", grant);
      socket.emit("admin:actionResult", {
        ok: true,
        message: `Przyznano ${amount} RP graczowi ${target.name}.`
      });
    } else {
      socket.emit("admin:actionResult", {
        ok: true,
        message: `Przygotowano ${amount} RP dla ${target.name}. Otrzyma je po następnym wejściu do gry.`
      });
    }
  });

  socket.on("admin:announcement", payload => {
    if (!requireAdmin()) return;

    const message = String(payload?.message || "")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 300);

    if (!message) {
      return socket.emit("admin:actionResult", {
        ok: false,
        message: "Wpisz treść ogłoszenia."
      });
    }

    const item = {
      id: crypto.randomBytes(8).toString("hex"),
      name: "ADMIN",
      message,
      at: Date.now()
    };

    announcements.push(item);
    announcements = announcements.slice(-100);
    saveAnnouncements();

    io.emit("global:announcement", item);

    socket.emit("admin:actionResult", {
      ok: true,
      message: "Ogłoszenie wysłane do wszystkich graczy."
    });
  });

  socket.on("admin:ban", payload => {
    if (!requireAdmin()) return;

    const targetId = String(payload?.targetId || "");
    const target = leaderboard.get(targetId);

    if (!target || targetId === socket.data.playerId) {
      return socket.emit("admin:actionResult", {
        ok: false,
        message: "Nie można zbanować wybranego gracza."
      });
    }

    const reason = String(payload?.reason || "Naruszenie zasad")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 180) || "Naruszenie zasad";

    bans.set(targetId, {
      id: targetId,
      name: target.name,
      reason,
      at: Date.now()
    });

    saveBans();

    const sockets = onlinePlayers.get(targetId);

    if (sockets) {
      for (const socketId of sockets) {
        io.to(socketId).emit("account:banned", { reason });

        setTimeout(() => {
          io.sockets.sockets.get(socketId)?.disconnect(true);
        }, 150);
      }
    }

    socket.emit("admin:actionResult", {
      ok: true,
      message: `Zbanowano gracza ${target.name}.`
    });

    socket.emit("admin:data", {
      players: adminPlayerList(),
      bans: [...bans.values()],
      announcements: announcements.slice(-30)
    });
  });

  socket.on("admin:unban", payload => {
    if (!requireAdmin()) return;

    const targetId = String(payload?.targetId || "");

    if (!bans.has(targetId)) {
      return socket.emit("admin:actionResult", {
        ok: false,
        message: "Ten gracz nie ma bana."
      });
    }

    bans.delete(targetId);
    saveBans();

    socket.emit("admin:actionResult", {
      ok: true,
      message: "Ban został zdjęty."
    });

    socket.emit("admin:data", {
      players: adminPlayerList(),
      bans: [...bans.values()],
      announcements: announcements.slice(-30)
    });
  });

  socket.on("admin:cpGrantAck", payload => {
    const grantId = String(payload?.id || "");
    const grant = pendingCPGrants.get(grantId);

    if (!grant || grant.targetId !== socket.data.playerId) return;

    pendingCPGrants.delete(grantId);
    saveCPGrants();
  });

  socket.on("admin:rpGrantAck", payload => {
    const grantId = String(payload?.id || "");
    const grant = pendingRPGrants.get(grantId);
    if (!grant || grant.targetId !== socket.data.playerId) return;
    pendingRPGrants.delete(grantId);
    saveRPGrants();
  });

  /* RANKING */

  socket.on("leaderboard:sync", payload => {
    if (!payload || typeof payload !== "object") {
      return;
    }

    const id = String(payload.id || "")
      .trim()
      .slice(0, 80);

    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) {
      return;
    }

    const name = String(
      payload.name || "GRACZ ROCKET CAR"
    )
      .replace(/[<>\\]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24) || "GRACZ ROCKET CAR";

    if (bans.has(id)) {
      socket.emit("account:banned", {
        reason: bans.get(id).reason
      });

      setTimeout(() => socket.disconnect(true), 100);
      return;
    }

    socket.data.playerName = name;
    socket.data.isAdmin = name === "SzCzuRuŚ_EkSiaczEk__";

    const previous = leaderboard.get(id);
    const clientSeasonKey = String(payload.seasonKey || "");
    const incomingRP = Math.max(
      0,
      Math.min(100000000, Math.floor(Number(payload.rp) || 0))
    );

    // Wynik z przeglądarki przyjmujemy tylko wtedy, gdy klient zgłasza
    // aktualny sezon. W przeciwnym razie zachowujemy serwerowy wynik,
    // a dla nowego wpisu ustawiamy 0 — nigdy nie odtwarzamy starego RP.
    const rp = clientSeasonKey === currentSeasonKey
      ? incomingRP
      : (previous ? previous.rp : 0);

    const changed =
      !previous ||
      previous.name !== name ||
      previous.rp !== rp ||
      previous.seasonKey !== currentSeasonKey;

    leaderboard.set(id, {
      id,
      name,
      rp,
      updatedAt: Date.now(),
      seasonKey: currentSeasonKey
    });

    socket.data.playerId = id;

    if (!onlinePlayers.has(id)) {
      onlinePlayers.set(id, new Set());
    }

    onlinePlayers.get(id).add(socket.id);

    if (socket.data.isAdmin) {
      socket.emit("admin:data", {
        players: adminPlayerList(),
        bans: [...bans.values()],
        announcements: announcements.slice(-30)
      });
    }

    for (const grant of pendingCPGrants.values()) {
      if (grant.targetId === id) socket.emit("admin:cpGrant", grant);
    }
    for (const grant of pendingRPGrants.values()) {
      if (grant.targetId === id) socket.emit("admin:rpGrant", grant);
    }
    socket.emit("leaderboard:season", { seasonKey: currentSeasonKey, rp });

    socket.emit("global:history", announcements.slice(-10));

    if (changed) {
      saveLeaderboard();
      broadcastLeaderboard();
    }
  });

  socket.on("leaderboard:get", () => {
    socket.emit(
      "leaderboard:data",
      leaderboardSnapshot()
    );
  });

  /* =========================
     KLUBY
  ========================= */

  socket.on("clubs:get", () => {
    socket.emit("clubs:data", clubSnapshot());
  });

  /* TWORZENIE KLUBU */

  socket.on("clubs:create", payload => {
    const playerId = socket.data.playerId;

    if (!playerId) {
      return socket.emit(
        "clubs:error",
        "Poczekaj na połączenie z profilem gracza."
      );
    }

    const name = String(payload?.name || "")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 28);

    const description = String(
      payload?.description || ""
    )
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 180);

    if (name.length < 3) {
      return socket.emit(
        "clubs:error",
        "Nazwa klubu musi mieć co najmniej 3 znaki."
      );
    }

    if (
      [...clubs.values()].some(
        club =>
          club.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      return socket.emit(
        "clubs:error",
        "Klub o takiej nazwie już istnieje."
      );
    }

    if (
      [...clubs.values()].some(
        club =>
          club.members.some(
            member => member.id === playerId
          )
      )
    ) {
      return socket.emit(
        "clubs:error",
        "Najpierw opuść obecny klub."
      );
    }

    const playerName = String(
      payload?.playerName || "GRACZ ROCKET CAR"
    ).slice(0, 24);

    const club = {
      id: crypto.randomBytes(8).toString("hex"),
      name,
      description,
      fee: 0,
      treasury: 0,
      ownerId: playerId,
      ownerName: playerName,

      members: [
        {
          id: playerId,
          name: playerName
        }
      ],

      messages: []
    };

    clubs.set(club.id, club);

    saveClubs();
    sendClubs();

    socket.emit("clubs:success", {
      message: "Utworzono klub!"
    });
  });

  /* DOŁĄCZANIE DO KLUBU */

  socket.on("clubs:join", payload => {
    const playerId = socket.data.playerId;

    const club = clubs.get(
      String(payload?.clubId || "")
    );

    if (!playerId || !club) {
      return socket.emit(
        "clubs:error",
        "Nie znaleziono klubu."
      );
    }

    if (
      [...clubs.values()].some(
        c =>
          c.members.some(
            member => member.id === playerId
          )
      )
    ) {
      return socket.emit(
        "clubs:error",
        "Możesz należeć tylko do jednego klubu."
      );
    }

    const cp = Math.max(
      0,
      Math.floor(Number(payload?.cpBalance) || 0)
    );

    if (cp < club.fee) {
      return socket.emit(
        "clubs:error",
        "Nie masz wystarczającej liczby Champion Points."
      );
    }

    const playerName = String(
      payload?.playerName || "GRACZ ROCKET CAR"
    ).slice(0, 24);

    club.members.push({
      id: playerId,
      name: playerName
    });

    club.treasury += club.fee;

    saveClubs();
    sendClubs();

    socket.emit("clubs:success", {
      message: "Dołączono do klubu!",
      cpBalance: cp - club.fee
    });
  });

  /* USTAWIENIA KLUBU */

  socket.on("clubs:update", payload => {
    const playerId = socket.data.playerId;

    const club = clubs.get(
      String(payload?.clubId || "")
    );

    if (!club || club.ownerId !== playerId) {
      return socket.emit(
        "clubs:error",
        "Tylko właściciel może zmieniać ustawienia klubu."
      );
    }

    const name = String(payload?.name || "")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 28);

    if (name.length < 3) {
      return socket.emit(
        "clubs:error",
        "Nazwa musi mieć co najmniej 3 znaki."
      );
    }

    if (
      [...clubs.values()].some(
        c =>
          c.id !== club.id &&
          c.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      return socket.emit(
        "clubs:error",
        "Taka nazwa jest już zajęta."
      );
    }

    club.name = name;

    club.description = String(
      payload?.description || ""
    )
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 180);

    club.fee = Math.max(
      0,
      Math.min(
        1000000,
        Math.floor(Number(payload?.fee) || 0)
      )
    );

    saveClubs();
    sendClubs();

    socket.emit("clubs:success", {
      message: "Zapisano ustawienia klubu."
    });
  });

  /* CZAT KLUBOWY */

  socket.on("clubs:chat", payload => {
    const playerId = socket.data.playerId;

    const club = clubs.get(
      String(payload?.clubId || "")
    );

    if (
      !club ||
      !club.members.some(
        member => member.id === playerId
      )
    ) {
      return socket.emit(
        "clubs:error",
        "Czat jest dostępny tylko dla członków klubu."
      );
    }

    const message = String(
      payload?.message || ""
    )
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 300);

    if (!message) return;

    const member = club.members.find(
      m => m.id === playerId
    );

    const chatMessage = {
      name: member.name,
      message,
      at: Date.now()
    };

    club.messages.push(chatMessage);
    club.messages = club.messages.slice(-100);

    saveClubs();

    io.emit("clubs:chat-message", {
      clubId: club.id,
      item: chatMessage
    });
  });

  /* OPUSZCZANIE KLUBU */

  socket.on("clubs:leave", () => {
    const playerId = socket.data.playerId;

    const club = [...clubs.values()].find(
      c =>
        c.members.some(
          member => member.id === playerId
        )
    );

    if (!club) return;

    if (club.ownerId === playerId) {
      if (club.members.length > 1) {
        const nextOwner = club.members.find(
          member => member.id !== playerId
        );

        club.ownerId = nextOwner.id;
        club.ownerName = nextOwner.name;

      } else {
        clubs.delete(club.id);
      }
    }

    if (clubs.has(club.id)) {
      club.members = club.members.filter(
        member => member.id !== playerId
      );
    }

    saveClubs();
    sendClubs();

    socket.emit("clubs:success", {
      message: "Opuściłeś klub."
    });
  });

  /* =========================
     MULTIPLAYER
  ========================= */

  socket.on("createRoom", () => {
    leaveRoom(socket);

    const code = makeCode();

    rooms.set(code, {
      players: [socket.id]
    });

    socket.data.room = code;
    socket.join(code);

    socket.emit("roomCreated", code);
    socket.emit("playersUpdate", 1);
    socket.emit("waitingForPlayer");
  });

  socket.on("joinRoom", rawCode => {
    const code = String(rawCode || "")
      .trim()
      .toUpperCase();

    if (!code) {
      return socket.emit(
        "roomError",
        "Wpisz kod pokoju."
      );
    }

    joinAsPlayer(socket, code);
  });

  socket.on("quickJoin", () => {
    leaveRoom(socket);

    for (const [code, room] of rooms) {
      if (
        room.players.length === 1 &&
        room.players[0] !== socket.id
      ) {
        if (joinAsPlayer(socket, code)) return;
      }
    }

    const code = makeCode();

    rooms.set(code, {
      players: [socket.id]
    });

    socket.data.room = code;
    socket.join(code);

    socket.emit("roomCreated", code);
    socket.emit("playersUpdate", 1);
    socket.emit("waitingForPlayer");
  });

  socket.on("playerUpdate", data => {
    const room = roomFor(socket);

    if (room && room.players.length === 2) {
      socket
        .to(socket.data.room)
        .emit("opponentUpdate", data);
    }
  });

  socket.on("gameState", data => {
    const room = roomFor(socket);

    if (room && room.players.length === 2) {
      socket
        .to(socket.data.room)
        .emit("gameState", data);
    }
  });

  /* =========================
     ROZŁĄCZENIE
  ========================= */

  socket.on("disconnect", () => {
    leaveRoom(socket);

    const id = socket.data.playerId;

    if (id && onlinePlayers.has(id)) {
      const sockets = onlinePlayers.get(id);

      sockets.delete(socket.id);

      if (sockets.size === 0) {
        onlinePlayers.delete(id);
      }

      broadcastLeaderboard();
    }
  });
});

/* =========================
   START SERWERA
========================= */

async function startServer() {
  if (githubEnabled) {
    console.log("Włączono trwały zapis GitHub.");

    try {
      let savedLeaderboard =
        await githubReadJson("leaderboard.json");

      let savedClubs =
        await githubReadJson("clubs.json");

      let savedBans =
        await githubReadJson("bans.json");

      let savedAnnouncements =
        await githubReadJson("announcements.json");

      let savedCPGrants =
        await githubReadJson("cp-grants.json");

      let savedRPGrants =
        await githubReadJson("rp-grants.json");

      let savedSeason =
        await githubReadJson("season.json");

      if (savedLeaderboard === null) {
        savedLeaderboard =
          readLocalJson(leaderboardFile) || [];

        await githubWriteJson(
          "leaderboard.json",
          savedLeaderboard
        );
      }

      if (savedClubs === null) {
        savedClubs =
          readLocalJson(clubsFile) || [];

        await githubWriteJson(
          "clubs.json",
          savedClubs
        );
      }

      loadLeaderboard(savedLeaderboard);
      loadClubs(savedClubs);
      loadBans(savedBans || []);

      announcements = Array.isArray(savedAnnouncements)
        ? savedAnnouncements.slice(-100)
        : [];

      loadCPGrants(savedCPGrants || []);
      loadRPGrants(savedRPGrants || []);
      await applySeasonReset(savedSeason);

      console.log(
        `Wczytano ranking: ${leaderboard.size} graczy.`
      );

      console.log(
        `Wczytano kluby: ${clubs.size}.`
      );

    } catch (error) {
      console.error(
        "BŁĄD GITHUB – serwer nie wystartuje, aby nie nadpisać danych:",
        error.message
      );

      process.exit(1);
      return;
    }

  } else {
    console.warn(
      "UWAGA: brak ustawień GitHub. Używany jest lokalny zapis, który na Render Free może być nietrwały."
    );

    try {
      loadLeaderboard(
        readLocalJson(leaderboardFile) || []
      );

      loadClubs(
        readLocalJson(clubsFile) || []
      );

      loadBans(
        readLocalJson(path.join(__dirname, "bans.json")) || []
      );

      announcements =
        readLocalJson(path.join(__dirname, "announcements.json")) || [];

      loadCPGrants(
        readLocalJson(path.join(__dirname, "cp-grants.json")) || []
      );
      loadRPGrants(
        readLocalJson(path.join(__dirname, "rp-grants.json")) || []
      );
      await applySeasonReset(readLocalJson(path.join(__dirname, "season.json")));

    } catch (error) {
      console.error(
        "Nie udało się wczytać lokalnych danych:",
        error
      );
    }
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log("");
    console.log("🚀 Rocket Car 3D – serwer działa!");
    console.log(`Port: ${PORT}`);

    console.log(
      `Zapis danych: ${githubEnabled ? "GitHub" : "lokalny"}`
    );

    console.log("");
  });
}

startServer();
