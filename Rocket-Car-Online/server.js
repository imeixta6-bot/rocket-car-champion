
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

// Na Render ustaw LEADERBOARD_FILE=/var/data/leaderboard.json
const leaderboardFile =
  process.env.LEADERBOARD_FILE ||
  path.join(__dirname, "leaderboard.json");

const leaderboard = new Map();
const onlinePlayers = new Map();

// Wczytywanie zapisanego rankingu
try {
  const saved = JSON.parse(fs.readFileSync(leaderboardFile, "utf8"));

  if (Array.isArray(saved)) {
    for (const player of saved) {
      if (player && typeof player.id === "string") {
        leaderboard.set(player.id, {
          id: player.id,
          name: String(player.name || "GRACZ ROCKET CAR").slice(0, 24),
          rp: Math.max(0, Math.floor(Number(player.rp) || 0)),
          updatedAt: Number(player.updatedAt) || Date.now()
        });
      }
    }
  }

  console.log("Wczytano graczy:", leaderboard.size);

} catch (error) {
  if (error.code !== "ENOENT") {
    console.error("Nie udało się wczytać rankingu:", error);
  }
}

// Zapisywanie rankingu
let saveTimer = null;

function writeLeaderboardNow() {
  const data = [...leaderboard.values()]
    .sort((a, b) => b.rp - a.rp);

  const dir = path.dirname(leaderboardFile);
  const tempFile = leaderboardFile + ".tmp";

  try {
    fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(
      tempFile,
      JSON.stringify(data, null, 2),
      "utf8"
    );

    fs.renameSync(tempFile, leaderboardFile);

  } catch (error) {
    console.error("Nie udało się zapisać rankingu:", error);
  }
}

function saveLeaderboard() {
  clearTimeout(saveTimer);

  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeLeaderboardNow();
  }, 100);
}

// Zapis podczas zamykania serwera
function shutdown(signal) {
  console.log(`\nOtrzymano ${signal} – zapisuję ranking...`);

  clearTimeout(saveTimer);
  saveTimer = null;

  writeLeaderboardNow();

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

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
    service: "Rocket Car LAN",
    rooms: rooms.size,
    players: leaderboard.size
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

function joinAsPlayer(socket, code, role) {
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
      return socket.emit(
        "roomError",
        "Wpisz kod pokoju."
      );
    }

    joinAsPlayer(socket, code, "guest");
  });

  // Szybka gra
  socket.on("quickJoin", () => {
    leaveRoom(socket);

    for (const [code, room] of rooms) {
      if (
        room.players.length === 1 &&
        room.players[0] !== socket.id
      ) {
        if (joinAsPlayer(socket, code, "guest")) {
          return;
        }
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

// Uruchomienie serwera
server.listen(PORT, "0.0.0.0", () => {
  console.log("");
  console.log("🚀 Rocket Car 3D – serwer działa!");
  console.log("Liczba zapisanych graczy:", leaderboard.size);
  console.log("Plik rankingu:", leaderboardFile);
  console.log(`Port: ${PORT}`);
  console.log("");
});
