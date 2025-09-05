
import express from "express";
import http from "http";
import { Server } from "socket.io";
import morgan from "morgan";
import helmet from "helmet";
import cors from "cors";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { db, nowSec, todayKey } from "./db.js";

const PORT = process.env.PORT || 8080;
const ENERGY_CAP = 5;
const ENERGY_RECHARGE_MIN = 288 * 60; // 288 minutes -> seconds
const RATED_DAILY_LIMIT = 10;
const TURN_SECONDS = 60;

function hmacSHA256(secret, data) {
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

// ---- Dictionary ----
const dict = {
  4: new Set(JSON.parse(fs.readFileSync(path.join(process.cwd(),"server","dict","4.json"),"utf8"))),
  5: new Set(JSON.parse(fs.readFileSync(path.join(process.cwd(),"server","dict","5.json"),"utf8"))),
  6: new Set(JSON.parse(fs.readFileSync(path.join(process.cwd(),"server","dict","6.json"),"utf8"))),
};
function normalize(w){ return (w||"").toLowerCase().replace(/ё/g,"е").replace(/[^а-я]/g,""); }
function inDict(len, w){ return dict[len].has(normalize(w)); }

// ---- DB helpers ----
const qUserByTg = db.prepare("SELECT * FROM users WHERE tg_id=?");
const qCreateUser = db.prepare("INSERT INTO users (tg_id, username) VALUES (?, ?)");
const qDailyGet = db.prepare("SELECT * FROM user_daily_stats WHERE user_id=? AND day=?");
const qDailyUpsert = db.prepare(`INSERT INTO user_daily_stats (user_id, day, rated_played)
  VALUES (@user_id, @day, @rated_played)
  ON CONFLICT(user_id,day) DO UPDATE SET rated_played=excluded.rated_played`);
const qAddRecharge = db.prepare("INSERT INTO energy_recharges (user_id, recharge_at) VALUES (?, ?)");
const qListRecharges = db.prepare("SELECT * FROM energy_recharges WHERE user_id=? AND consumed=0 ORDER BY recharge_at ASC");
const qConsumeRecharge = db.prepare("UPDATE energy_recharges SET consumed=1 WHERE id=?");

function ensureUser(tg_id, username){
  let u = qUserByTg.get(tg_id);
  if(!u){ qCreateUser.run(tg_id, username || null); u = qUserByTg.get(tg_id); }
  return u;
}

// Recompute energy by consuming matured recharges
function energyState(user_id){
  // Count outstanding timers
  const timers = qListRecharges.all(user_id);
  const now = nowSec();
  let matured = 0;
  for(const t of timers){ if(t.recharge_at <= now){ matured++; qConsumeRecharge.run(t.id); } }
  // energy = cap - outstanding_unmatured
  const remainingTimers = qListRecharges.all(user_id);
  const energy = Math.max(0, ENERGY_CAP - remainingTimers.length);
  const next = remainingTimers.length ? remainingTimers[0].recharge_at : null;
  return { energy, nextRechargeAt: next };
}

function spendEnergy(user_id){
  const es = energyState(user_id);
  if(es.energy <= 0) return { ok:false, error:"NO_ENERGY" };
  const now = nowSec();
  qAddRecharge.run(user_id, now + ENERGY_RECHARGE_MIN);
  return { ok:true, ...energyState(user_id) };
}

// ---- Matchmaking ----
const randId = () => crypto.randomBytes(6).toString("base64url");
const matches = {
  // id -> runtime state for timers & sockets
};
const socketsByUser = new Map(); // userId -> socket

function computeXY(secret, guess){
  const n = secret.length;
  let Y = 0;
  const S = secret.split(""), G = guess.split("");
  const usedS = Array(n).fill(false), usedG = Array(n).fill(false);
  for(let i=0;i<n;i++){ if(G[i]===S[i]){ Y++; usedS[i]=true; usedG[i]=true; } }
  let Xnon=0;
  for(let i=0;i<n;i++){
    if(usedG[i]) continue;
    for(let j=0;j<n;j++){
      if(usedS[j]) continue;
      if(G[i]===S[j]){ Xnon++; usedS[j]=true; usedG[i]=true; break; }
    }
  }
  return { X: Y+Xnon, Y };
}

function pickFirstPlayer(p1, p2){
  return Math.random()<0.5 ? p1 : p2;
}

function startTimers(mid){
  const st = matches[mid];
  stopTimers(mid);
  const now = Date.now();
  st.turnEndsAt = now + TURN_SECONDS*1000;
  st.timer = setTimeout(()=> onTurnTimeout(mid), TURN_SECONDS*1000 + 50);
  emitState(mid);
}

function stopTimers(mid){
  const st = matches[mid];
  if(!st) return;
  if(st.timer){ clearTimeout(st.timer); st.timer=null; }
}

function onTurnTimeout(mid){
  const st = matches[mid]; if(!st) return;
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(mid);
  if(match.state !== "playing") return;
  const offender = st.turn; // user_id who failed to play
  const isMe = offender === match.player1_id;
  db.prepare("INSERT INTO turns (match_id, player_id, word, x_count, y_count, is_timeout) VALUES (?,?,?,?,?,1)")
    .run(mid, offender, "", 0, 0);
  if(isMe){ st.timeouts1 = (st.timeouts1||0)+1; } else { st.timeouts2 = (st.timeouts2||0)+1; }

  const lose = (isMe ? st.timeouts1 : st.timeouts2) >= 2;
  if(lose){
    finishMatch(mid, (isMe ? match.player2_id : match.player1_id), "timeout x2");
  } else {
    st.turn = (offender===match.player1_id) ? match.player2_id : match.player1_id;
    // If offender had equalizer, they lose immediately
    if(match.pending_equalizer_for && offender===match.pending_equalizer_for){
      finishMatch(mid, (offender===match.player1_id ? match.player2_id : match.player1_id), "equalizer timeout");
      return;
    }
    startTimers(mid);
  }
}

function emitState(mid){
  const st = matches[mid]; if(!st) return;
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(mid);
  const turns = db.prepare("SELECT * FROM turns WHERE match_id=? ORDER BY id ASC").all(mid);
  const payload = {
    match, turns,
    now: Date.now(),
    turnEndsAt: st.turnEndsAt || null,
  };
  if(st.socket1) st.socket1.emit("state", payload);
  if(st.socket2) st.socket2.emit("state", payload);
}

// ---- Express/Socket.IO ----
const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json());
app.use(morgan("tiny"));

