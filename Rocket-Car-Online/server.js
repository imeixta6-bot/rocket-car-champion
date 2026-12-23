const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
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

/* =========================
   ZAPIS I ODCZYT KLUBÓW
========================= */

try {
  const savedClubs = JSON.parse(fs.readFileSync(clubsFile, "utf8"));

  if (Array.isArray(savedClubs)) {
    for (const club of savedClubs) {
      if (!club || typeof club.id !== "string") continue;

      clubs.set(club.id, {
        id: club.id,
        name: String(club.name || "Klub").slice(0, 28),
        description: String(club.description || "").slice(0, 180),
        fee: Math.max(0, Math.min(1000000, Math.floor(Number(club.fee) || 0))),
        treasury: Math.max(0, Math.floor(Number(club.treasury) || 0)),
        ownerId: String(club.ownerId || ""),
        ownerName: String(club.ownerName || "GRACZ ROCKET CAR").slice(0, 24),
        members: Array.isArray(club.members)
          ? club.members
              .filter(m => m && typeof m.id === "string")
              .map(m => ({
                id: m.id,
                name: String(m.name || "GRACZ ROCKET CAR").slice(0, 24)
              }))
          : [],
        messages: Array.isArray(club.messages)
          ? club.messages.slice(-100)
          : []
      });
    }
  }
} catch (error) {
  if (error.code !== "ENOENT") {
    console.error("Nie udało się wczytać clubs.json:", error);
  }
}

function saveClubs() {
  try {
    fs.mkdirSync(path.dirname(clubsFile), { recursive: true });

    const tempFile = clubsFile + ".tmp";

    fs.writeFileSync(
      tempFile,
      JSON.stringify([...clubs.values()], null, 2),
      "utf8"
    );

    fs.renameSync(tempFile, clubsFile);
  } catch (error) {
    console.error("Nie udało się zapisać klubów:", error);
  }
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

function sendClubs() {
  io.emit("clubs:data", clubSnapshot());
}

/* =========================
   RANKING
========================= */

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
} catch (error) {
  if (error.code !== "ENOENT") {
    console.error("Nie udało się wczytać leaderboard.json:", error);
  }
}

let saveTimer = null;

function writeLeaderboardNow() {
  const data = [...leaderboard.values()].sort((a, b) => b.rp - a.rp);
  const dir = path.dirname(leaderboardFile);
  const tempFile = leaderboardFile + ".tmp";

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), "utf8");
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

function shutdown(signal) {
  console.log(`\nOtrzymano ${signal} – zapisuję ranking...`);

  clearTimeout(saveTimer);
  saveTimer = null;

  writeLeaderboardNow();
  saveClubs();

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

function leaderboardSnapshot() {
  return [...leaderboard.values()]
    .sort((a, b) => b.rp - a.rp || a.name.localeCompare(b.name, "pl"))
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
    service: "Rocket Car",
    rooms: rooms.size,
    clubs: clubs.size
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
      () => chars[Math.floor(Math.random() * chars.length)]
    ).join("");
  } while (rooms.has(code));

  return code;
}

function roomFor(socket) {
  return socket.data.room ? rooms.get(socket.data.room) : null;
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
    socket.emit("roomError", "Pokój nie istnieje albo jest pełny.");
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

/* =========================
   POŁĄCZENIA SOCKET.IO
========================= */

io.on("connection", socket => {
  socket.data.room = null;
  socket.data.playerId = null;

  /* =========================
     RANKING
  ========================= */

  socket.on("leaderboard:sync", payload => {
    if (!payload || typeof payload !== "object") return;

    const id = String(payload.id || "").trim().slice(0, 80);

    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) return;

    const name = String(payload.name || "GRACZ ROCKET CAR")
      .replace(/[<>\\]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24) || "GRACZ ROCKET CAR";

    const rp = Math.max(
      0,
      Math.min(100000000, Math.floor(Number(payload.rp) || 0))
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

  socket.on("leaderboard:get", () => {
    socket.emit("leaderboard:data", leaderboardSnapshot());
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

    const description = String(payload?.description || "")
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
        club => club.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      return socket.emit(
        "clubs:error",
        "Klub o takiej nazwie już istnieje."
      );
    }

    if (
      [...clubs.values()].some(
        club => club.members.some(member => member.id === playerId)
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
    const club = clubs.get(String(payload?.clubId || ""));

    if (!playerId || !club) {
      return socket.emit("clubs:error", "Nie znaleziono klubu.");
    }

    if (
      [...clubs.values()].some(
        c => c.members.some(member => member.id === playerId)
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
    const club = clubs.get(String(payload?.clubId || ""));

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

    club.description = String(payload?.description || "")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 180);

    club.fee = Math.max(
      0,
      Math.min(1000000, Math.floor(Number(payload?.fee) || 0))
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
    const club = clubs.get(String(payload?.clubId || ""));

    if (
      !club ||
      !club.members.some(member => member.id === playerId)
    ) {
      return socket.emit(
        "clubs:error",
        "Czat jest dostępny tylko dla członków klubu."
      );
    }

    const message = String(payload?.message || "")
      .replace(/[<>]/g, "")
      .trim()
      .slice(0, 300);

    if (!message) return;

    const member = club.members.find(m => m.id === playerId);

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
      c => c.members.some(member => member.id === playerId)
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
      return socket.emit("roomError", "Wpisz kod pokoju.");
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
      socket.to(socket.data.room).emit("opponentUpdate", data);
    }
  });

  socket.on("gameState", data => {
    const room = roomFor(socket);

    if (room && room.players.length === 2) {
      socket.to(socket.data.room).emit("gameState", data);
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

server.listen(PORT, "0.0.0.0", () => {
  console.log("");
  console.log("🚀 Rocket Car 3D – serwer działa!");
  console.log(`Port: ${PORT}`);
  console.log("");
});
