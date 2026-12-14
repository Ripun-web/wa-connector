'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
require('./config');
const config = require('./config');
const crypto = require('crypto');
const pino = require('pino');
const QRCode = require('qrcode');
const baileys = require('@whiskeysockets/baileys');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, downloadMediaMessage } = baileys;

const app = express();
const db = require('./database');
const PORT = config.port;
const HOST = '0.0.0.0';
const AUTH_DIR = config.authDir;
const DATA_DIR = config.dataDir;
const API_SECRET = process.env.RB_API_SECRET || process.env.CONNECTOR_API_KEY || '';
fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const ACCESS_FILE = path.join(DATA_DIR, '.dashboard-access');
let DASHBOARD_ACCESS = '';
try { DASHBOARD_ACCESS = fs.readFileSync(ACCESS_FILE, 'utf8').trim(); } catch {}
if (!DASHBOARD_ACCESS) { DASHBOARD_ACCESS = crypto.randomBytes(48).toString('hex'); fs.writeFileSync(ACCESS_FILE, DASHBOARD_ACCESS, {mode:0o600}); }
const DASHBOARD_COOKIE = 'rbwa_dashboard';
function makeDashboardToken() { return crypto.createHmac('sha256', DASHBOARD_ACCESS).update('rb-whatsapp-dashboard-v3').digest('hex'); }
const LOGIN_PIN = config.dashboardPin;
const loginAttempts = new Map();
function pinLogin(req,res) {
  const ip=String(req.ip||req.socket.remoteAddress||'unknown');
  const now=Date.now(), entry=loginAttempts.get(ip)||{count:0,until:0};
  if(entry.until>now) return res.status(429).json({success:false,error:'Too many attempts. Try again later.'});
  if(String(req.body.pin||'')!==LOGIN_PIN) {
    entry.count++;
    if(entry.count>=5){entry.count=0;entry.until=now+15*60*1000;}
    loginAttempts.set(ip,entry);
    return res.status(401).json({success:false,error:'Incorrect PIN'});
  }
  loginAttempts.delete(ip);
  res.cookie(DASHBOARD_COOKIE,makeDashboardToken(),{httpOnly:true,secure:req.secure||req.headers['x-forwarded-proto']==='https',sameSite:'strict',path:'/',maxAge:12*60*60*1000});
  return res.json({success:true,message:'Login successful'});
}
const MAX_MEDIA = config.maxMediaMb * 1024 * 1024;
const SEND_DELAY = config.sendDelayMs;
const COUNTRY = config.defaultCountry;
const logger = pino({ level: config.logLevel });
const file = n => path.join(DATA_DIR, n);
function readJSON(n, fallback) { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return fallback; } }
function writeJSON(n, value) { const p=file(n), t=p+'.tmp'; fs.writeFileSync(t, JSON.stringify(value,null,2), {mode:0o600}); fs.renameSync(t,p); }
const state = { sock:null, status:'disconnected', qr:null, qrImage:null, qrExpires:0, me:null, reconnectTimer:null, manual:false, started:Date.now(), lastError:null };
let sentAt=0;
const contacts = readJSON('contacts.json', []);
const history = readJSON('messages.json', []);
const logs = [];
const stats = { sent:0, failed:0, received:0 };
function log(level,message,meta={}) { const row={time:new Date().toISOString(),level,message,...meta}; logs.unshift(row); if(logs.length>500) logs.pop(); try{db.prepare('INSERT INTO activity_logs(level,message,metadata,created_at) VALUES(?,?,?,?)').run(level,message,JSON.stringify(meta),row.time);}catch{} logger[level==='error'?'error':level==='warn'?'warn':'info'](row); }
function replyError(res,error,status=400) { res.status(status).json({success:false,error:String(error.message||error)}); }
function secretOK(req) {
  if (!API_SECRET) return false;
  const got=String(req.get('x-api-key')||req.get('authorization')||'').replace(/^Bearer\s+/i,'');
  const a=Buffer.from(got), b=Buffer.from(API_SECRET);
  return a.length===b.length && crypto.timingSafeEqual(a,b);
}
function dashboardSessionOK(req) {
  const raw=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(DASHBOARD_COOKIE+'='));
  if(!raw) return false;
  const got=raw.slice(DASHBOARD_COOKIE.length+1), expected=makeDashboardToken();
  const a=Buffer.from(got), b=Buffer.from(expected);
  return a.length===b.length && crypto.timingSafeEqual(a,b);
}
function secure(req,res,next) {
 if(!dashboardSessionOK(req)) return res.status(401).json({success:false,error:'Login required'});
 if(!['GET','HEAD','OPTIONS'].includes(req.method)){const origin=req.get('origin');if(origin){try{if(new URL(origin).host!==req.get('host'))return res.status(403).json({success:false,error:'Cross-origin request blocked'});}catch{return res.status(403).json({success:false,error:'Invalid request origin'});}}}
 return next();
}
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req,res,next)=>{const started=Date.now();res.on('finish',()=>{try{db.prepare('INSERT INTO api_logs(method,path,status,duration_ms,created_at) VALUES(?,?,?,?,?)').run(req.method,req.path,res.statusCode,Date.now()-started,new Date().toISOString());}catch{}});next();});
app.use((req,res,next)=>{ res.set('X-Content-Type-Options','nosniff'); res.set('Referrer-Policy','no-referrer'); next(); });
app.use(express.json({limit:config.jsonLimit}));
app.use(express.urlencoded({extended:false,limit:config.jsonLimit}));
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const apiAliases={'/':'/info','/health':'/health','/status':'/status','/connection':'/connection-info','/qr':'/qr','/qr.png':'/qr.png','/connect':'/connect','/disconnect':'/disconnect','/logout':'/disconnect','/pairing-code':'/pair','/reconnect':'/reconnect','/reset':'/reset','/send-message':'/send-message','/send-media':'/send-media','/send-image':'/send-image','/send-video':'/send-video','/send-audio':'/send-audio','/send-document':'/send-document','/send-location':'/send-location','/send-otp':'/send-otp','/verify-otp':'/verify-otp','/contacts':'/contacts','/contacts/import':'/contacts/import','/contacts/export':'/contacts/export','/chats':'/chats','/groups':'/groups','/messages':'/messages','/statistics':'/statistics','/logs':'/logs','/uptime':'/uptime','/version':'/version','/system':'/metrics','/metrics':'/metrics','/info':'/info','/session':'/session','/settings':'/settings','/webhooks':'/webhooks'};
app.get('/api',(req,res)=>res.json({success:true,name:'RB WhatsApp Manager',version:require('./package.json').version,docs:'/docs'}));
app.get('/api/health',(req,res)=>res.json({success:true,ok:true,service:'rb-whatsapp-manager',uptime:process.uptime()}));
app.get('/api/status',(req,res)=>{const value=snapshot();delete value.me;res.json(value);});
app.use('/api',(req,res,next)=>{
 const raw=req.url;
 const local=raw.startsWith('/api/')?raw.slice(4):raw;
 const p=local.split('?')[0];
 const target=apiAliases[p]||p;
 req.url=target+(local.includes('?')?local.slice(local.indexOf('?')):'');
 req.baseUrl='';
 return app.handle(req,res);
});
function phoneJid(input) {
  let n=String(input||'').trim();
  if(n.includes('@')) return n;
  n=n.replace(/\D/g,'');
  if(n.length===10 && COUNTRY==='IN') n='91'+n;
  if(n.length<8 || n.length>15) throw new Error('Invalid phone number. Include country code.');
  return n+'@s.whatsapp.net';
}
function pushHistory(item) {
 history.unshift(item); if(history.length>5000) history.length=5000; writeJSON('messages.json',history);
 try{db.prepare('INSERT OR REPLACE INTO messages(id,jid,from_me,timestamp,type,text,status) VALUES(?,?,?,?,?,?,?)').run(String(item.id||crypto.randomUUID()),String(item.jid||''),item.fromMe?1:0,Number(item.timestamp)||Math.floor(Date.now()/1000),String(item.type||''),String(item.text||''),String(item.status||''));}catch(e){log('warn','SQLite message mirror failed',{error:e.message});}
}
function connected() { return state.status==='connected' && !!state.sock; }
function snapshot() { return {success:true,connected:connected(),state:state.status,me:state.me,qrAvailable:!!state.qr&&state.qrExpires>Date.now(),qrExpiresAt:state.qrExpires||null,uptime:Math.floor(process.uptime()),version:require('./package.json').version,stats:{...stats,messages:history.length,contacts:contacts.length},lastError:state.lastError}; }

