/* Client app: connects to server via socket.io, handles UI and game flow */
const $ = (sel)=> document.querySelector(sel);
const $$ = (sel)=> Array.from(document.querySelectorAll(sel));
const ioClient = io();

function sha256(str){
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)).then((buf)=>{
    const bytes = Array.from(new Uint8Array(buf));
    return bytes.map(b=>b.toString(16).padStart(2,'0')).join('');
  });
}
function normalize(w){ return (w||"").toLowerCase().replace(/ё/g,"е").replace(/[^а-я]/g,""); }

const state = {
  user:null,
  mode:"rated",
  length:4,
  matchId:null,
  turnEndsAt:null,
  turnUserId:null,
  myId:null,
};

function setMode(m){ state.mode=m; $('#badgeMode span:last-child').textContent='Режим: '+(m==='rated'?'Рейтинговый': m==='casual'?'Обычный':'С другом'); }
function setLength(l){ if(l==='mix'){ l=[4,5,6][Math.floor(Math.random()*3)]; } state.length=Number(l); $('#badgeLen span:last-child').textContent='Длина: '+state.length; $('#secret-input')?.setAttribute('maxlength', state.length); renderSuggestions(); $('#secret-hash')?.textContent='—'; }

function renderSuggestions(){
  const box = $('#prep-suggestions'); if(!box) return; box.innerHTML='';
  // ask server-side dict suggestions via random? We mimic locally with a small set for UI only
  const samples = {"4":["вода","медь","мука","соль","волк","мост","лес","стул","море","рыба"],"5":["время","земля","город","камин","птица","школа","книга","берег","космос","вирус"],"6":["колесо","сумерки","письмо","складка","кофеин","сахарок"]}[String(state.length)];
  const set = new Set(); while(set.size<Math.min(6,samples.length)) set.add(samples[Math.floor(Math.random()*samples.length)]);
  [...set].forEach(w=>{ const el=document.createElement('div'); el.className='chip'; el.textContent=w; el.onclick=()=>{ $('#secret-input').value=w; $('#secret-input').focus(); }; box.appendChild(el); });
}

function showScreen(id){
  ["home","setup","game","result"].forEach(s=> $('#screen-'+s).style.display = (s===id)?'block':'none');
}

function init(){
  // hello (dev identity)
  const tg_id = 'dev-'+Math.random().toString(36).slice(2);
  ioClient.emit("hello", { tg_id, username: "guest" });
  ioClient.on("hello/ok", ({user})=>{
    state.user = user; state.myId = user.id;
  });

  // home
  setMode("rated"); setLength(4);
  $("#home-len").addEventListener("click", (e)=>{
    const ch = e.target.closest(".chip"); if(!ch) return;
    $$("#home-len .chip").forEach(x=>x.classList.remove("active")); ch.classList.add("active");
    setLength(ch.dataset.len);
  });
  $("#btn-home-rated").onclick = ()=> joinQueue("rated");
  $("#btn-home-casual").onclick = ()=> joinQueue("casual");
  $("#btn-home-friend").onclick = ()=> joinQueue("friend"); // for demo, matched like others

  // setup
  $("#btn-regen").onclick = ()=> renderSuggestions();
  $("#btn-coin").onclick = ()=> alert("Жеребьёвка будет при старте");
  $("#btn-lock").onclick = ()=> lockSecret();
  $("#btn-start").onclick = ()=> {/* server moves to playing automatically after both lock; no-op here*/};

  // game
  $("#btn-guess").onclick = ()=> sendGuess();
  $("#guess-input").addEventListener("keydown", (e)=>{ if(e.key==='Enter') sendGuess(); });
  $("#btn-notes").onclick = ()=> $("#notes").classList.toggle("show");
  $("#btn-resign").onclick = ()=> ioClient.emit("resign", { matchId: state.matchId });

  // result
  $("#btn-rematch").onclick = ()=> showScreen("home");
  $("#btn-exit").onclick = ()=> showScreen("home");

  // socket listeners
  ioClient.on("queue/waiting", ()=>{
    showScreen("setup");
    $('#btn-start').disabled = true; // wait both secrets ready
  });
  ioClient.on("queue/error", (p)=> alert("Ошибка очереди: "+p.error));
  ioClient.on("match/found", ({matchId, mode, length})=>{
    state.matchId = matchId; state.length = length;
    $('#badgeLen span:last-child').textContent='Длина: '+length;
    showScreen("setup");
    renderSuggestions();
    // attach to match
    ioClient.emit("match/attach", {matchId});
  });
  ioClient.on("state", ({match, turns, now, turnEndsAt})=>{
    state.turnEndsAt = turnEndsAt;
    updateMatchUI(match, turns);
  });
}