app.get("/health", (req,res)=> res.json({ok:true}));
app.get("/leaderboard", (req,res)=>{
  const rows = db.prepare("SELECT username, rating_points FROM users ORDER BY rating_points DESC LIMIT 50").all();
  res.json({ rows });
});
app.get("/energy/state", (req,res)=>{
  const uid = parseInt(req.query.user_id||"0",10);
  if(!uid) return res.status(400).json({error:"user_id required"});
  const es = energyState(uid);
  res.json(es);
});
app.use("/", express.static(path.join(process.cwd(),"client")));

const server = http.createServer(app);
const io = new Server(server, {cors:{origin:"*"}});

io.on("connection", (socket)=>{
  // client sends {tg_id, username}
  socket.on("hello", (data)=>{
    const u = ensureUser(String(data.tg_id||"dev:"+socket.id), data.username||null);
    socketsByUser.set(u.id, socket);
    socket.userId = u.id;
    socket.emit("hello/ok", { user: u });
  });

  socket.on("queue/join", (payload)=>{
    const { mode, lengths, friendCode } = payload;
    const u = socket.userId;
    if(!u) return;
    if(mode === "casual"){
      const es = spendEnergy(u);
      if(!es.ok){ socket.emit("queue/error", {error:"NO_ENERGY"}); return; }
    } else if(mode === "rated"){
      const day = todayKey();
      const cur = qDailyGet.get(u, day);
      if(cur && cur.rated_played >= RATED_DAILY_LIMIT){
        socket.emit("queue/error", {error:"RATED_LIMIT"});
        return;
      }
    }

    // Try to find opponent in memory queue
    // For simplicity, we'll keep an in-memory waiting map by key (mode + lengths sorted + friendCode?)
    const key = friendCode ? ("friend:"+friendCode) : (mode+":"+lengths.sort().join(""));
    globalThis.waiting = globalThis.waiting || new Map();
    if(globalThis.waiting.has(key)){
      const other = globalThis.waiting.get(key);
      if(other.userId === u){ socket.emit("queue/error",{error:"ALREADY_WAITING"}); return; }
      globalThis.waiting.delete(key);
      const length = (lengths.includes("mix") || other.lengths.includes("mix"))
        ? [4,5,6][Math.floor(Math.random()*3)]
        : Number(lengths.find(L=> other.lengths.includes(L)) || lengths[0]);
      startMatchPair(mode, length, other.userId, u, friendCode);
    } else {
      globalThis.waiting.set(key, { userId: u, lengths });
      socket.emit("queue/waiting", { ok:true });
    }
  });

  socket.on("match/prepare", ({matchId, secret, secretHash})=>{
    const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
    if(!match) return;
    if(match.state!=="preparing") return;
    const u = socket.userId;
    const sec = normalize(secret);
    if(!inDict(match.length, sec)) { socket.emit("match/error",{error:"WORD_NOT_IN_DICT"}); return; }
    if(u===match.player1_id){
      db.prepare("UPDATE matches SET secret1=?, secret1_hash=? WHERE id=?").run(sec, secretHash, matchId);
    } else if(u===match.player2_id){
      db.prepare("UPDATE matches SET secret2=?, secret2_hash=? WHERE id=?").run(sec, secretHash, matchId);
    }
    const m2 = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
    if(m2.secret1 && m2.secret2){
      db.prepare("UPDATE matches SET state='playing', started_at=? WHERE id=?").run(nowSec(), matchId);
      // who first
      const first = pickFirstPlayer(m2.player1_id, m2.player2_id);
      db.prepare("UPDATE matches SET first_player_id=?, state='playing' WHERE id=?").run(first, matchId);
      const st = matches[matchId];
      st.turn = first;
      startTimers(matchId);
    }
    emitState(matchId);
  });

  socket.on("match/attach", ({matchId})=>{
    socket.join(matchId);
    const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
    if(!match) return;
    const st = matches[matchId];
    if(match.player1_id === socket.userId) st.socket1 = socket;
    if(match.player2_id === socket.userId) st.socket2 = socket;
    emitState(matchId);
  });

  socket.on("guess", ({matchId, word})=>{
    const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
    if(!match || match.state!=="playing") return;
    const uid = socket.userId;
    if(uid !== matches[matchId].turn) return; // not your turn

    const w = normalize(word);
    if(!inDict(match.length, w)){ socket.emit("match/error",{error:"WORD_NOT_IN_DICT"}); return; }
    const prev = db.prepare("SELECT 1 FROM turns WHERE match_id=? AND player_id=? AND word=?").get(matchId, uid, w);
    if(prev){ socket.emit("match/error",{error:"WORD_ALREADY_USED"}); return; }

    const secret = (uid===match.player1_id) ? match.secret2 : match.secret1;
    const res = computeXY(secret, w);
    db.prepare("INSERT INTO turns (match_id, player_id, word, x_count, y_count) VALUES (?,?,?,?,?)")
      .run(matchId, uid, w, res.X, res.Y);

    // stop timer for this turn
    stopTimers(matchId);

    if(res.Y === match.length){
      // fully guessed
      if(match.pending_equalizer_for === uid){
        // this was equalizer of current player -> draw
        db.prepare("UPDATE matches SET state='finished', finished_at=?, result='draw', reason='both guessed' WHERE id=?")
          .run(nowSec(), matchId);
        finalizeRating(modeFrom(match), matchId, "draw", null);
        emitState(matchId);
        return;
      }
      if(match.first_player_id === uid){
        // opponent gets equalizer
        db.prepare("UPDATE matches SET pending_equalizer_for=? WHERE id=?").run(otherOf(match, uid), matchId);
        matches[matchId].turn = otherOf(match, uid);
        startTimers(matchId);
        emitState(matchId);
        return;
      } else {
        // second player guessed -> immediate win
        finishMatch(matchId, uid, "second guessed");
        return;
      }
    }

    // not fully guessed
    if(match.pending_equalizer_for === uid){
      // failed equalizer -> opponent won
      finishMatch(matchId, otherOf(match, uid), "failed equalizer");
      return;
    }

    // normal turn switch
    matches[matchId].turn = otherOf(match, uid);
    startTimers(matchId);
  });

  socket.on("resign", ({matchId})=>{
    const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
    if(!match || match.state!=="playing") return;
    const uid = socket.userId;
    finishMatch(matchId, otherOf(match, uid), "resign");
  });

  socket.on("disconnect", ()=>{
    // do nothing; timers remain on server
  });
});