async function connect() {
  if(connected()) return;
  if(state.status==='connecting') return;
  state.manual=false; clearTimeout(state.reconnectTimer); state.status='connecting'; state.lastError=null;
  const {state:auth,saveCreds}=await useMultiFileAuthState(AUTH_DIR);
  const sock=makeWASocket({auth,logger:pino({level:'silent'}),browser:Browsers.ubuntu('RB WhatsApp Manager'),markOnlineOnConnect:false,syncFullHistory:false});
  state.sock=sock;
  sock.ev.on('creds.update',saveCreds);
  sock.ev.on('connection.update',async update=>{
    if(update.qr) {
      state.qr=update.qr; state.qrExpires=Date.now()+120000;
      try { state.qrImage=await QRCode.toDataURL(update.qr,{width:360,margin:2}); } catch(e){log('error','QR encode failed',{error:e.message});}
    }
    if(update.connection==='open') { state.status='connected';state.me={id:sock.user?.id||'',name:sock.user?.name||''};state.qr=null;state.qrImage=null;state.qrExpires=0;state.lastError=null;log('info','WhatsApp connected'); }
    if(update.connection==='close') {
      state.sock=null;state.me=null;state.qr=null;state.qrImage=null;
      const code=update.lastDisconnect?.error?.output?.statusCode;
      if(state.manual || code===DisconnectReason.loggedOut) state.status='disconnected';
      else { state.status='reconnecting'; state.reconnectTimer=setTimeout(()=>connect().catch(e=>{state.lastError=e.message;log('error','Reconnect failed',{error:e.message});}),Math.min(30000,2000+Number(state.retries||0)*2000)); state.retries=(state.retries||0)+1; }
      log('warn','WhatsApp connection closed',{code});
    }
  });
  sock.ev.on('messages.upsert',({messages,type})=>{
    for(const m of messages||[]) {
      const content=m.message||{}; const text=content.conversation||content.extendedTextMessage?.text||content.imageMessage?.caption||content.videoMessage?.caption||'';
      const row={id:m.key?.id||crypto.randomUUID(),jid:m.key?.remoteJid||'',fromMe:!!m.key?.fromMe,timestamp:Number(m.messageTimestamp)||Math.floor(Date.now()/1000),type:Object.keys(content)[0]||'unknown',text,name:m.pushName||''};
      if(!row.jid) continue; pushHistory(row); if(row.fromMe) stats.sent++; else if(type==='notify') stats.received++;
    }
  });
}
async function send(to,content) {
  if(!connected()) throw new Error('WhatsApp is not connected');
  const wait=Math.max(0,SEND_DELAY-(Date.now()-sentAt)); if(wait) await new Promise(r=>setTimeout(r,wait));
  const jid=phoneJid(to); const result=await state.sock.sendMessage(jid,content); sentAt=Date.now();
  stats.sent++; pushHistory({id:result?.key?.id||crypto.randomUUID(),jid,fromMe:true,timestamp:Math.floor(Date.now()/1000),type:Object.keys(content)[0],text:content.text||content.caption||'',status:'accepted'});
  return {success:true,id:result?.key?.id||null,jid,status:'accepted_by_whatsapp_socket'};
}
function mediaBuffer(body) {
  if(body.base64) { const raw=String(body.base64).replace(/^data:[^,]+,/, ''); const b=Buffer.from(raw,'base64'); if(!b.length||b.length>MAX_MEDIA) throw new Error('Invalid or oversized base64 media'); return b; }
  throw new Error('Provide base64 media or upload using the multipart endpoint');
}
function mediaPayload(buf,mime,name,caption,kind) {
  if(kind==='image'||mime.startsWith('image/')) return {image:buf,caption:caption||''};
  if(kind==='video'||mime.startsWith('video/')) return {video:buf,caption:caption||''};
  if(kind==='audio'||mime.startsWith('audio/')) return {audio:buf,mimetype:mime,ptt:false};
  return {document:buf,mimetype:mime,fileName:name||'file',caption:caption||''};
}
app.use('/assets',express.static(path.join(__dirname,'public','assets'),{maxAge:'1h'}));
app.get(['/','/index.php','/login','/dashboard'],(req,res)=>{res.set('Cache-Control','no-store');res.type('html').sendFile(path.join(__dirname,'public','index.html'));});
app.get('/docs',(req,res)=>res.sendFile(path.join(__dirname,'docs','index.html')));
app.post('/auth/login',(req,res)=>pinLogin(req,res));
app.get('/auth/me',(req,res)=>res.json({success:true,authenticated:dashboardSessionOK(req)}));
app.post('/auth/logout',(req,res)=>{res.clearCookie(DASHBOARD_COOKIE,{path:'/',sameSite:'strict',secure:req.secure||req.headers['x-forwarded-proto']==='https'});res.json({success:true,message:'Logged out'});});
app.get('/health',(req,res)=>res.json({ok:true,service:'rb-whatsapp-manager',time:new Date().toISOString(),state:state.status}));
app.get('/status',(req,res)=>{const s=snapshot();delete s.me;res.json(s);});
app.get('/version',(req,res)=>res.json({name:'RB WhatsApp Manager',version:require('./package.json').version,node:process.version,baileys:require('./package.json').dependencies['@whiskeysockets/baileys']}));
app.get('/info',(req,res)=>res.json({name:'RB WhatsApp Manager Ultimate',brand:'RB Developments',api:'REST',transport:'Baileys',state:state.status,limits:{maxMediaBytes:MAX_MEDIA,sendDelayMs:SEND_DELAY}}));
app.get('/metrics',(req,res)=>res.json({uptime:process.uptime(),memory:process.memoryUsage(),stats:{...stats},history:history.length,contacts:contacts.length}));
app.get('/uptime',(req,res)=>res.json({uptimeSeconds:Math.floor(process.uptime()),startedAt:new Date(state.started).toISOString()}));

