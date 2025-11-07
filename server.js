const path = require("path");
const fs = require("fs");
const express = require("express");
const session = require("express-session");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = 4000;

// ---------- Session ----------
const sessionMiddleware = session({
  secret: "poker-secret-key",
  resave: false,
  saveUninitialized: false,
});
app.use(sessionMiddleware);
io.engine.use((req, res, next) => sessionMiddleware(req, res, next));

// ---------- Middleware ----------
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

// ---------- Credentials ----------
const CREDS_PATH = path.join(__dirname, "credentials.json");
function loadUsers() {
  return JSON.parse(fs.readFileSync(CREDS_PATH, "utf8")).users;
}
let USERS = loadUsers();

// ---------- Active Sessions ----------
let activeSessions = { proxy: null, remote: null };

// ---------- Game State ----------
let gameState = {
  totalCards: 0,
  remoteHand: [],
  tableCards: [],
  history: [],
};

// ---------- Auth ----------
function requireLogin(req, res, next) {
  if (req.session?.user) return next();
  return res.redirect("/");
}

// ---------- Routes ----------
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "login.html")));

app.post("/login", (req, res) => {
  const { username, password } = req.body;
  USERS = loadUsers();
  const found = USERS.find(u => u.username === username && u.password === password);
  if (!found) return res.status(401).send("Invalid credentials");

  const role = found.role;
  if (role === "proxy" && activeSessions.proxy)
    return res.send("Proxy already logged in – max login reached.");
  if (role === "remote" && activeSessions.remote)
    return res.send("Remote player already logged in – max login reached.");

  req.session.user = { username: found.username, role };
  if (role === "proxy") activeSessions.proxy = req.sessionID;
  if (role === "remote") activeSessions.remote = req.sessionID;

  if (role === "admin") return res.redirect("/admin");
  return res.redirect("/dashboard");
});

app.get("/logout", (req, res) => {
  const role = req.session?.user?.role;
  if (role === "proxy" && activeSessions.proxy === req.sessionID) activeSessions.proxy = null;
  if (role === "remote" && activeSessions.remote === req.sessionID) activeSessions.remote = null;
  req.session.destroy(() => res.redirect("/"));
});

// ---------- Admin ----------
app.get("/admin", requireLogin, (req, res) => {
  if (req.session.user.role !== "admin") return res.status(403).send("Forbidden");
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// Dynamic credentials for admin page
app.get("/admin/creds", requireLogin, (req, res) => {
  if (req.session.user.role !== "admin") return res.status(403).send("Forbidden");
  res.json(JSON.parse(fs.readFileSync(CREDS_PATH, "utf8")));
});

// Update credentials
app.post("/admin/update", requireLogin, (req, res) => {
  if (req.session.user.role !== "admin") return res.status(403).send("Forbidden");
  const {
    proxyUser, proxyPass,
    remoteUser, remotePass,
    playerUser, playerPass,
    adminUser, adminPass
  } = req.body;

  const newData = {
    users: [
      { username: adminUser, password: adminPass, role: "admin" },
      { username: proxyUser, password: proxyPass, role: "proxy" },
      { username: remoteUser, password: remotePass, role: "remote" },
      { username: playerUser, password: playerPass, role: "viewer" }
    ]
  };

  fs.writeFileSync(CREDS_PATH, JSON.stringify(newData, null, 2), "utf8");
  USERS = loadUsers();
  activeSessions = { proxy: null, remote: null };
  io.emit("forceLogout");
  res.redirect("/logout");
});

// Reset all logins
app.post("/admin/reset", requireLogin, (req, res) => {
  if (req.session.user.role !== "admin") return res.status(403).send("Forbidden");
  activeSessions = { proxy: null, remote: null };
  io.emit("forceLogout");
  res.send("All users logged out successfully.");
});

// Dashboard
app.get("/dashboard", requireLogin, (req, res) => {
  const role = req.session.user.role;
  if (role === "proxy") return res.sendFile(path.join(__dirname, "public", "proxy.html"));
  if (role === "remote") return res.sendFile(path.join(__dirname, "public", "remote.html"));
  return res.sendFile(path.join(__dirname, "public", "viewer.html"));
});

// ---------- Socket ----------
io.on("connection", socket => {
  const sess = socket.request.session;
  const user = sess?.user || { role: "viewer", username: "guest" };
  socket.emit("updateGame", gameState);

  socket.on("setTotalCards", n => {
    if (user.role !== "proxy") return;
    const num = Number(n);
    if (![2,3,4,5].includes(num)) return;
    gameState.totalCards = num;
    gameState.remoteHand = Array(num).fill("—");
    io.emit("updateGame", gameState);
  });

  socket.on("setCard", payload => {
    if (user.role !== "proxy") return;
    const { target, index, card } = payload || {};
    if (!["hand","table"].includes(target) || typeof index !== "number") return;
    const prev = target==="hand" ? gameState.remoteHand[index] : gameState.tableCards[index];
    if (target==="hand") gameState.remoteHand[index]=card;
    else gameState.tableCards[index]=card;
    gameState.history.push({target,index,prev,next:card});
    io.emit("updateGame", gameState);
  });

  socket.on("undo", () => {
    if (user.role !== "proxy") return;
    const last = gameState.history.pop();
    if (!last) return;
    const { target, index, prev } = last;
    if (target==="hand") gameState.remoteHand[index]=prev||null;
    else gameState.tableCards[index]=prev||null;
    io.emit("updateGame", gameState);
  });

  socket.on("restartGame", () => {
    if (user.role !== "proxy") return;
    gameState = { totalCards:0, remoteHand:[], tableCards:[], history:[] };
    io.emit("updateGame", gameState);
  });

  socket.on("reorderHand", data => {
    if (user.role !== "remote") return;
    gameState.remoteHand=data.hand;
    gameState.tableCards=data.table;
    io.emit("updateGame", gameState);
  });

  socket.on("disconnect", () => {
    if (user.role==="proxy" && activeSessions.proxy===sess.id) activeSessions.proxy=null;
    if (user.role==="remote" && activeSessions.remote===sess.id) activeSessions.remote=null;
  });
});

// ---------- Start ----------
server.listen(PORT, () => {
  console.log(`Poker Companion running at http://localhost:${PORT}`);
  console.log("Use 'ngrok http 4000' to share online.");
});
