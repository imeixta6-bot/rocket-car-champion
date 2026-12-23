
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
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
const leaderboard = new Map();
const onlinePlayers = new Map();

const leaderboardFile =
  process.env.LEADERBOARD_FILE ||
  path.join(__dirname, "leaderboard.json");

// Ustawienia GitHub
const githubToken = process.env.GITHUB_TOKEN;
const githubRepository =
  process.env.GITHUB_REPOSITORY ||
  "imeixta6-bot/rocket-car-champion";
const githubBranch =
  process.env.GITHUB_BRANCH || "main";
const githubFilePath =
  process.env.GITHUB_FILE_PATH ||
  "Rocket-Car-Online/leaderboard.json";

const githubEnabled = Boolean(githubToken);

function githubUrl() {
  const encodedPath = githubFilePath
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  return `https://api.github.com/repos/${githubRepository}/contents/${encodedPath}`;
}

function githubHeaders() {
  return {
    "Authorization": `Bearer ${githubToken}`,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Rocket-Car-Champion"
  };
}

function cleanPlayer(player) {
  if (!player || typeof player.id !== "string") {
    return null;
  }

  return {
    id: player.id,
    name: String(player.name || "GRACZ ROCKET CAR").slice(0, 24),
    rp: Math.max(0, Math.floor(Number(player.rp) || 0)),
    updatedAt: Number(player.updatedAt) || Date.now()
  };
}

function loadPlayers(data) {
  if (!Array.isArray(data)) {
    throw new Error("Nieprawidłowy format rankingu.");
  }

  for (const item of data) {
    const player = cleanPlayer(item);

    if (player) {
      leaderboard.set(player.id, player);
    }
  }
}

function getLeaderboardData() {
  return [...leaderboard.values()]
    .sort((a, b) => b.rp - a.rp);
}

// Odczyt rankingu z GitHub
async function loadFromGitHub() {
  const response = await fetch(
    `${githubUrl()}?ref=${encodeURIComponent(githubBranch)}`,
    { headers: githubHeaders() }
  );

  if (response.status === 404) {
    console.log("Nie ma jeszcze pliku rankingu na GitHub.");
    return null;
  }

  if (!response.ok) {
    throw new Error(
      `GitHub odczyt: ${response.status} ${await response.text()}`
    );
  }

  const file = await response.json();
  const content = Buffer
    .from(file.content, "base64")
    .toString("utf8");

  const data = JSON.parse(content);

  if (!Array.isArray(data)) {
    throw new Error("Plik rankingu na GitHub ma zły format.");
  }

  return {
    data,
    sha: file.sha
  };
}