app.get('/qr',secure,(req,res)=>{ if(!state.qr||state.qrExpires<Date.now()) return res.status(404).json({success:false,error:'QR not available. Call POST /connect.'}); res.json({success:true,qr:state.qr,expiresAt:state.qrExpires}); });
app.get('/qr-image',secure,(req,res)=>{ if(!state.qrImage||state.qrExpires<Date.now()) return res.status(404).json({success:false,error:'QR not available'}); res.json({success:true,dataUrl:state.qrImage,expiresAt:state.qrExpires}); });
app.post('/connect',secure,asyncRoute(async(req,res)=>{ await connect();res.json({success:true,message:'Connection initialization requested',state:state.status}); }));
app.post('/pair',secure,asyncRoute(async(req,res)=>{ const phone=String(req.body.phone||'').replace(/\D/g,'');if(phone.length<8||phone.length>15) return replyError(res,new Error('Provide phone number with country code')); await connect(); for(let i=0;!state.sock&&i<40;i++) await new Promise(r=>setTimeout(r,250)); if(!state.sock) return replyError(res,new Error('WhatsApp socket is not ready yet. Retry in a few seconds.'),409); const code=await state.sock.requestPairingCode(phone);res.json({success:true,code,phone}); }));
app.post('/disconnect',secure,asyncRoute(async(req,res)=>{ state.manual=true;clearTimeout(state.reconnectTimer); if(state.sock) await state.sock.logout();state.sock=null;state.status='disconnected';state.me=null;res.json({success:true,message:'WhatsApp disconnected'}); }));
app.post('/reconnect',secure,asyncRoute(async(req,res)=>{ if(state.sock){try{state.sock.end(undefined)}catch{}} state.sock=null;state.status='disconnected';await connect();res.json({success:true,message:'Reconnect requested'}); }));
app.post('/reset',secure,asyncRoute(async(req,res)=>{ state.manual=true;try{if(state.sock) await state.sock.logout()}catch{} state.sock=null;state.status='disconnected';fs.rmSync(AUTH_DIR,{recursive:true,force:true});fs.mkdirSync(AUTH_DIR,{recursive:true,mode:0o700});state.qr=null;state.qrImage=null;await connect();res.json({success:true,message:'Session reset; new QR requested'}); }));
app.get('/connection-info',secure,(req,res)=>res.json(snapshot()));