function otherOf(match, uid){ return uid===match.player1_id? match.player2_id : match.player1_id; }
function modeFrom(match){ return match.mode; }

function startMatchPair(mode, length, u1, u2, friendCode){
  const id = randId();
  db.prepare(`INSERT INTO matches (id, mode, length, state, player1_id, player2_id)
    VALUES (?,?,?,?,?,?)`).run(id, mode, length, "preparing", u1, u2);
  matches[id] = { socket1: socketsByUser.get(u1), socket2: socketsByUser.get(u2), turn: null, timer:null, timeouts1:0, timeouts2:0 };
  if(matches[id].socket1) matches[id].socket1.emit("match/found", { matchId: id, mode, length });
  if(matches[id].socket2) matches[id].socket2.emit("match/found", { matchId: id, mode, length });
}

function finishMatch(matchId, winnerUserId, reason){
  const match = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
  if(!match || match.state==="finished") return;
  const result = winnerUserId ? `win:${winnerUserId}` : "draw";
  db.prepare("UPDATE matches SET state='finished', finished_at=?, result=?, reason=? WHERE id=?")
    .run(nowSec(), result, reason, matchId);
  finalizeRating(match.mode, matchId, winnerUserId ? "win" : "draw", winnerUserId);
  stopTimers(matchId);
  emitState(matchId);
}

function finalizeRating(mode, matchId, outcome, winnerUserId){
  const m = db.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
  const day = todayKey();
  if(mode==="rated"){
    const incPlayed = (uid)=>{
      const cs = qDailyGet.get(uid, day) || { user_id: uid, day, rated_played: 0 };
      cs.rated_played = (cs.rated_played||0) + 1; qDailyUpsert.run(cs);
    };
    incPlayed(m.player1_id); incPlayed(m.player2_id);
    if(outcome==="win"){
      db.prepare("UPDATE users SET rating_points = rating_points + 2 WHERE id=?").run(winnerUserId);
    } else if(outcome==="draw"){
      db.prepare("UPDATE users SET rating_points = rating_points + 1 WHERE id IN (?,?)").run(m.player1_id, m.player2_id);
    }
  }
}

server.listen(PORT, ()=>{
  console.log("Server on http://0.0.0.0:"+PORT);
});