async function lockSecret(){
  const raw = normalize($('#secret-input').value);
  if(!raw || raw.length!==state.length){ alert('Введите корректное слово на '+state.length+' букв.'); return; }
  const h = await sha256(raw);
  $('#secret-hash').textContent = h;
  ioClient.emit("match/prepare", { matchId: state.matchId, secret: raw, secretHash: h });
  // enable start button only for UX, server starts automatically when оба готовы
  $('#btn-start').disabled = true;
}
function updateMatchUI(match, turns){
  // decide screen
  if(match.state==="preparing"){ showScreen("setup"); }
  else if(match.state==="playing"){ showScreen("game"); }
  else if(match.state==="finished"){ showScreen("result"); }

  // who is first / turn label
  const label = (match && match.first_player_id)? (state.myId===match.first_player_id?"ты":"соперник") : "случайно";
  $('#who-first').textContent = 'Первый ход: '+label;
  $('#turn-label').textContent = (state.myId === (match.first_player_id && match.pending_equalizer_for ? match.pending_equalizer_for : null)) ? 'Твой ход' : 'Ход игрока';

  // timeline
  if(state.turnEndsAt){
    const left = Math.max(0, state.turnEndsAt - Date.now());
    const pct = Math.max(0, Math.min(1, left / (60*1000)));
    $('#timeline-fill').style.transform = `scaleX(${pct})`;
  }

  // fill lists
  const my = turns.filter(t=> t.player_id===state.myId);
  const op = turns.filter(t=> t.player_id!==state.myId);
  $('#my-list').innerHTML='';
  my.forEach(t=> addEntry('#my-list', t.word||'(тайм-аут)', t.x_count, t.y_count));
  $('#op-list').innerHTML='';
  op.forEach(t=> addEntry('#op-list', t.word||'(тайм-аут)', t.x_count, t.y_count));

  // result screen
  if(match.state==="finished"){
    let text = match.result==='draw' ? 'Ничья' : (match.result && match.result.startsWith('win:') && Number(match.result.split(':')[1])===state.myId ? 'Победа!' : 'Поражение.');
    text += match.reason ? (' '+match.reason) : '';
    $('#result-text').textContent = text;
    $('#reveal-me').textContent = (state.myId===match.player1_id? match.secret1 : match.secret2) || '—';
    $('#reveal-op').textContent = (state.myId===match.player1_id? match.secret2 : match.secret1) || '—';
    $('#reveal-hash').textContent = (state.myId===match.player1_id? match.secret1_hash : match.secret2_hash) || '—';
  }
}

function addEntry(sel, word, X, Y){
  const node = document.createElement('div'); node.className='entry';
  const w = document.createElement('span'); w.className='word'; w.textContent = word;
  const stat = document.createElement('div'); stat.className='stat';
  const a = document.createElement('div'); a.className='mini blue'; a.innerHTML='<div class="lbl">угадано</div><div class="num">'+X+'</div>';
  const b = document.createElement('div'); b.className='mini green'; b.innerHTML='<div class="lbl">на месте</div><div class="num">'+Y+'</div>';
  stat.append(a,b);
  node.append(w, stat);
  $(sel).prepend(node);
}

function joinQueue(mode){
  setMode(mode);
  const lengths = [String(state.length)]; // single length for now; 'mix' can be set via UI and handled by server
  ioClient.emit("queue/join", { mode, lengths });
}

function sendGuess(){
  const raw = normalize($('#guess-input').value);
  if(!raw){ return; }
  ioClient.emit("guess", { matchId: state.matchId, word: raw });
  $('#guess-input').value='';
}

document.addEventListener("DOMContentLoaded", init);