app.post('/send-message',secure,asyncRoute(async(req,res)=>{ const to=req.body.to;const text=String(req.body.message||req.body.text||'');if(!text.trim()||text.length>4096) return replyError(res,new Error('Message must be 1–4096 characters'));res.json(await send(to,{text})); }));
app.post('/send-media',secure,asyncRoute(async(req,res)=>{ const b=mediaBuffer(req.body);const mime=req.body.mimetype||'application/octet-stream';res.json(await send(req.body.to,mediaPayload(b,mime,req.body.fileName,req.body.caption,req.body.kind))); }));
for(const [route,kind] of [['/send-image','image'],['/send-document','document'],['/send-video','video'],['/send-audio','audio']]) app.post(route,secure,asyncRoute(async(req,res)=>{const b=mediaBuffer(req.body);const mime=req.body.mimetype||({image:'image/jpeg',video:'video/mp4',audio:'audio/mpeg',document:'application/octet-stream'}[kind]);res.json(await send(req.body.to,mediaPayload(b,mime,req.body.fileName,req.body.caption,kind)));}));
app.post('/campaigns/send',secure,asyncRoute(async(req,res)=>{const rows=Array.isArray(req.body.recipients)?req.body.recipients:[];if(!rows.length||rows.length>50)throw new Error('Provide 1 to 50 recipients per campaign');const shared=String(req.body.message||'');const results=[];for(const row of rows){const consent=['yes','true','1','y'].includes(String(row.consent||'').toLowerCase());if(!consent){results.push({phone:String(row.phone||''),status:'skipped_no_consent'});continue;}try{const text=String(row.message||shared);if(!text.trim())throw new Error('Message is empty');const sent=await send(row.phone,{text});results.push({phone:String(row.phone||''),status:'accepted',id:sent.id});}catch(e){results.push({phone:String(row.phone||''),status:'failed',error:e.message});}}res.json({success:true,total:rows.length,results,summary:{accepted:results.filter(x=>x.status==='accepted').length,skipped:results.filter(x=>x.status==='skipped_no_consent').length,failed:results.filter(x=>x.status==='failed').length}});}));
app.post('/send-location',secure,asyncRoute(async(req,res)=>{const latitude=Number(req.body.latitude),longitude=Number(req.body.longitude);if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180)return replyError(res,new Error('Valid latitude and longitude required'));res.json(await send(req.body.to,{location:{degreesLatitude:latitude,degreesLongitude:longitude,name:String(req.body.name||'')}}));}));