// Zapis rankingu na GitHub
async function saveToGitHub() {
  if (!githubEnabled) return;

  const data = getLeaderboardData();

  // Pobierz aktualne SHA pliku, potrzebne do aktualizacji
  const currentResponse = await fetch(
    `${githubUrl()}?ref=${encodeURIComponent(githubBranch)}`,
    { headers: githubHeaders() }
  );

  let sha;

  if (currentResponse.ok) {
    const currentFile = await currentResponse.json();
    sha = currentFile.sha;
  } else if (currentResponse.status !== 404) {
    throw new Error(
      `GitHub sprawdzanie pliku: ${currentResponse.status} ${await currentResponse.text()}`
    );
  }

  const body = {
    message: "Aktualizacja rankingu Rocket Car",
    content: Buffer
      .from(JSON.stringify(data, null, 2))
      .toString("base64"),
    branch: githubBranch
  };

  if (sha) {
    body.sha = sha;
  }

  const response = await fetch(githubUrl(), {
    method: "PUT",
    headers: {
      ...githubHeaders(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(
      `GitHub zapis: ${response.status} ${await response.text()}`
    );
  }

  console.log("Ranking zapisany na GitHub. Graczy:", data.length);
}

// Lokalny zapis awaryjny
function saveLocal() {
  try {
    fs.mkdirSync(path.dirname(leaderboardFile), {
      recursive: true
    });

    const tempFile = leaderboardFile + ".tmp";

    fs.writeFileSync(
      tempFile,
      JSON.stringify(getLeaderboardData(), null, 2),
      "utf8"
    );

    fs.renameSync(tempFile, leaderboardFile);
  } catch (error) {
    console.error("Błąd lokalnego zapisu:", error);
  }
}

// Kolejkowanie zapisów, aby nie nadpisywały się nawzajem
let saveTimer = null;
let saveChain = Promise.resolve();

function saveLeaderboard() {
  saveLocal();

  clearTimeout(saveTimer);

  saveTimer = setTimeout(() => {
    saveTimer = null;

    if (!githubEnabled) return;

    saveChain = saveChain
      .then(() => saveToGitHub())
      .catch(error => {
        console.error("Nie udało się zapisać rankingu na GitHub:", error);

        // Spróbuj ponownie po 15 sekundach
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveLeaderboard, 15000);
      });
  }, 1000);
}

// Wczytywanie danych przed uruchomieniem serwera
async function initializeLeaderboard() {
  if (githubEnabled) {
    console.log("Wczytywanie rankingu z GitHub...");

    const result = await loadFromGitHub();

    if (result) {
      loadPlayers(result.data);
      console.log("Wczytano z GitHub graczy:", leaderboard.size);
    } else {
      console.log("Tworzę pierwszy ranking na GitHub...");
      await saveToGitHub();
    }

    return;
  }

  console.log("Brak GITHUB_TOKEN – używam lokalnego pliku.");

  try {
    const saved = JSON.parse(
      fs.readFileSync(leaderboardFile, "utf8")
    );

    loadPlayers(saved);
    console.log("Wczytano lokalnych graczy:", leaderboard.size);
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
}

function leaderboardSnapshot() {
  return [...leaderboard.values()]
    .sort((a, b) =>
      b.rp - a.rp || a.name.localeCompare(b.name, "pl")
    )
    .map((player, index) => ({
      place: index + 1,
      name: player.name,
      rp: player.rp,
      online: (onlinePlayers.get(player.id)?.size || 0) > 0
    }));
}

function broadcastLeaderboard() {
  io.emit("leaderboard:data", leaderboardSnapshot());
}

app.use(express.static(__dirname));

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "Rocket Car 3D",
    rooms: rooms.size,
    players: leaderboard.size,
    storage: githubEnabled ? "github" : "local"
  });
});

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;

  do {
    code = Array.from(
      { length: 5 },
      () => chars[Math.floor(Math.random() * chars.length)]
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

  room.players = room.players.filter(id => id !== socket.id);

  socket.to(code).emit("opponentLeft");

  if (room.players.length === 0) {
    rooms.delete(code);
  } else {
    io.to(code).emit("playersUpdate", room.players.length);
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

  io.to(code).emit("playersUpdate", room.players.length);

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

io.on("connection", socket => {
  socket.data.room = null;
  socket.data.playerId = null;

  // Synchronizacja rankingu
  socket.on("leaderboard:sync", payload => {
    if (!payload || typeof payload !== "object") return;

    const id = String(payload.id || "")
      .trim()
      .slice(0, 80);

    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) return;

    const name = String(
      payload.name || "GRACZ ROCKET CAR"
    )
      .replace(/[<>\\]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24) || "GRACZ ROCKET CAR";

    const rp = Math.max(
      0,
      Math.min(
        100000000,
        Math.floor(Number(payload.rp) || 0)
      )
    );

    const previous = leaderboard.get(id);

    const changed =
      !previous ||
      previous.name !== name ||
      previous.rp !== rp;

    leaderboard.set(id, {
      id,
      name,
      rp,
      updatedAt: Date.now()
    });

    socket.data.playerId = id;

    if (!onlinePlayers.has(id)) {
      onlinePlayers.set(id, new Set());
    }

    onlinePlayers.get(id).add(socket.id);

    if (changed) {
      saveLeaderboard();
      broadcastLeaderboard();
    }
  });

  // Pobieranie rankingu
  socket.on("leaderboard:get", () => {
    socket.emit(
      "leaderboard:data",
      leaderboardSnapshot()
    );
  });

  // Tworzenie pokoju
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

  // Dołączanie do pokoju
  socket.on("joinRoom", rawCode => {
    const code = String(rawCode || "")
      .trim()
      .toUpperCase();

    if (!code) {
      return socket.emit("roomError", "Wpisz kod pokoju.");
    }

    joinAsPlayer(socket, code);
  });

  // Szybka gra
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

  // Aktualizacja samochodu
  socket.on("playerUpdate", data => {
    const room = roomFor(socket);

    if (room && room.players.length === 2) {
      socket.to(socket.data.room).emit(
        "opponentUpdate",
        data
      );
    }
  });

  // Synchronizacja stanu gry
  socket.on("gameState", data => {
    const room = roomFor(socket);

    if (room && room.players.length === 2) {
      socket.to(socket.data.room).emit(
        "gameState",
        data
      );
    }
  });

  // Rozłączenie gracza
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

// Bezpieczne zamykanie
async function shutdown(signal) {
  console.log(`Otrzymano ${signal} – zapisuję ranking...`);

  clearTimeout(saveTimer);

  if (githubEnabled) {
    saveChain = saveChain.then(() => saveToGitHub());
    await saveChain.catch(error =>
      console.error("Końcowy zapis nie powiódł się:", error)
    );
  } else {
    saveLocal();
  }

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Start
initializeLeaderboard()
  .then(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log("");
      console.log("Rocket Car 3D – serwer działa!");
      console.log("Liczba zapisanych graczy:", leaderboard.size);
      console.log("Magazyn rankingu:", githubEnabled ? "GitHub" : "lokalny plik");
      console.log("Repozytorium:", githubRepository);
      console.log("Plik rankingu:", githubFilePath);
      console.log("Port:", PORT);
      console.log("");
    });
  })
  .catch(error => {
    console.error("Nie udało się uruchomić serwera:", error);
    process.exit(1);
  });