app.get('/contacts',secure,(req,res)=>res.json({success:true,contacts}));
app.post('/contacts/import',secure,(req,res)=>{const rows=Array.isArray(req.body.contacts)?req.body.contacts:[];let added=0;for(const row of rows){const phone=String(row.phone||row.number||'').replace(/\D/g,'');if(phone.length<8||phone.length>15)continue;const exists=contacts.some(c=>c.phone===phone);if(!exists){contacts.push({id:crypto.randomUUID(),phone,name:String(row.name||'').slice(0,100),consent:['yes','true','1','y'].includes(String(row.consent||row.opt_in||'').toLowerCase()),createdAt:new Date().toISOString()});added++;}}writeJSON('contacts.json',contacts);const ins=db.prepare('INSERT OR IGNORE INTO contacts(id,phone,name,consent,created_at) VALUES(?,?,?,?,?)');for(const c of contacts){ins.run(c.id,c.phone,c.name,c.consent?1:0,c.createdAt||new Date().toISOString());}res.json({success:true,added,total:contacts.length});});
app.get('/contacts/export',secure,(req,res)=>{const csv=['name,phone,consent',...contacts.map(c=>[c.name,c.phone,c.consent?'yes':'no'].map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(','))].join('\n');res.type('text/csv').attachment('rb-contacts.csv').send(csv);});

app.get('/groups',secure,asyncRoute(async(req,res)=>{if(!connected())return replyError(res,new Error('WhatsApp is not connected'),409);const groups=await state.sock.groupFetchAllParticipating();res.json({success:true,groups:Object.values(groups).map(g=>({id:g.id,subject:g.subject,owner:g.owner,participants:g.participants?.length||0,announce:g.announce}))});}));
app.get('/groups/:id',secure,asyncRoute(async(req,res)=>{const g=await state.sock.groupMetadata(req.params.id);res.json({success:true,group:g});}));
app.get('/groups/:id/participants',secure,asyncRoute(async(req,res)=>{const g=await state.sock.groupMetadata(req.params.id);res.json({success:true,participants:(g.participants||[]).map(p=>({id:p.id,admin:p.admin||null}))});}));
app.get('/messages',secure,(req,res)=>{let rows=history;if(req.query.jid)rows=rows.filter(m=>m.jid===req.query.jid);res.json({success:true,messages:rows.slice(0,Math.min(500,Number(req.query.limit)||100))});});
app.get('/messages/:id',secure,(req,res)=>{const m=history.find(x=>x.id===req.params.id);if(!m)return replyError(res,new Error('Message not found'),404);res.json({success:true,message:m});});
app.get('/chats',secure,(req,res)=>{const map=new Map();for(const m of history){if(!map.has(m.jid))map.set(m.jid,{id:m.jid,lastMessage:m, count:0});map.get(m.jid).count++;}res.json({success:true,chats:[...map.values()]});});
app.get('/chats/:id',secure,(req,res)=>res.json({success:true,chat:{id:req.params.id,messages:history.filter(m=>m.jid===req.params.id).slice(0,500)}}));

app.get('/session',secure,(req,res)=>res.json({success:true,linked:connected(),state:state.status,account:state.me,authFiles:fs.existsSync(AUTH_DIR)?fs.readdirSync(AUTH_DIR).length:0}));
app.get('/logs',secure,(req,res)=>res.json({success:true,logs:logs.slice(0,200)}));
app.get('/statistics',secure,(req,res)=>res.json({success:true,stats:{...stats},messages:history.length,contacts:contacts.length,uptime:process.uptime()}));
app.post('/session/backup',secure,(req,res)=>{const files=[];function walk(dir,base=''){for(const name of fs.readdirSync(dir)){const p=path.join(dir,name),rel=path.join(base,name);const st=fs.statSync(p);if(st.isDirectory())walk(p,rel);else files.push({path:rel,data:fs.readFileSync(p,'base64')});}}walk(AUTH_DIR);res.json({success:true,format:'rbwa-session-v1',createdAt:new Date().toISOString(),files});});
app.post('/session/restore',secure,(req,res)=>{const data=req.body;if(data.format!=='rbwa-session-v1'||!Array.isArray(data.files)||data.files.length>200) return replyError(res,new Error('Invalid session backup'));state.manual=true;try{if(state.sock)state.sock.end(undefined)}catch{}state.sock=null;fs.rmSync(AUTH_DIR,{recursive:true,force:true});fs.mkdirSync(AUTH_DIR,{recursive:true,mode:0o700});for(const f of data.files){const rel=String(f.path||'');if(!rel||rel.includes('..')||path.isAbsolute(rel))continue;const dest=path.join(AUTH_DIR,rel);fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});fs.writeFileSync(dest,Buffer.from(String(f.data||''),'base64'),{mode:0o600});}state.status='disconnected';res.json({success:true,message:'Session restored. Call POST /reconnect.'});});

app.get('/docs/API.md',(req,res)=>res.type('text/markdown').sendFile(path.join(__dirname,'docs','API.md')));
app.get('/qr.png',secure,asyncRoute(async(req,res)=>{if(!state.qr||state.qrExpires<Date.now())return res.status(404).json({success:false,error:'QR unavailable'});res.type('png').set('Cache-Control','no-store').send(await QRCode.toBuffer(state.qr,{type:'png',width:480,margin:2}));}));
const otpLimiter=new Map();
app.post('/send-otp',secure,asyncRoute(async(req,res)=>{
 const phone=String(req.body.phone||req.body.to||'').replace(/\D/g,'');
 if(phone.length<8||phone.length>15)return replyError(res,new Error('Valid phone number with country code is required'));
 if(Date.now()-(otpLimiter.get(phone)||0)<60000)return replyError(res,new Error('Wait 60 seconds before requesting another OTP'),429);
 const code=String(crypto.randomInt(0,1000000)).padStart(6,'0'),hash=crypto.createHash('sha256').update(code).digest('hex'),expires=Date.now()+300000;
 db.prepare('INSERT OR REPLACE INTO otp_metadata(phone,code_hash,expires_at,attempts,updated_at) VALUES(?,?,?,0,?)').run(phone,hash,expires,new Date().toISOString());
 try{await send(phone,{text:'Your verification OTP is '+code+'. It expires in 5 minutes. Do not share this code.'});otpLimiter.set(phone,Date.now());res.json({success:true,message:'OTP sent',expiresIn:300});}catch(e){db.prepare('DELETE FROM otp_metadata WHERE phone=?').run(phone);throw e;}
}));
app.post('/verify-otp',secure,(req,res)=>{
 const phone=String(req.body.phone||'').replace(/\D/g,''),code=String(req.body.otp||''),row=db.prepare('SELECT * FROM otp_metadata WHERE phone=?').get(phone);
 if(!row||Date.now()>row.expires_at)return replyError(res,new Error('OTP expired or not found'),400);
 if(row.attempts>=5){db.prepare('DELETE FROM otp_metadata WHERE phone=?').run(phone);return replyError(res,new Error('Too many verification attempts'),429);}
 const a=Buffer.from(crypto.createHash('sha256').update(code).digest('hex')),b=Buffer.from(row.code_hash),valid=a.length===b.length&&crypto.timingSafeEqual(a,b);
 if(!valid){db.prepare('UPDATE otp_metadata SET attempts=attempts+1 WHERE phone=?').run(phone);return replyError(res,new Error('Invalid OTP'),400);}
 db.prepare('DELETE FROM otp_metadata WHERE phone=?').run(phone);res.json({success:true,verified:true});
});
app.get('/settings',secure,(req,res)=>{const rows=db.prepare('SELECT key,value,updated_at FROM settings ORDER BY key').all();res.json({success:true,settings:Object.fromEntries(rows.map(x=>[x.key,{value:JSON.parse(x.value),updatedAt:x.updated_at}]))});});
app.put('/settings',secure,(req,res)=>{const entries=Object.entries(req.body||{}).slice(0,50),save=db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at');const tx=db.transaction(items=>items.forEach(([k,v])=>{if(!/^[a-zA-Z0-9_.-]{1,64}$/.test(k))throw new Error('Invalid setting key');save.run(k,JSON.stringify(v),new Date().toISOString());}));tx(entries);res.json({success:true,updated:entries.length});});
app.get('/webhooks',secure,(req,res)=>{const row=db.prepare("SELECT value FROM settings WHERE key='webhooks'").get();res.json({success:true,webhooks:row?JSON.parse(row.value):[]});});
app.post('/webhooks',secure,(req,res)=>{let parsed;try{parsed=new URL(String(req.body.url||''));}catch{return replyError(res,new Error('Valid webhook URL required'));}if(parsed.protocol!=='https:')return replyError(res,new Error('Webhook URL must use HTTPS'));const row=db.prepare("SELECT value FROM settings WHERE key='webhooks'").get(),list=row?JSON.parse(row.value):[];if(list.length>=20)return replyError(res,new Error('Maximum 20 webhook definitions'));const item={id:crypto.randomUUID(),url:parsed.toString(),events:Array.isArray(req.body.events)?req.body.events.slice(0,20):['message.sent'],enabled:req.body.enabled!==false,createdAt:new Date().toISOString()};list.push(item);db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('webhooks',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(JSON.stringify(list),new Date().toISOString());res.status(201).json({success:true,webhook:item,note:'Webhook configuration saved; outbound delivery is not enabled in this release.'});});
app.use((err,req,res,next)=>{stats.failed++;state.lastError=err.message;log('error','Request failed',{path:req.path,error:err.message});if(res.headersSent)return next(err);res.status(err.status||500).json({success:false,error:err.message||'Internal server error'});});
app.listen(PORT,HOST,()=>{log('info','RB WhatsApp Manager Ultimate listening',{host:HOST,port:PORT});connect().catch(e=>{state.lastError=e.message;log('error','Initial connection failed',{error:e.message});});});
process.on('SIGTERM',()=>{state.manual=true;clearTimeout(state.reconnectTimer);try{state.sock?.end(undefined)}catch{}process.exit(0);});
process.on('SIGINT',()=>{state.manual=true;try{state.sock?.end(undefined)}catch{}process.exit(0);});
