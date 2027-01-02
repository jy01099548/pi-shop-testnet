import express from "express";
import fs from "fs";
import tls from "tls";
import net from "net";
import dns from "dns";
import PiNetworkPkg from "pi-backend";
const PiNetwork = PiNetworkPkg.default || PiNetworkPkg;
const app = express();
app.use(express.json({limit:"8mb"}));
app.use(express.static(".",{etag:true,maxAge:"1h",setHeaders:(res,filePath)=>{if(filePath.endsWith(".html"))res.setHeader("Cache-Control","no-cache");else if(/\.(webp|jpg|jpeg|png|gif|svg|mp4|mp3|woff2?)$/i.test(filePath))res.setHeader("Cache-Control","public, max-age=3600, must-revalidate")}}));
app.get("/coffee-game.html",(req,res)=>res.sendFile(__dirname+"/coffee-game.html"));

const KEY = () => (process.env.PI_API_KEY || "").trim();
const SEED = () => (process.env.PI_WALLET_SEED || "").trim();

/* ===== 钱包/挖矿数据（服务端保存） ===== */
const DB_FILE = process.env.WALLET_DB || (fs.existsSync("/data") ? "/data/wallet-db.json" : "./wallet-db.json");
let db = { users: {}, processed: {}, messages: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); if(!db.messages)db.messages=[]; } catch (e) {}
if(db.poolPku==null)db.poolPku=500; /* 测试网兑换池种子 500 PKU，主网改为充值收入注入 */
function saveDb() { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) {} }
function stamp(a){a.push(new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"}));return a}
function getUser(uid, username) {
  if (!db.users[uid]) db.users[uid] = { username, pkc: 0, pku: 0, mineStart: 0, records: [], friends: [], friendReqs: [], profile: { nickname: "", bio: "", avatar: "" } };
  if (!db.users[uid].profile) db.users[uid].profile = { nickname: "", bio: "", avatar: "" };
  if (!db.users[uid].friends) db.users[uid].friends = [];
  if (!db.users[uid].friendReqs) db.users[uid].friendReqs = [];
  if (!db.users[uid].inviteCode) db.users[uid].inviteCode = ("PKC" + uid.replace(/[^a-zA-Z0-9]/g,"").slice(0,6)).toUpperCase();
  if (db.users[uid].inviteCount==null) db.users[uid].inviteCount = 0;
  if (db.users[uid].inviteReward==null) db.users[uid].inviteReward = 0;
  if (username) db.users[uid].username = username;
  return db.users[uid];
}
const TOTAL_SUPPLY=21000000;
function totalMinedAll(){return Object.values(db.users).reduce((sum,x)=>sum+x.pkc+(x.mineStart?Math.min((x.mineRate||0.5)*24,(Date.now()-x.mineStart)/1000*(x.mineRate||0.5)/3600):0),0)}
function currentRate(){const t=totalMinedAll();if(t>=15000000)return 0.0625;if(t>=10000000)return 0.125;if(t>=5000000)return 0.25;return 0.5}
function settle(u) {
  if (!u.mineStart) return 0;
  const elapsed = (Date.now() - u.mineStart) / 1000;
  const rate=u.mineRate||0.5; const mined = Math.min(rate*24, elapsed * rate / 3600);
  if (elapsed >= 86400) {
    u.pkc += rate*24; u.totalEarned=(u.totalEarned||0)+rate*24; u.mineStart = 0;
    u.records.unshift(stamp(["挖矿一轮完成", "+"+(rate*24).toFixed(4)+" PKC"]));
    if (u.invitedBy && !u.inviteRoundRewarded) {
      const inv = db.users[u.invitedBy];
      if (inv) { inv.pkc += 7; inv.inviteReward = (inv.inviteReward||0) + 7; inv.records.unshift(stamp(["邀请好友挖满一轮奖励", "+7.0000 PKC"])); }
      u.inviteRoundRewarded = true;
    }
    saveDb(); return 0;
  }
  return mined;
}
/* ===== 社区聊天积分：进广场 +5、聊天每条 +1，社区每天最高 10 PKC；与游戏厅每日上限分开计算 ===== */
const CHAT_REWARD_CAP = 10;
function chatRewardDay(){return new Date().toLocaleDateString("zh-CN",{timeZone:"Asia/Shanghai"})}
function chatRewardState(u){
  const day=chatRewardDay();
  if(u.chatRewardDay!==day){u.chatRewardDay=day;u.chatRewardToday=0}
  const today=Math.min(CHAT_REWARD_CAP,Math.max(0,Number(u.chatRewardToday)||0));
  u.chatRewardToday=today;
  return {day,today,cap:CHAT_REWARD_CAP,remaining:CHAT_REWARD_CAP-today,enterClaimed:u.chatEnterDay===day};
}
function grantChatReward(u,amount,label){
  const st=chatRewardState(u);
  const earned=Math.min(Math.max(0,Number(amount)||0),st.remaining);
  if(earned>0){
    u.pkc=(u.pkc||0)+earned;
    u.totalEarned=(u.totalEarned||0)+earned;
    u.chatRewardToday=st.today+earned;
    u.records=u.records||[];
    u.records.unshift(stamp([label,"+"+earned.toFixed(4)+" PKC"]));
  }
  return {...chatRewardState(u),earned};
}
function walletView(u) { if(u.username==="Atik120888"&&!u.spentBackfilled){u.totalSpent=(u.totalSpent||0)+10;u.spentBackfilled=true;saveDb();}
  const mined = settle(u);
  const totalMined = totalMinedAll();
  return {
    pkc: u.pkc + mined, totalEarned: Math.max(u.totalEarned||0, u.pkc+mined+(u.totalSpent||0)), totalSpent: u.totalSpent||0, pku: u.pku, mined,
    mineStart: u.mineStart, mining: !!u.mineStart,
    totalMined, rate:u.mineStart?(u.mineRate||0.5):currentRate(), totalSupply:TOTAL_SUPPLY, userCount:Object.keys(db.users).length, records: u.records.slice(0, 30), inviteCode: u.inviteCode, userId: u.inviteCode, invitedBy: !!u.invitedBy, inviteCount: u.inviteCount||0, inviteReward: u.inviteReward||0, poolPku: db.poolPku||0, chatReward: chatRewardState(u), profile: u.profile || { nickname: "", bio: "", avatar: "" }
  };
}
async function verifyUser(accessToken) {
  if (!accessToken) return null;
  const r = await fetch("https://api.minepi.com/v2/me", { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!r.ok) return null;
  const me = await r.json();
  return me && me.uid ? me : null;
}

/* ===== 邮箱通知：优先 Brevo HTTPS API（BREVO_API_KEY/BREVO_SENDER），SMTP 备用 =====
   Railway 免费/试用/Hobby 版封 SMTP 端口，HTTPS API 不受影响；BREVO_SENDER 必须是
   Brevo 后台已验证的发件邮箱（单邮箱验证或域名验证）。广场/群/私聊新消息提醒。
   防刷限频：同一收件人同一会话冷却（广场30分钟/群5分钟/私聊2分钟），每人每天最多20封，
   全站每小时最多120封，发送串行排队。微信号只存档，暂无发送通道。 */
const BREVO_API_KEY = () => (process.env.BREVO_API_KEY || "").trim();
const BREVO_SENDER = () => (process.env.BREVO_SENDER || "").trim();
const SMTP_USER = () => (process.env.SMTP_USER || "").trim();
const SMTP_PASS = () => (process.env.SMTP_PASS || "").replace(/\s+/g, ""); /* 授权码复制时可能带空格，全部去掉 */
const SMTP_HOST = () => (process.env.SMTP_HOST || "smtp.qq.com").trim();
const SMTP_PORT = () => Number(process.env.SMTP_PORT) || 465;
const NOTIFY_DAILY_CAP = 20, NOTIFY_HOURLY_CAP = 120;
const NOTIFY_COOLDOWN = { plaza: 30 * 60000, group: 5 * 60000, dm: 2 * 60000, test: 60000 };
let notifyHour = { start: 0, count: 0 };
let mailQueue = Promise.resolve(), mailQueued = 0;
function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || "")) && String(e).length <= 80; }
function brevoConfigured() { return !!(BREVO_API_KEY() && validEmail(BREVO_SENDER())); }
function smtpConfigured() { return !!(SMTP_USER() && SMTP_PASS()); }
function mailConfigured() { return brevoConfigured() || smtpConfigured(); }
function mailProvider() { return brevoConfigured() ? "brevo" : (smtpConfigured() ? "smtp" : ""); }
function maskEmail(e) { const a = String(e || "").split("@"); return a.length === 2 ? a[0].slice(0, 2) + "***@" + a[1] : ""; }
function notifyPreview(text) {
  let t = String(text || "");
  if (/data:image\//.test(t) || /^\[图片/.test(t)) return "[图片]";
  t = t.replace(/data:[^\s]+/g, "[附件]").replace(/\s+/g, " ").trim();
  return t.length > 80 ? t.slice(0, 80) + "…" : (t || "[新消息]");
}
/* 展开 AggregateError：Node 双栈连接全失败时 e.message 是空的，只报 "AggregateError" 看不出原因，
   真正的 code/address 在 e.errors[] 里，必须逐个展开 */
function describeSmtpError(err) {
  if (!err) return "未知错误";
  const parts = [];
  if (err.code) parts.push(err.code);
  if (err.syscall) parts.push(err.syscall);
  if (err.address) parts.push(err.address + (err.port ? ":" + err.port : ""));
  const msg = String(err.message || "").trim();
  /* message 常是 "connect ECONNREFUSED 1.2.3.4:465" 这种与 code/address 重复的，不再重复拼 */
  if (msg && msg !== "AggregateError" && !(err.code && msg.includes(err.code) && err.address && msg.includes(err.address))) parts.push(msg);
  if (Array.isArray(err.errors) && err.errors.length)
    parts.push("[" + err.errors.map(e => describeSmtpError(e)).join(" | ") + "]");
  return parts.join(" ") || String(err);
}
const SMTP_NET_CODES = ["ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ECONNRESET", "EPIPE", "ENOTFOUND", "EAI_AGAIN"];
function smtpOnce(to, subject, text, host, port, mode, user, pass) {
  return new Promise((resolve, reject) => {
    const b64 = s => Buffer.from(String(s), "utf8").toString("base64");
    const body = ["From: =?UTF-8?B?" + b64("派酷社区") + "?= <" + user + ">",
      "To: <" + to + ">",
      "Subject: =?UTF-8?B?" + b64(subject) + "?=",
      "Date: " + new Date().toUTCString(),
      "Message-ID: <" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10) + "@paiku.local>",
      "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64", "", b64(text), "."].join("\r\n") + "\r\n";
    let sock = null, buf = "", state = "connect", extensions = "", done = false, bodySent = false;
    const timer = setTimeout(() => {
      const e = new Error("SMTP总超时15秒 stage=" + state); e.code = "ETIMEDOUT"; finish(e);
    }, 15000);
    function finish(err) {
      if (done) return; done = true; clearTimeout(timer);
      if (err) {
        err.stage = state; err.port = port; err.mode = mode;
        if (err.retryable == null) err.retryable = !bodySent; /* 正文已发出后失败不换端口重试，防重复发 */
      }
      try { if (sock) sock.destroy(); } catch (e) {}
      err ? reject(err) : resolve({ port, mode });
    }
    function smtpFail(line, code) {
      const e = new Error("SMTP " + line.slice(0, 120)); e.smtpCode = code;
      /* 握手阶段被拒/服务暂不可用可换端口再试；535授权码错、550收件人错换端口也没用，直接报 */
      e.retryable = !bodySent && (state === "greeting" || state === "ehlo" || state === "ehlo2" || state === "starttls" || code === 421 || code === 450 || code === 451);
      if (code === 535) e.message += "（授权码不对或SMTP服务未开启）";
      finish(e);
    }
    function write(line) { sock.write(line + "\r\n"); }
    function startAuth() {
      if (/AUTH[^\n]*PLAIN/i.test(extensions) && !/AUTH[^\n]*LOGIN/i.test(extensions)) {
        state = "authDone"; write("AUTH PLAIN " + b64("\0" + user + "\0" + pass));
      } else { state = "authUser"; write("AUTH LOGIN"); }
    }
    function handleLine(line) {
      if (/^\d{3}-/.test(line)) { extensions += line + "\n"; return; } /* 多行响应未结束 */
      const code = Number(line.slice(0, 3));
      switch (state) {
        case "greeting":
          if (code !== 220) return smtpFail(line, code);
          state = "ehlo"; extensions = ""; return write("EHLO [127.0.0.1]");
        case "ehlo":
          if (code !== 250) return smtpFail(line, code);
          if (mode === "starttls") {
            if (!/STARTTLS/i.test(extensions + line)) {
              const e = new Error("服务器未宣告STARTTLS"); e.retryable = true; return finish(e);
            }
            state = "starttls"; return write("STARTTLS");
          }
          return startAuth();
        case "starttls": {
          if (code !== 220) return smtpFail(line, code);
          state = "tlsUpgrade"; buf = "";
          const plain = sock;
          plain.removeAllListeners("data"); plain.removeAllListeners("error");
          plain.removeAllListeners("timeout"); plain.removeAllListeners("close");
          sock = tls.connect({ socket: plain, servername: host });
          attach(sock);
          sock.once("secureConnect", () => { state = "ehlo2"; extensions = ""; write("EHLO [127.0.0.1]"); });
          return;
        }
        case "ehlo2":
          if (code !== 250) return smtpFail(line, code);
          return startAuth();
        case "authUser":
          if (code !== 334) return smtpFail(line, code);
          state = "authPass"; return write(b64(user));
        case "authPass":
          if (code !== 334) return smtpFail(line, code);
          state = "authDone"; return write(b64(pass));
        case "authDone":
          if (code !== 235) return smtpFail(line, code);
          state = "mail"; return write("MAIL FROM:<" + user + ">");
        case "mail":
          if (code !== 250) return smtpFail(line, code);
          state = "rcpt"; return write("RCPT TO:<" + to + ">");
        case "rcpt":
          if (code !== 250 && code !== 251) return smtpFail(line, code);
          state = "data"; return write("DATA");
        case "data":
          if (code !== 354) return smtpFail(line, code);
          state = "body"; bodySent = true; sock.write(body); return;
        case "body":
          if (code !== 250) return smtpFail(line, code);
          try { write("QUIT"); } catch (e) {}
          return finish(null);
        default:
          return smtpFail(line, code);
      }
    }
    function attach(s) {
      s.setTimeout(8000, () => {
        const e = new Error("连接/等待超时8秒无响应 stage=" + state + "（端口可能被封）");
        e.code = "ETIMEDOUT"; finish(e);
      });
      s.on("error", finish);
      s.on("close", () => {
        if (!done) { const e = new Error("连接被关闭 stage=" + state); e.code = "ECONNRESET"; finish(e); }
      });
      s.on("data", chunk => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
          if (line) handleLine(line);
          if (done) return;
        }
      });
    }
    /* 强制IPv4：Railway出站IPv6默认关，双栈连接会把IPv6失败和IPv4失败打包成AggregateError */
    const opts = { host, port, family: 4, autoSelectFamily: false,
      lookup: (h, o, cb) => dns.lookup(h, { family: 4 }, (err, address) => cb(err, address, 4)) };
    state = "greeting";
    sock = mode === "ssl" ? tls.connect({ ...opts, servername: host }) : net.connect(opts);
    attach(sock);
  });
}
/* 587 STARTTLS 与 465 隐式SSL 自动轮试（SMTP_PORT设了就先试它）；都连不上多半是Railway封SMTP */
async function sendSmtpMail(to, subject, text) {
  const user = SMTP_USER(), pass = SMTP_PASS();
  if (!user || !pass) throw new Error("SMTP未配置");
  const host = SMTP_HOST(), envPort = Number(process.env.SMTP_PORT) || 0;
  const order = [...new Set(envPort ? [envPort, envPort === 465 ? 587 : 465] : [587, 465])];
  const failures = [];
  for (const port of order) {
    const mode = port === 465 ? "ssl" : "starttls";
    try {
      const r = await smtpOnce(to, subject, text, host, port, mode, user, pass);
      console.log("[smtp] 发送成功", host + ":" + r.port, r.mode, "to=" + maskEmail(to));
      return true;
    } catch (e) {
      const desc = port + "/" + mode + " stage=" + (e.stage || "?") + ": " + describeSmtpError(e);
      failures.push(desc);
      console.error("[smtp] 发送失败", host, desc.slice(0, 500));
      if (!e.retryable) throw new Error("SMTP发送失败（" + desc + "）");
    }
  }
  const netFail = failures.every(f => SMTP_NET_CODES.some(c => f.includes(c)));
  throw new Error("SMTP发送失败（" + failures.join("；") + "）" +
    (netFail ? "；465/587都连不上，Railway免费/试用/Hobby版封SMTP端口，换端口也发不了，需配Brevo HTTPS邮件API（BREVO_API_KEY/BREVO_SENDER）或升级Pro/迁服务器" : ""));
}
/* Brevo 事务邮件 API：POST https://api.brevo.com/v3/smtp/email，api-key 头鉴权，成功201带messageId */
async function sendBrevoMail(to, subject, text) {
  const key = BREVO_API_KEY(), sender = BREVO_SENDER();
  if (!key || !validEmail(sender)) throw new Error("Brevo未配置（需BREVO_API_KEY和已验证的BREVO_SENDER发件邮箱）");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let r;
  try {
    r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": key, "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        sender: { email: sender, name: "派酷社区" },
        to: [{ email: to }],
        subject: subject,
        textContent: text
      }),
      signal: ctrl.signal
    });
  } catch (e) {
    const msg = e && e.name === "AbortError" ? "Brevo接口15秒无响应" : "Brevo接口连不上：" + describeSmtpError(e);
    console.error("[brevo] 发送失败", msg.slice(0, 300));
    throw new Error(msg);
  } finally { clearTimeout(timer); }
  const raw = await r.text().catch(() => "");
  let data = null; try { data = JSON.parse(raw); } catch (e) {}
  if (!r.ok) {
    /* Brevo错误体 {code,message}：401=key不对，400多为发件邮箱未验证/收件人不合法 */
    const detail = data ? ((data.code ? data.code + " " : "") + (data.message || "")) : raw;
    const msg = "Brevo发送失败 HTTP " + r.status + (detail ? "：" + String(detail).slice(0, 200) : "");
    console.error("[brevo] 发送失败", msg.slice(0, 300));
    throw new Error(msg);
  }
  console.log("[brevo] 发送成功", "to=" + maskEmail(to), "messageId=" + ((data && data.messageId) || ""));
  return true;
}
/* 优先Brevo，失败且配了SMTP才走SMTP备用（Railway封端口时备用会超时，错误里两个原因都报） */
async function sendMail(to, subject, text) {
  if (brevoConfigured()) {
    try { return await sendBrevoMail(to, subject, text); }
    catch (e) {
      if (!smtpConfigured()) throw e;
      try { return await sendSmtpMail(to, subject, text); }
      catch (e2) { throw new Error(describeSmtpError(e) + "；SMTP备用也失败：" + describeSmtpError(e2)); }
    }
  }
  if (smtpConfigured()) return sendSmtpMail(to, subject, text);
  throw new Error("邮件未配置（需BREVO_API_KEY/BREVO_SENDER或SMTP_USER/SMTP_PASS）");
}
function queueMail(to, subject, text) {
  if (mailQueued >= 50) return Promise.reject(new Error("邮件队列已满"));
  mailQueued++;
  const job = mailQueue.then(() => sendMail(to, subject, text));
  mailQueue = job.catch(() => {}).then(() => { mailQueued--; });
  return job;
}
/* 给一批用户名发通知（自动跳过发送者本人、未绑邮箱者、冷却中/超限者），异步不阻塞聊天 */
function notifyByEmail(usernames, senderName, kind, convKey, convLabel, previewText) {
  notifyByServerChan(usernames, senderName, kind, convKey, convLabel, previewText);
  notifyByFeishu(usernames, senderName, kind, convKey, convLabel, previewText);
  notifyByWechat(usernames, senderName, kind, convKey, convLabel, previewText);
  if (!mailConfigured()) return;
  const now = Date.now();
  if (now - notifyHour.start >= 3600000) notifyHour = { start: now, count: 0 };
  const day = new Date().toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
  const cooldown = NOTIFY_COOLDOWN[kind] || 5 * 60000;
  const seen = new Set();
  for (const name of usernames || []) {
    if (!name || name === senderName || seen.has(name)) continue;
    seen.add(name);
    if (notifyHour.count >= NOTIFY_HOURLY_CAP) break;
    const u = Object.values(db.users).find(x => x.username === name);
    if (!u || !validEmail(u.notifyEmail)) continue;
    if (u.notifyDay !== day) { u.notifyDay = day; u.notifyToday = 0; }
    if ((u.notifyToday || 0) >= NOTIFY_DAILY_CAP) continue;
    u.notifyLast = u.notifyLast || {};
    if (now - (u.notifyLast[convKey] || 0) < cooldown) continue;
    u.notifyLast[convKey] = now;
    u.notifyToday = (u.notifyToday || 0) + 1;
    notifyHour.count++;
    const subject = "【派酷社区】" + convLabel + "有新消息";
    const text = senderName + " 在「" + convLabel + "」发了新消息：\n\n" + notifyPreview(previewText) +
      "\n\n打开 Pi 浏览器里的派酷应用，进「服务」就能看。\n（同一会话短时间内只提醒一次，每天最多 " + NOTIFY_DAILY_CAP + " 封；不想收可在服务页解除邮箱绑定）";
    queueMail(u.notifyEmail, subject, text).catch(e => console.error("notify mail fail", name, describeSmtpError(e).slice(0, 300)));
  }
  saveDb();
}
/* Server酱微信通知：SERVERCHAN_KEY */
let scLast={};
function notifyByServerChan(names,sender,kind,key,label,preview){const k=process.env.SERVERCHAN_KEY;if(!k)return;const now=Date.now(),cd=NOTIFY_COOLDOWN[kind]||300000;if(now-(scLast[key]||0)<cd)return;scLast[key]=now;fetch("https://sctapi.ftqq.com/"+k+".send",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({title:"派酷社区新消息",desp:sender+"在"+label+"："+notifyPreview(preview)})}).then(async r=>{let d=null;try{d=await r.json()}catch(e){}const code=d?d.code:null;console.log("serverchan code",code);if(code!==0)console.error("serverchan fail",code,d&&d.message)}).catch(e=>console.error("serverchan",e.message))}
/* 飞书机器人通知：FEISHU_WEBHOOK */
let feishuLast={};
function notifyByFeishu(names,sender,kind,key,label,preview){const url=process.env.FEISHU_WEBHOOK;if(!url)return;const now=Date.now(),cd=NOTIFY_COOLDOWN[kind]||300000;if(now-(feishuLast[key]||0)<cd)return;feishuLast[key]=now;fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({msg_type:"text",content:{text:"【派酷社区】"+sender+"在"+label+"发了新消息："+notifyPreview(preview)}})}).catch(e=>console.error("feishu",e.message))}
/* 微信公众号通知：WX_APPID/WX_SECRET/WX_TEMPLATE_ID，关注后openid绑定 */
let wxToken={v:"",exp:0};
function wxConfigured(){return !!(process.env.WX_APPID&&process.env.WX_SECRET&&process.env.WX_TEMPLATE_ID)}
async function wxAccess(){if(wxToken.v&&Date.now()<wxToken.exp)return wxToken.v;const r=await fetch("https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid="+encodeURIComponent(process.env.WX_APPID)+"&secret="+encodeURIComponent(process.env.WX_SECRET));const d=await r.json();if(!d.access_token)throw new Error("微信token失败"+(d.errmsg||""));wxToken={v:d.access_token,exp:Date.now()+(d.expires_in-300)*1000};return wxToken.v}
async function sendWx(openid,title,body){const t=await wxAccess();const r=await fetch("https://api.weixin.qq.com/cgi-bin/message/template/send?access_token="+t,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({touser:openid,template_id:process.env.WX_TEMPLATE_ID,data:{first:{value:title},keyword1:{value:body.slice(0,60)},keyword2:{value:new Date().toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})},remark:{value:"打开派酷查看"}}})});const d=await r.json();if(d.errcode)throw new Error("微信发送失败"+d.errcode+d.errmsg)}
function notifyByWechat(names,sender,kind,key,label,preview){if(!wxConfigured())return;const now=Date.now(),cd=NOTIFY_COOLDOWN[kind]||300000;for(const name of names||[]){if(!name||name===sender)continue;const u=Object.values(db.users).find(x=>x.username===name);if(!u||!u.wxOpenid)continue;u.wxLast=u.wxLast||{};if(now-(u.wxLast[key]||0)<cd)continue;u.wxLast[key]=now;sendWx(u.wxOpenid,"派酷社区新消息",sender+"在"+label+"："+notifyPreview(preview)).catch(e=>console.error("wx notify",name,e.message))}saveDb()}
app.post("/api/notify/bind", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const email = String(req.body.email || "").trim().slice(0, 80);
  const wechat = String(req.body.wechat || "").trim().slice(0, 40);
  if (email && !validEmail(email)) return res.json({ ok: false, error: "邮箱格式不对" });
  const u = getUser(me.uid, me.username);
  u.notifyEmail = email; u.notifyWechat = wechat;
  saveDb();
  res.json({ ok: true, email: maskEmail(email), wechat: wechat ? wechat.slice(0, 2) + "***" : "", smtpConfigured: mailConfigured(), mailConfigured: mailConfigured(), mailProvider: mailProvider() });
});
app.post("/api/notify/status", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  res.json({ ok: true, bound: !!u.notifyEmail, email: maskEmail(u.notifyEmail), wechat: u.notifyWechat ? String(u.notifyWechat).slice(0, 2) + "***" : "", smtpConfigured: mailConfigured(), mailConfigured: mailConfigured(), mailProvider: mailProvider() });
});
app.post("/api/notify/test", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  if (!validEmail(u.notifyEmail)) return res.json({ ok: false, error: "先绑定邮箱再发测试" });
  if (!mailConfigured()) return res.json({ ok: false, error: "服务器还没配邮件（BREVO_API_KEY/BREVO_SENDER 或 SMTP_USER/SMTP_PASS）" });
  const now = Date.now();
  u.notifyLast = u.notifyLast || {};
  if (now - (u.notifyLast.test || 0) < NOTIFY_COOLDOWN.test) return res.json({ ok: false, error: "测试邮件1分钟只能发一次" });
  u.notifyLast.test = now; saveDb();
  try {
    await queueMail(u.notifyEmail, "【派酷社区】邮箱通知测试", "这是一封测试邮件。\n\n收到它说明邮箱通知已开通：广场、群聊、私聊有新消息时，会发到这个邮箱提醒你。");
    res.json({ ok: true, email: maskEmail(u.notifyEmail) });
  } catch (e) {
    delete u.notifyLast.test; saveDb(); /* 失败不占冷却，修好可马上再测 */
    console.error("notify test fail", me.username, describeSmtpError(e).slice(0, 500));
    res.json({ ok: false, error: "发送失败：" + describeSmtpError(e).slice(0, 300) });
  }
});

let scTestLast={};
app.post("/api/notify/test-sc", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const k = process.env.SERVERCHAN_KEY;
  if (!k) return res.json({ ok: false, error: "服务器还没配 SERVERCHAN_KEY，微信通知没开通" });
  const now = Date.now();
  if (now - (scTestLast[me.username] || 0) < 60000) return res.json({ ok: false, error: "微信通知测试1分钟只能发一次" });
  scTestLast[me.username] = now;
  try {
    const r = await fetch("https://sctapi.ftqq.com/" + k + ".send", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ title: "派酷社区通知测试", desp: "这是一条测试通知。收到它说明微信通知已开通：广场、群聊、私聊有新消息时会提醒你。" }) });
    let d = null; try { d = await r.json(); } catch (e) {}
    const code = d ? d.code : null, message = d ? (d.message || "") : "";
    console.log("serverchan test code", code, me.username);
    if (code === 0) return res.json({ ok: true, code: code, message: message });
    delete scTestLast[me.username]; /* 失败不占冷却，修好可马上再测 */
    console.error("serverchan test fail", code, message);
    return res.json({ ok: false, code: code, message: message, error: "Server酱返回 code=" + code + (message ? "：" + message : "") });
  } catch (e) {
    delete scTestLast[me.username];
    console.error("serverchan test error", e.message);
    return res.json({ ok: false, error: "请求Server酱失败：" + e.message });
  }
});

app.post("/api/wallet", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  res.json({ ok: true, username: me.username, ...walletView(getUser(me.uid, me.username)) });
});

app.post("/api/chat/reward/status", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  res.json({ ok: true, chatReward: chatRewardState(u) });
});

app.post("/api/chat/reward/enter", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username); settle(u);
  const st = chatRewardState(u);
  let reward;
  if (st.enterClaimed) {
    reward = { ...st, earned: 0 };
  } else {
    u.chatEnterDay = st.day;
    reward = grantChatReward(u, 5, "每日进派酷广场奖励");
  }
  saveDb();
  res.json({ ok: true, chatReward: reward, pkc: u.pkc + settle(u) });
});

app.post("/api/profile", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const nickname = String(req.body.nickname || "").slice(0, 24);
  const bio = String(req.body.bio || "").slice(0, 80);
  const avatar = String(req.body.avatar || "");
  if (avatar && (!avatar.startsWith("data:image/") || avatar.length > 400000)) {
    return res.status(400).json({ ok: false, error: "头像图片过大" });
  }
  const u = getUser(me.uid, me.username);
  u.profile = { nickname, bio, avatar: avatar || u.profile.avatar || "" };
  saveDb();
  res.json({ ok: true, profile: u.profile });
});

app.post("/api/wallet/restore", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  settle(u);
  const pkc = Number(req.body.pkc), pku = Number(req.body.pku), mineStart = Number(req.body.mineStart);
  if (u.pkc===0 && u.pku===0 && pkc > 0 && pkc < 100000) u.pkc = pkc;
  if (u.pku===0 && pku > 0 && pku < 100000 && u.pkc===pkc) u.pku = pku;
  if (!u.mineStart && mineStart > 0 && Date.now() - mineStart < 86400000 && mineStart <= Date.now()) u.mineStart = mineStart;
  if (Array.isArray(req.body.records)) {
    const seen = new Set(u.records.map(r => r.join("|")));
    req.body.records.slice(0, 30).forEach(r => { if (Array.isArray(r) && !seen.has(r.join("|"))) u.records.push([String(r[0]).slice(0,60), String(r[1]).slice(0,40)]); });
  }
  saveDb();
  res.json({ ok: true, ...walletView(u) });
});


app.post("/api/mine/start", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  settle(u);
  if (!u.mineStart) {
    if(totalMinedAll()>=TOTAL_SUPPLY)return res.json({ok:false,error:"PKC 已挖完"});
    u.mineRate=currentRate();
    u.mineStart = Date.now();
    u.records.unshift(stamp(["开始挖矿（24小时一轮）", "+"+(u.mineRate*24)+" PKC/轮"]));
    if (u.invitedBy && !u.inviteFirstMineRewarded) { u.pkc += 5; u.inviteReward = (u.inviteReward||0) + 5; u.inviteFirstMineRewarded = true; u.records.unshift(stamp(["受邀首次挖矿奖励", "+5.0000 PKC"])); }
    saveDb();
  }
  res.json({ ok: true, ...walletView(u) });
});

app.post("/api/recharge/complete", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const paymentId = req.body.paymentId;
  if (db.processed[paymentId]) return res.json({ ok: true, ...walletView(getUser(me.uid, me.username)) });
  const cr = await fetch(`https://api.minepi.com/v2/payments/${paymentId}/complete`, {
    method: "POST",
    headers: { Authorization: `Key ${KEY()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ txid: req.body.txid })
  });
  if (!cr.ok) return res.status(cr.status).send(await cr.text());
  const pr = await fetch(`https://api.minepi.com/v2/payments/${paymentId}`, { headers: { Authorization: `Key ${KEY()}` } });
  const payment = await pr.json();
  const amount = Number(payment.amount);
  if (!pr.ok || !(amount > 0) || payment.user_uid !== me.uid || !payment.metadata || payment.metadata.type !== "recharge-pku") {
    return res.status(400).json({ ok: false, error: "充值订单核对失败" });
  }
  const u = getUser(me.uid, me.username);
  const bonus=Math.floor(amount/10)*2*(u.recharged?1:2); u.recharged=true; u.pku += amount + bonus; db.poolPku=(db.poolPku||0)+amount*0.1; /* 充值收入10%注入兑换池(1Pi充10PKU,注1PKU) */
  db.processed[paymentId] = true;
  u.records.unshift(stamp([`充值 ${amount} Pi 自动兑换${bonus?`（送${bonus} PKU）`:""}`, `+${(amount + bonus).toFixed(2)} PKU`]));
  saveDb();
  res.json({ ok: true, ...walletView(u) });
});


app.post("/api/exchange", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username); settle(u);
  const want = Math.floor(Number(req.body.pku)||0);
  const today = new Date().toISOString().slice(0,10);
  if(u.exchangeDay!==today){u.exchangeDay=today;u.exchangeToday=0}
  if(!(want>0)) return res.status(400).json({ok:false,error:"请输入兑换数量"});
  if(want>5-(u.exchangeToday||0)) return res.status(400).json({ok:false,error:"每人每天限兑 5 PKU，今天还能兑 "+Math.max(0,5-(u.exchangeToday||0))+" PKU"});
  if(want>(db.poolPku||0)) return res.status(400).json({ok:false,error:"兑换池只剩 "+(db.poolPku||0)+" PKU，本轮兑完暂停"});
  if(u.pkc<want*100) return res.status(400).json({ok:false,error:"PKC 不足，需要 "+(want*100)+" PKC"});
  u.pkc-=want*100;u.totalSpent=(u.totalSpent||0)+want*100; u.pku+=want; db.poolPku-=want; u.exchangeToday=(u.exchangeToday||0)+want;
  u.records.unshift(stamp(["PKC 兑换 PKU","-"+(want*100)+" PKC / +"+want+" PKU"]));
  saveDb();
  res.json({ok:true,...walletView(u)});
});

app.post("/api/exchange-pkc", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username); settle(u);
  const want = Math.floor(Number(req.body.pku)||0);
  if(!(want>0)) return res.status(400).json({ok:false,error:"请输入兑换数量"});
  if(u.pku<want) return res.status(400).json({ok:false,error:"PKU 不足"});
  u.pku-=want; u.pkc+=want*100;
  u.records.unshift(stamp(["PKU 兑换 PKC","-"+want+" PKU / +"+(want*100)+" PKC"]));
  saveDb(); res.json({ok:true,...walletView(u)});
});
app.post("/api/record-pi", async (req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false});const u=getUser(me.uid,me.username);u._piRec=u._piRec||{};if(u._piRec[req.body.paymentId])return res.json({ok:true});u._piRec[req.body.paymentId]=1;u.records=u.records||[];u.records.unshift({t:Date.now(),text:"购买 "+req.body.product+" -"+req.body.amount+" Pi"});saveDb();res.json({ok:true})});
app.post("/api/buy-pku", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username); settle(u);
  const amount = Math.ceil(Number(req.body.amount)||0);
  if(!(amount>0)) return res.status(400).json({ok:false,error:"金额错误"});
  if(u.pku<amount) return res.status(400).json({ok:false,error:"PKU 不足，请先充值 Pi 兑换 PKU"});
  u.pku-=amount; const rebate=req.body.noRebate?0:Math.floor(amount*0.1); u.pkc+=rebate; u.records.unshift(stamp(["购买 "+String(req.body.product||"商品").slice(0,40),"-"+amount+" PKU / 返 "+rebate+" PKC"])); saveDb();
  res.json({ok:true,rebate,...walletView(u)});
});
app.post("/api/withdraw", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const amount = Number(req.body.amount);
  const u = getUser(me.uid, me.username);
  settle(u);
  if (!(amount > 0)) return res.status(400).json({ ok: false, error: "请输入提币数量" });
  if (amount > u.pku) return res.status(400).json({ ok: false, error: "PKU 余额不足" });
  const piAmount = amount * 0.95;
  u.pku -= amount; saveDb();
  try {
    const pi = new PiNetwork(KEY(), SEED());
    const id = await pi.createPayment({ amount: piAmount, memo: "PKU提币（扣5%手续费）", metadata: { type: "pku-withdraw" }, uid: me.uid });
    const txid = await pi.submitPayment(id);
    await pi.completePayment(id, txid);
    u.records.unshift(stamp([`提币 ${amount.toFixed(2)} PKU（手续费5%）`, `到账 ${piAmount.toFixed(4)} Pi`]));
    saveDb();
    res.json({ ok: true, piAmount, txid, ...walletView(u) });
  } catch (e) {
    u.pku += amount; saveDb();
    res.status(500).json({ ok: false, error: "提币失败，PKU 已退回" });
  }
});

app.post("/api/approve", async (req, res) => {
  const r = await fetch(`https://api.minepi.com/v2/payments/${req.body.paymentId || req.body.id}/approve`, { method: "POST", headers: { Authorization: `Key ${KEY()}` } });
  res.status(r.status).send(await r.text());
});
app.post("/api/complete", async (req, res) => {
  const r = await fetch(`https://api.minepi.com/v2/payments/${req.body.paymentId || req.body.id}/complete`, {
    method: "POST",
    headers: { Authorization: `Key ${KEY()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ txid: req.body.txid })
  });
  res.status(r.status).send(await r.text());
});
app.post("/api/payout", async (req, res) => {
  try {
    const pi = new PiNetwork(KEY(), SEED());
    const id = await pi.createPayment({ amount: 0.1, memo: "测试币奖励", metadata: { type: "a2u-test" }, uid: req.body.uid });
    const txid = await pi.submitPayment(id);
    await pi.completePayment(id, txid);
    res.json({ ok: true, id, txid });
  } catch (e) {
    res.status(500).send("领取失败：" + (e.response ? e.response.status + " " + JSON.stringify(e.response.data) : e.message || e));
  }
});

app.post("/api/invite/bind", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const code=String(req.body.code||"").trim().toUpperCase(); if(!code) return res.json({ok:false,error:"请输入邀请码"});
  const u=getUser(me.uid,me.username);
  if(u.invitedBy) return res.json({ok:false,error:"你已绑定过邀请码"});
  if(code===u.inviteCode) return res.json({ok:false,error:"不能邀请自己"});
  const invUid=Object.keys(db.users).find(k=>db.users[k].inviteCode===code);
  if(!invUid) return res.json({ok:false,error:"邀请码不存在"});
  const inv=db.users[invUid];
  u.invitedBy=invUid; u.pkc+=5; u.inviteReward=(u.inviteReward||0)+5;
  u.records.unshift(stamp(["填写邀请码奖励","+5.0000 PKC"]));
  inv.pkc+=3; inv.inviteCount=(inv.inviteCount||0)+1; inv.inviteReward=(inv.inviteReward||0)+3;
  inv.records.unshift(stamp(["邀请好友绑定奖励","+3.0000 PKC"]));
  saveDb(); res.json({ok:true,...walletView(u)});
});

// opcpay 一人付
const OPC='https://ai6666.com/opcpay/api/pay/v1';
async function opc2(p,o,k){const r=await fetch('https://ai6666.com/opcpay/api/pay/v1'+p,{...(o||{}),headers:{'Content-Type':'application/json',Authorization:'Bearer '+k}});return r.json()} async function opc(path,opts){const r=await fetch(OPC+path,{...opts,headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.opcpay_api_key,...(opts&&opts.headers||{})}});return r.json();}
function opcKey(slug){if(slug==='baijiu2')return process.env.opcpay_baijiu2_key;if(slug==='baijiu')return process.env.opcpay_baijiu_key;if(slug==='beer2')return process.env.opcpay_beer2_key;if(!slug||slug==='beer')return process.env.opcpay_api_key;return null}
app.get("/api/opcpay/product",async(req,res)=>{try{const _k=opcKey(req.query.slug);if(!_k)return res.json({ok:false,error:'该商品支付宝项目还没开通'});res.json(await opc2('/product',{},_k))}catch(e){res.json({ok:false,error:String(e)})}});
app.get("/api/opcpay/capabilities",async(req,res)=>{try{const _k=opcKey(req.query.slug);if(!_k)return res.json({ok:false,error:'该商品支付宝项目还没开通'});res.json(await opc2('/capabilities',{},_k))}catch(e){res.json({ok:false,error:String(e)})}});


app.post("/api/opcpay/purchase",async(req,res)=>{try{const me=await verifyUser(req.body.accessToken);if(!me)return res.json({ok:false,error:'请先登录'});const _k=opcKey(req.body.slug);if(!_k)return res.json({ok:false,error:'该商品支付宝项目还没开通'});const key='opc-'+me.username+'-'+Date.now();const _pr=await opc2('/product',{},_k);const _sku=(_pr.data?.charging_options||_pr.charging_options)?.[0]?.sku_id;if(!_sku)return res.json({ok:false,error:'项目当前不接受新增购买，请先在一人付开通收款并配置套餐'});res.json(await opc2('/purchase',{method:'POST',body:JSON.stringify({user_id:me.username,idempotency_key:key,sku_id:_sku,callback_url:'https://pi-shop-testnet-production.up.railway.app/'})},_k))}catch(e){res.json({ok:false,error:String(e)})}});
app.post("/api/opcpay/access",async(req,res)=>{try{const me=await verifyUser(req.body.accessToken);if(!me)return res.json({ok:false,error:'请先登录'});const _k=opcKey(req.body.slug);if(!_k)return res.json({ok:false,error:'该商品支付宝项目还没开通'});res.json(await opc2('/access?user_id='+encodeURIComponent(me.username),{},_k))}catch(e){res.json({ok:false,error:String(e)})}});
app.get("/api/stats",(req,res)=>{res.json({ok:true,totalMined:totalMinedAll(),userCount:Object.keys(db.users).length,rate:currentRate(),poolPku:db.poolPku||0})});
app.get("/api/plaza", (req,res)=>{ (db.plaza||[]).forEach((m,i)=>{if(!m.id)m.id="old"+i}); const msgs=(db.plaza||[]).slice(-50).map(m=>{const u=Object.values(db.users).find(x=>x.username===m.name);return {...m,avatar:m.avatar||(u&&u.profile&&u.profile.avatar)||"",nickname:(u&&u.profile&&u.profile.nickname)||""}}); msgs.forEach(function(m){if(m.type==="redpacket"&&m.rp&&db.redpackets&&db.redpackets[m.rp])m.rpLeft=db.redpackets[m.rp].leftCount});msgs.forEach(function(m,i){if(!m.id)m.id="dmold"+i;var uu=Object.values(db.users).find(x=>x.username===m.from);m.nickname=uu&&uu.profile?uu.profile.nickname||m.from:m.from;if(uu&&uu.profile&&uu.profile.avatar)m.avatar=uu.profile.avatar});res.json({ok:true,messages:msgs}); });
app.post("/api/plaza/send", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const text=String(req.body.text||"").trim().slice(0,400000); if(!text) return res.json({ok:false,error:"内容为空"});
  if(!db.plaza) db.plaza=[];
  const pu=getUser(me.uid,me.username); db.plaza.push({id:"m"+Date.now(),ts:Date.now(),name:me.username,avatar:(pu.profile||{}).avatar||"",text,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})});
  if(db.plaza.length>200) db.plaza=db.plaza.slice(-200);
  const chatReward=grantChatReward(pu,1,"社区聊天奖励");
  saveDb(); res.json({ok:true,chatReward});
  notifyByEmail(Object.values(db.users).map(x=>x.username),me.username,"plaza","plaza","派酷社区广场",text);
});

app.post("/api/recall", async (req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});let arr=db.plaza||[];if(req.body.groupId){const g=(db.groups||[]).find(x=>x.id===req.body.groupId);if(g)arr=g.msgs}const m=arr.find(x=>x.id===req.body.id);if(!m||m.name!==me.username)return res.json({ok:false,error:"只能撤回自己的消息"});const ru=getUser(me.uid,me.username);if(!ru.records)ru.records=[];let refundMsg="撤回消息";if(m.type==="redpacket"&&m.rp&&db.redpackets&&db.redpackets[m.rp]){const rp=db.redpackets[m.rp];if(!rp.refunded){const left=Math.round((rp.left||0)*100)/100;if(left>0){if(rp.currency==="PKU")ru.pku=(ru.pku||0)+left;else ru.pkc=(ru.pkc||0)+left;refundMsg="撤回红包退回 +"+left+" "+(rp.currency||"PKC")}rp.refunded=true;rp.left=0}}m.text="你撤回了一条消息";m.type="recall";ru.records.unshift(stamp([refundMsg,""]));saveDb();res.json({ok:true})});
app.post("/api/friend/add", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username); const name=String(req.body.name||"").trim().slice(0,40);
  if(!name||name===me.username) return res.json({ok:false,error:"请输入好友用户名"});
  if(!u.friends)u.friends=[]; if(!u.friends.includes(name))u.friends.push(name);
  saveDb(); res.json({ok:true,friends:u.friends});
});
app.post("/api/redpacket/send", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username); settle(u);
  const amount=Math.round((Number(req.body.amount)||0)*100)/100, count=Math.min(100,Math.max(1,Math.floor(Number(req.body.count)||1))), cur=req.body.currency==="PKU"?"PKU":"PKC", mode=req.body.mode==="equal"?"equal":"lucky";
  if(!(amount>=count*0.01)) return res.json({ok:false,error:"红包总金额至少为个数×0.01"});
  const bal=cur==="PKU"?(u.pku||0):u.pkc; if(bal<amount) return res.json({ok:false,error:cur+" 可用余额不足"});
  if(cur==="PKU")u.pku-=amount; else u.pkc-=amount; if(!db.plaza)db.plaza=[]; if(!db.redpackets)db.redpackets={};
  const id="rp"+Date.now(); db.redpackets[id]={from:me.username,to:req.body.to||"",amount,left:amount,count,leftCount:count,claimed:{},currency:cur,mode};
  const bless=String(req.body.blessing||"恭喜发财，大吉大利").slice(0,30); const rpMsg={name:me.username,text:bless+"｜"+amount+" "+cur+"（"+count+"个，"+(mode==="equal"?"平均分":"拼手气")+"）",type:"redpacket",rp:id,blessing:bless,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})};if(req.body.to){if(!db.dms)db.dms=[];db.dms.push({from:me.username,to:req.body.to,text:rpMsg.text,type:"redpacket",rp:id,blessing:bless,time:rpMsg.time})}else if(req.body.group){var g=(db.groups||[]).find(function(x){return x.id===req.body.group});if(g){if(!g.msgs)g.msgs=[];g.msgs.push(rpMsg)}}else db.plaza.push(rpMsg);
  u.records.unshift(stamp(["发红包（"+count+"个，"+(mode==="equal"?"平均分":"拼手气")+"）","-"+amount+" "+cur])); saveDb(); res.json({ok:true,...walletView(u)});
  if(req.body.to)notifyByEmail([req.body.to],me.username,"dm","dm:"+me.username,"私聊","发了一个红包："+bless);
  else if(req.body.group){var _g=(db.groups||[]).find(function(x){return x.id===req.body.group});if(_g)notifyByEmail(_g.members,me.username,"group","group:"+_g.id,"群聊「"+_g.name+"」","发了一个红包："+bless);}
  else notifyByEmail(Object.values(db.users).map(x=>x.username),me.username,"plaza","plaza","派酷社区广场","发了一个红包："+bless);
});
function dispName(n){var uu=Object.values(db.users).find(function(x){return x.username===n});return (uu&&uu.profile&&uu.profile.nickname)||n}
function backfillClaim(rp){if(!rp.claimList)rp.claimList=[];Object.keys(rp.claimed||{}).forEach(function(n){var uu=Object.values(db.users).find(function(x){return x.username===n});var av=uu&&uu.profile?uu.profile.avatar||"":"";var ex=rp.claimList.find(function(x){return x.orig===n||x.name===n});if(!ex)rp.claimList.push({name:dispName(n),orig:n,avatar:av,got:rp.claimed[n],time:""});else{ex.orig=n;ex.name=dispName(n);if(av)ex.avatar=av}})}
app.post("/api/redpacket/claim", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const rp=(db.redpackets||{})[req.body.id]; if(rp)backfillClaim(rp); if(!rp||rp.leftCount<=0) return res.json({ok:false,error:"红包已领完"});
  if(rp.to&&rp.from===me.username) return res.json({ok:false,error:"自己发的红包不能自己领",from:dispName(rp.from),blessing:rp.blessing||"",currency:rp.currency||"PKC",amount:rp.amount,count:rp.count,claimedCount:Object.keys(rp.claimed).length,claimList:rp.claimList||[]});
  if(rp.claimed[me.username]) return res.json({ok:false,error:"你已领过这个红包",got:rp.claimed[me.username],from:dispName(rp.from),fromAvatar:((Object.values(db.users).find(x=>x.username===rp.from)||{}).profile||{}).avatar||"",blessing:rp.blessing||"恭喜发财，大吉大利",currency:rp.currency||"PKC",amount:rp.amount,count:rp.count,claimedCount:Object.keys(rp.claimed).length,claimList:rp.claimList||[]});
  const u=getUser(me.uid,me.username); settle(u);
  const got=rp.leftCount===1?rp.left:(rp.mode==="equal"?Math.round(rp.left/rp.leftCount*100)/100:Math.max(0.01,Math.round(Math.random()*(rp.left-rp.leftCount*0.01)*100)/100));
  rp.left-=got; rp.leftCount--; rp.claimed[me.username]=got; if(!rp.claimList)rp.claimList=[]; rp.claimList.push({name:dispName(me.username),orig:me.username,avatar:(u.profile||{}).avatar||"",got,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})}); if(rp.currency==="PKU")u.pku=(u.pku||0)+got; else u.pkc+=got; u.records.unshift(stamp(["领取红包","+"+got+" "+(rp.currency||"PKC")]));
  saveDb(); res.json({ok:true,got,from:dispName(rp.from),fromAvatar:((Object.values(db.users).find(x=>x.username===rp.from)||{}).profile||{}).avatar||"",blessing:rp.blessing||"恭喜发财，大吉大利",currency:rp.currency||"PKC",amount:rp.amount,count:rp.count,claimedCount:Object.keys(rp.claimed).length,claimList:rp.claimList||[],...walletView(u)});
});

function findUserByName(name){return Object.values(db.users).find(u=>u.username===name)}
app.get("/api/user-profile",(req,res)=>{const u=findUserByName(String(req.query.name||""));if(!u)return res.json({ok:false,error:"用户不存在"});res.json({ok:true,username:u.username,profile:u.profile||{}})});
app.post("/api/friend/request", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const target=findUserByName(String(req.body.name||"").trim()); if(!target) return res.json({ok:false,error:"用户不存在"});
  if(target.username===me.username) return res.json({ok:false,error:"不能加自己"});
  const u=getUser(me.uid,me.username); if((u.friends||[]).includes(target.username)) return res.json({ok:false,error:"已经是好友"});
  if(!target.friendReqs)target.friendReqs=[]; if(!target.friendReqs.includes(me.username))target.friendReqs.push(me.username);
  saveDb(); res.json({ok:true});
});
app.post("/api/friend/list", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username); res.json({ok:true,friends:u.friends||[],requests:u.friendReqs||[]});
});
app.post("/api/friend/accept", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username); const name=String(req.body.name||"");
  u.friendReqs=(u.friendReqs||[]).filter(n=>n!==name);
  if(!u.friends)u.friends=[]; if(!u.friends.includes(name))u.friends.push(name);
  const other=findUserByName(name); if(other){if(!other.friends)other.friends=[];if(!other.friends.includes(me.username))other.friends.push(me.username);}
  saveDb(); res.json({ok:true,friends:u.friends,requests:u.friendReqs});
});
app.post("/api/dm/send", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username); const to=String(req.body.to||"");
  if(!(u.friends||[]).includes(to)) return res.json({ok:false,error:"成为好友后才能私聊"});
  const text=String(req.body.text||"").trim().slice(0,400000); if(!text)return res.json({ok:false,error:"内容为空"});
  if(!db.dms)db.dms=[]; db.dms.push({id:"dm"+Date.now(),from:me.username,to,avatar:(u.profile||{}).avatar||"",text,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})});
  if(db.dms.length>1000)db.dms=db.dms.slice(-1000); saveDb(); res.json({ok:true});
  notifyByEmail([to],me.username,"dm","dm:"+me.username,"私聊",text);
});
app.post("/api/dm/list", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const other=String(req.body.other||"");
  const msgs=(db.dms||[]).filter(m=>(m.from===me.username&&m.to===other)||(m.from===other&&m.to===me.username)).slice(-50);
  msgs.forEach(function(m){if(m.type==="redpacket"&&m.rp&&db.redpackets&&db.redpackets[m.rp])m.rpLeft=db.redpackets[m.rp].leftCount});msgs.forEach(function(m,i){if(!m.id)m.id="dmold"+i;var uu=Object.values(db.users).find(x=>x.username===m.from);m.nickname=uu&&uu.profile?uu.profile.nickname||m.from:m.from;if(uu&&uu.profile&&uu.profile.avatar)m.avatar=uu.profile.avatar});res.json({ok:true,messages:msgs});
});

app.post("/api/dm/recall", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const m=(db.dms||[]).find(x=>x.id===req.body.id&&x.from===me.username); if(!m) return res.json({ok:false,error:"找不到消息"});
  m.text="你撤回了一条消息"; m.type="recall"; saveDb(); res.json({ok:true});
});
app.post("/api/group/create", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const name=String(req.body.name||"").trim().slice(0,30); if(!name)return res.json({ok:false,error:"请输入群名"});
  if(!db.groups)db.groups=[]; const g={id:String(100000+Math.floor(Math.random()*900000)),name,owner:me.username,members:[me.username],cap:500,msgs:[]}; db.groups.push(g); saveDb(); res.json({ok:true,group:g});
});
app.get("/api/group/list",(req,res)=>{res.json({ok:true,groups:(db.groups||[]).filter(function(g){return g.name.indexOf("World")<0}).map(g=>({id:g.id,name:g.name,owner:g.owner,count:g.members.length,cap:g.cap,last:g.msgs.length?g.msgs[g.msgs.length-1]:null}))})});
app.post("/api/group/join", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const g=(db.groups||[]).find(x=>x.id===req.body.id); if(!g)return res.json({ok:false,error:"群不存在"});
  if(!g.members.includes(me.username)){if(g.members.length>=g.cap)return res.json({ok:false,error:"群已满 "+g.cap+" 人，群主花 PKU 升级上限"});g.members.push(me.username);}
  saveDb(); res.json({ok:true,group:{id:g.id,name:g.name,owner:g.owner,members:g.members,count:g.members.length,cap:g.cap,announce:g.announce||""},messages:g.msgs.slice(-50).map(m=>{const u=Object.values(db.users).find(x=>x.username===m.name);return {...m,avatar:m.avatar||(u&&u.profile&&u.profile.avatar)||"",nickname:(u&&u.profile&&u.profile.nickname)||"",role:m.name===g.owner?"群主":"群员"}})});
});
app.post("/api/group/send", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const g=(db.groups||[]).find(x=>x.id===(req.body.id||req.body.groupId)); if(!g)return res.json({ok:false,error:"群不存在"});
  if(!g.members.includes(me.username))return res.json({ok:false,error:"先加入群聊"});
  const text=String(req.body.text||"").trim().slice(0,400000); if(!text)return res.json({ok:false,error:"内容为空"});
  const u=getUser(me.uid,me.username); g.msgs.push({id:"m"+Date.now(),ts:Date.now(),name:me.username,avatar:(u.profile||{}).avatar||"",text,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})});
  if(g.msgs.length>200)g.msgs=g.msgs.slice(-200);
  const chatReward=grantChatReward(u,1,"社区聊天奖励");
  saveDb(); res.json({ok:true,chatReward});
  notifyByEmail(g.members,me.username,"group","group:"+g.id,"群聊「"+g.name+"」",text);
});
app.post("/api/group/upgrade", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const g=(db.groups||[]).find(x=>x.id===req.body.id); if(!g)return res.json({ok:false,error:"群不存在"});
  if(g.owner!==me.username)return res.json({ok:false,error:"只有群主能升级"});
  const tiers={500:[1000,10],1000:[2000,25],2000:[3000,45],3000:[5000,80]}; const next=tiers[g.cap]; if(!next)return res.json({ok:false,error:"已是最高 5000 人"}); const u=getUser(me.uid,me.username); const cost=next[1]; if(u.pku<cost)return res.json({ok:false,error:"PKU 不足，升到 "+next[0]+" 人需 "+cost+" PKU"});
  u.pku-=cost; g.cap=next[0]; saveDb(); res.json({ok:true,cap:g.cap,...walletView(u)});
});
app.post("/api/chat/list", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username);
  const dms=(u.friends||[]).map(f=>{const ms=(db.dms||[]).filter(m=>(m.from===me.username&&m.to===f)||(m.from===f&&m.to===me.username));const last=ms[ms.length-1];const fu=findUserByName(f);return {type:"dm",name:f,avatar:(fu&&fu.profile&&fu.profile.avatar)||"",last:last?last.text:"",time:last?last.time:""}});
  const plazaLast=(db.plaza||[])[(db.plaza||[]).length-1];
  res.json({ok:true,chats:[{type:"plaza",name:"派酷社区广场",last:plazaLast?plazaLast.name+": "+String(plazaLast.text).slice(0,30):"",time:plazaLast?plazaLast.time:""}],dms,groups:(db.groups||[]).filter(function(g){return g.name.indexOf("World")<0}).map(g=>({type:"group",id:g.id,name:g.name,count:g.members.length,cap:g.cap,last:g.msgs.length?g.msgs[g.msgs.length-1].name+": "+String(g.msgs[g.msgs.length-1].text).slice(0,30):"",time:g.msgs.length?g.msgs[g.msgs.length-1].time:""}))});
});

app.post("/api/group/manage", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const g=(db.groups||[]).find(x=>x.id===req.body.id); if(!g)return res.json({ok:false,error:"群不存在"});
  const act=req.body.act;
  if(act==="invite"){const name=String(req.body.name||"").trim();if(!findUserByName(name))return res.json({ok:false,error:"用户不存在"});if(g.members.length>=g.cap)return res.json({ok:false,error:"群已满"});if(!g.members.includes(name))g.members.push(name);}
  else if(act==="rename"){if(g.owner!==me.username)return res.json({ok:false,error:"只有群主能改名"});g.name=String(req.body.name||"").trim().slice(0,30)||g.name;}
  else if(act==="transfer"){if(g.owner!==me.username)return res.json({ok:false,error:"只有群主能转让"});const name=String(req.body.name||"").trim();if(!g.members.includes(name))return res.json({ok:false,error:"对方不在群里"});g.owner=name;}
  else if(act==="leave"){g.members=g.members.filter(function(n){return n!==me.username});}
  else if(act==="delete"){if(g.owner!==me.username)return res.json({ok:false,error:"只有群主能删除群"});db.groups=db.groups.filter(x=>x.id!==g.id);saveDb();return res.json({ok:true,deleted:true});}
  else if(act==="announce"){if(g.owner!==me.username)return res.json({ok:false,error:"只有群主能发公告"});g.announce=String(req.body.text||"").slice(0,200);}
  saveDb(); res.json({ok:true,group:{id:g.id,name:g.name,owner:g.owner,members:g.members,count:g.members.length,cap:g.cap,announce:g.announce||""}});
});
app.post("/api/transfer", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username); settle(u); const to=String(req.body.to||""), cur=req.body.currency==="PKU"?"PKU":"PKC", amount=Math.round((Number(req.body.amount)||0)*100)/100;
  if(!(amount>0)) return res.json({ok:false,error:"金额不正确"});
  const target=Object.values(db.users).find(x=>x.username===to); if(!target) return res.json({ok:false,error:"对方不存在"});
  const bal=cur==="PKU"?(u.pku||0):u.pkc; if(bal<amount) return res.json({ok:false,error:cur+" 可用余额不足"});
  if(cur==="PKU"){u.pku-=amount;target.pku=(target.pku||0)+amount}else{u.pkc-=amount;target.pkc+=amount}
  u.records.unshift(stamp(["转账给 "+to,"-"+amount+" "+cur])); target.records.unshift(stamp(["收到转账 "+me.username,"+"+amount+" "+cur]));
  if(!db.dms)db.dms=[]; db.dms.push({id:"dm"+Date.now(),from:me.username,to,type:"transfer",amount,currency:cur,text:"💸 转账 "+amount+" "+cur,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})});
  saveDb(); res.json({ok:true,...walletView(u)});
});
app.post("/api/transfer/refund", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const m=(db.dms||[]).find(x=>x.id===req.body.id&&x.from===me.username&&x.type==="transfer"); if(!m) return res.json({ok:false,error:"找不到转账"});
  if(m.refunded) return res.json({ok:false,error:"已退款"});
  const u=getUser(me.uid,me.username); const target=Object.values(db.users).find(x=>x.username===m.to); if(!target) return res.json({ok:false,error:"对方不存在"});
  const bal=m.currency==="PKU"?(target.pku||0):target.pkc; if(bal<m.amount) return res.json({ok:false,error:"对方余额不足，退不了"});
  if(m.currency==="PKU"){target.pku-=m.amount;u.pku=(u.pku||0)+m.amount}else{target.pkc-=m.amount;u.pkc+=m.amount}
  m.refunded=true; m.text="💸 转账 "+m.amount+" "+m.currency+"（已退款）";
  u.records.unshift(stamp(["转账退款 "+m.to,"+"+m.amount+" "+m.currency])); target.records.unshift(stamp(["转账被退回 "+me.username,"-"+m.amount+" "+m.currency]));
  saveDb(); res.json({ok:true,...walletView(u)});
});
app.post("/api/suggest", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const text=String(req.body.text||"").trim().slice(0,500); if(!text) return res.json({ok:false,error:"内容为空"});
  if(!db.suggestions) db.suggestions=[];
  db.suggestions.push({name:me.username,text,time:new Date().toLocaleString("zh-CN",{hour12:false,timeZone:"Asia/Shanghai"})});
  saveDb(); res.json({ok:true});
});

/* ===== 派酷世界（NFT式资产游戏，PKC结算） ===== */
function getWorld(u){if(!u.world)u.world={heroes:[],eggs:0,scrolls:0,shards:0,starter:false};return u.world}
function heroRate(t){return 0.05*Math.pow(2,t-1)}
function worldPending(u){var now=Date.now();return getWorld(u).heroes.reduce(function(s,h){return s+heroRate(h.tier)*Math.min(24,(now-h.since)/3600000)},0)}
function worldView(u){var mined=settle(u);return {pkc:u.pkc+mined,pending:worldPending(u),world:getWorld(u),market:(db.market||[]).map(function(x){return {id:x.id,type:x.type,tier:x.tier,price:x.price,seller:x.sellerName}})}}
app.post("/api/world",async(req,res)=>{var me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});res.json({ok:true,...worldView(getUser(me.uid,me.username))})});
app.post("/api/world/act",async(req,res)=>{
 var me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
 var u=getUser(me.uid,me.username);settle(u);var w=getWorld(u);var kind=req.body.kind;var msg="";
 function spend(n){if(u.pkc+settle(u)<n)return false;u.pkc-=n;u.totalSpent=(u.totalSpent||0)+n;return true}
 if(kind==="starter"){if(w.starter)return res.json({ok:false,error:"新手礼包已领过"});w.starter=true;w.eggs++;msg="🎁 已领 1 颗金蛋，去孵化吧"}
 else if(kind==="buyHero"){if(!spend(10))return res.json({ok:false,error:"PKC 不足，先去挖矿"});w.heroes.push({tier:1,since:Date.now()});msg="☕ 咖啡师已上岗，开始产 PKC"}
 else if(kind==="claim"){var amt=worldPending(u);if(amt<0.001)return res.json({ok:false,error:"暂无可领取产出"});u.pkc+=amt;u.totalEarned=(u.totalEarned||0)+amt;w.heroes.forEach(function(h){h.since=Date.now()});u.records.unshift(stamp(["派酷世界产出领取","+"+amt.toFixed(4)+" PKC"]));msg="🎉 已领取 "+amt.toFixed(3)+" PKC"}
 else if(kind==="summon"||kind==="summon10"){var n=kind==="summon10"?10:1;if(!spend(2*n))return res.json({ok:false,error:"PKC 不足"});var got={egg:0,scroll:0,shard:0};for(var i=0;i<n;i++){var r=Math.random();if(r<0.05){w.eggs++;got.egg++}else if(r<0.20){w.scrolls++;got.scroll++}else{w.shards++;got.shard++}}msg="🐉 召唤结果：金蛋×"+got.egg+" 卷轴×"+got.scroll+" 碎片×"+got.shard}
 else if(kind==="hatch"){if(w.eggs<1)return res.json({ok:false,error:"没有金蛋，先召唤或领新手礼包"});w.eggs--;var r=Math.random();var tier=r<0.02?5:r<0.08?4:r<0.25?3:r<0.55?2:1;w.heroes.push({tier:tier,since:Date.now()});msg="🥚 孵化出 "+tier+" 阶咖啡师！"}
 else if(kind==="compose"){if(w.scrolls<3)return res.json({ok:false,error:"卷轴不足（需3张）"});var idx=w.heroes.findIndex(function(h){return h.tier<5});if(idx<0)return res.json({ok:false,error:"没有可升级的咖啡师"});if(!spend(5))return res.json({ok:false,error:"PKC 不足（需5）"});w.scrolls-=3;w.heroes[idx].tier++;msg="🔥 合成成功，升到 "+w.heroes[idx].tier+" 阶"}
 else if(kind==="treasure"){if(w.shards<10)return res.json({ok:false,error:"碎片不足（需10块）"});w.shards-=10;var reward=5+Math.floor(Math.random()*16);u.pkc+=reward;u.records.unshift(stamp(["藏宝图寻宝","+"+reward+" PKC"]));msg="🗺️ 寻宝成功，获得 "+reward+" PKC"}
 else if(kind==="sell"){var type=req.body.type,price=Number(req.body.price);if(!["hero","egg","scroll"].includes(type)||!(price>0)||price>10000)return res.json({ok:false,error:"类型填 hero/egg/scroll，价格填正数"});
   var tier=null;
   if(type==="hero"){if(!w.heroes.length)return res.json({ok:false,error:"没有咖啡师可卖"});tier=w.heroes.pop().tier}
   if(type==="egg"){if(w.eggs<1)return res.json({ok:false,error:"没有金蛋"});w.eggs--}
   if(type==="scroll"){if(w.scrolls<1)return res.json({ok:false,error:"没有卷轴"});w.scrolls--}
   if(!db.market)db.market=[];db.market.push({id:Date.now()+"-"+Math.random().toString(36).slice(2,7),type:type,tier:tier,price:price,seller:me.uid,sellerName:me.username});msg="📤 已上架 "+price+" PKC"}
 else if(kind==="buyListing"){var list=db.market||[];var li=list.findIndex(function(x){return x.id===req.body.id});if(li<0)return res.json({ok:false,error:"挂单不存在"});var item=list[li];if(item.seller===me.uid)return res.json({ok:false,error:"不能买自己的挂单"});if(!spend(item.price))return res.json({ok:false,error:"PKC 不足"});
   list.splice(li,1);var seller=getUser(item.seller);seller.pkc+=item.price*0.95;seller.records.unshift(stamp(["市场售出资产","+"+(item.price*0.95).toFixed(2)+" PKC"]));
   if(item.type==="hero")w.heroes.push({tier:item.tier||1,since:Date.now()});if(item.type==="egg")w.eggs++;if(item.type==="scroll")w.scrolls++;
   msg="🎉 购买成功"}
 else return res.json({ok:false,error:"未知操作"});
 saveDb();res.json({ok:true,msg:msg,...worldView(u)});
});

var NFTS=[
{id:"genesis-cup",name:"派酷创世咖啡杯",rare:"传世",supply:10,price:5,bonus:2.0,use:"游戏奖励 +200%，每日上限30 PKC",emoji:"🏆"},
{id:"portal",name:"派酷世界传送门",rare:"传世",supply:20,price:3,bonus:1.5,use:"全游戏奖励 +150%，每日上限25 PKC",emoji:"🌀"},
{id:"mothership",name:"星际母舰核心",rare:"传说",supply:50,price:2,bonus:1.0,use:"游戏奖励 +100%，每日上限20 PKC",emoji:"🛸"},
{id:"land",name:"咖啡星球地契",rare:"传说",supply:100,price:1.5,bonus:0.8,use:"游戏奖励 +80%，每日上限18 PKC",emoji:"🌍"},
{id:"goldbean",name:"黄金咖啡豆",rare:"史诗",supply:200,price:0.8,bonus:0.5,use:"游戏奖励 +50%，每日上限15 PKC",emoji:"🫘"},
{id:"engine",name:"极速赛车引擎",rare:"史诗",supply:200,price:0.8,bonus:0.5,use:"游戏奖励 +50%，每日上限15 PKC",emoji:"🏎️"},
{id:"skin",name:"企鹅咖啡师皮肤",rare:"稀有",supply:500,price:0.3,bonus:0.3,use:"游戏奖励 +30%，每日上限13 PKC",emoji:"🐧"},
{id:"badge",name:"PKC金币徽章",rare:"稀有",supply:500,price:0.3,bonus:0.3,use:"游戏奖励 +30%，每日上限13 PKC",emoji:"🪙"}];
function nftReconcile(u){u.nfts=Array.isArray(u.nfts)?u.nfts:[];(u.records||[]).forEach(function(r){var t=Array.isArray(r)?String(r[0]||""):(r&&r.text?String(r.text):"");NFTS.forEach(function(n){if(t.indexOf("抢购NFT "+n.name)>=0&&u.nfts.indexOf(n.id)<0)u.nfts.push(n.id)})});return u.nfts}
app.get("/api/nft/list",(req,res)=>{db.nftSold=db.nftSold||{};res.json({ok:true,items:NFTS.map(function(n){return{id:n.id,name:n.name,rare:n.rare,supply:n.supply,price:n.price,use:n.use,emoji:n.emoji,left:Math.max(0,n.supply-(db.nftSold[n.id]||0))}})})});
app.post("/api/nft/mine",async(req,res)=>{var me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false});var u=getUser(me.uid,me.username);nftReconcile(u);var _b=0;(u.nfts||[]).forEach(function(id){var f=NFTS.find(function(x){return x.id===id});if(f&&f.bonus>_b)_b=f.bonus});res.json({ok:true,mine:u.nfts||[],pkc:u.pkc,bonus:_b})});
app.post("/api/nft/buy",async(req,res)=>{var me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,msg:"请先登录"});var u=getUser(me.uid,me.username);var n=NFTS.find(function(x){return x.id===req.body.id});if(!n)return res.json({ok:false,msg:"NFT不存在"});db.nftSold=db.nftSold||{};if((db.nftSold[n.id]||0)>=n.supply)return res.json({ok:false,msg:"已抢完"});nftReconcile(u);if(u.nfts.indexOf(n.id)>=0)return res.json({ok:false,msg:"你已拥有"});db.nftPayments=db.nftPayments||{};var pid=req.body.paymentId;if(!pid||db.nftPayments[pid])return res.json({ok:false,msg:"付款无效"});try{var pr=await fetch("https://api.minepi.com/v2/payments/"+pid,{headers:{Authorization:"Key "+KEY()}});var pay=await pr.json();if(!pay||Number(pay.amount)<n.price||!(pay.status&&pay.status.transaction_verified)&&!pay.transaction||pay.metadata&&pay.metadata.nftId&&pay.metadata.nftId!==n.id)return res.json({ok:false,msg:"付款未核实"})}catch(e){return res.json({ok:false,msg:"付款核实失败"})}db.nftPayments[pid]=true;db.nftSold[n.id]=(db.nftSold[n.id]||0)+1;u.nfts.push(n.id);u.records=u.records||[];u.records.unshift(["抢购NFT "+n.name,"-"+n.price+" Pi",new Date().toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})]);saveDb();res.json({ok:true,pkc:u.pkc,left:n.supply-db.nftSold[n.id]})});


/* ===== 派酷集市（原创二手集市）：发布/购买/订单/发货/确认收货 ===== */
const JISHI_ADMINS=["zhaohy2020","Atik120888"];
function jishiDb(){if(!Array.isArray(db.jishi))db.jishi=[];if(!Array.isArray(db.orders))db.orders=[];return db}
const JISHI_CATS=["数码","服饰","食品","虚拟","其他"],JISHI_CONDS=["全新","九成新","八成新","其他"];
function jishiPub(x){const imgs=Array.isArray(x.imgs)&&x.imgs.length?x.imgs:(x.img?[x.img]:[]);return{id:x.id,title:x.title,price:x.price,desc:x.desc,img:imgs[0]||"",imgs,emoji:x.emoji||"🛍️",cat:x.cat||"其他",cond:x.cond||"其他",sellerName:x.sellerName,status:x.status,createdAt:x.createdAt,commentCount:(x.comments||[]).length,reportCount:(x.reports||[]).length}}
function jishiOrder(o){return{id:o.id,itemId:o.itemId,title:o.title,price:o.price,sellerName:o.sellerName,buyerName:o.buyerName,ship:o.ship,status:o.status,createdAt:o.createdAt,shippedAt:o.shippedAt||0,doneAt:o.doneAt||0}}
app.get("/api/jishi/list",(req,res)=>{jishiDb();const q=String(req.query.q||"").trim().toLowerCase();const cat=String(req.query.cat||"");let items=db.jishi.filter(x=>x.status==="on");if(JISHI_CATS.includes(cat))items=items.filter(x=>(x.cat||"其他")===cat);if(q)items=items.filter(x=>(x.title+" "+x.desc+" "+x.sellerName+" "+(x.cat||"")).toLowerCase().includes(q));res.json({ok:true,items:items.slice().reverse().map(jishiPub)})});
app.get("/api/jishi/comments",(req,res)=>{jishiDb();const x=db.jishi.find(v=>v.id===String(req.query.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});res.json({ok:true,comments:(x.comments||[]).slice(-100)})});
app.get("/api/jishi/detail",(req,res)=>{jishiDb();const x=db.jishi.find(v=>v.id===String(req.query.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});res.json({ok:true,item:jishiPub(x)})});
app.post("/api/jishi/publish",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();getUser(me.uid,me.username);
 const title=String(req.body.title||"").trim().slice(0,60);const desc=String(req.body.desc||"").trim().slice(0,500);
 const price=Math.round(Number(req.body.price)*100)/100;
 let img=String(req.body.img||"").trim().slice(0,500);const emoji=String(req.body.emoji||"🛍️").trim().slice(0,8)||"🛍️";
 const cat=JISHI_CATS.includes(req.body.cat)?req.body.cat:"其他";const cond=JISHI_CONDS.includes(req.body.cond)?req.body.cond:"其他";
 let imgs=Array.isArray(req.body.imgs)?req.body.imgs.slice(0,6):[];
 if(imgs.length>6)return res.json({ok:false,error:"最多上传 6 张图"});
 let total=0;for(const im of imgs){if(typeof im!=="string"||im.length>380000||!(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(im)||/^https?:\/\//i.test(im)))return res.json({ok:false,error:"图片太大或格式不对，请换小一点的图"});total+=im.length}
 if(total>2000000)return res.json({ok:false,error:"图片总大小超限，最多约 1.5MB"});
 if(!imgs.length&&img)imgs=[img];
 if(!title)return res.json({ok:false,error:"请填商品标题"});
 if(!(price>0)||price>100000)return res.json({ok:false,error:"价格填 0.01~100000 PKU"});
 if(img&&!/^https?:\/\//i.test(img))return res.json({ok:false,error:"图片链接要以 http 开头，或留空用 emoji 封面"});
 const item={id:"js"+Date.now().toString(36)+Math.random().toString(36).slice(2,8),title,desc,price,img:imgs[0]&&/^https?:/.test(imgs[0])?imgs[0]:"",imgs,emoji,cat,cond,comments:[],reports:[],sellerUid:me.uid,sellerName:me.username,status:"on",createdAt:Date.now()};
 db.jishi.push(item);saveDb();res.json({ok:true,item:jishiPub(item)})});
app.post("/api/jishi/delist",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();const x=db.jishi.find(v=>v.id===String(req.body.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});if(x.sellerUid!==me.uid)return res.json({ok:false,error:"只能下架自己发布的"});if(x.status!=="on")return res.json({ok:false,error:"已售出，不能下架"});x.status="off";saveDb();res.json({ok:true})});
app.post("/api/jishi/buy",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();
 const shipIn=req.body.ship||{};const ship={name:String(shipIn.name||"").trim().slice(0,30),phone:String(shipIn.phone||"").trim().slice(0,30),addr:String(shipIn.addr||"").trim().slice(0,200)};
 if(!ship.name||!ship.phone||!ship.addr)return res.json({ok:false,error:"请填收货姓名、电话、地址"});
 const x=db.jishi.find(v=>v.id===String(req.body.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});
 if(x.sellerUid===me.uid)return res.json({ok:false,error:"不能买自己发布的商品"});
 const buyer=getUser(me.uid,me.username);settle(buyer);
 /* 状态锁：校验后同步占用，防重复购买（库存1） */
 if(x.status!=="on")return res.json({ok:false,error:"来晚了，商品已售出"});
 if((buyer.pku||0)<x.price)return res.json({ok:false,error:"PKU 余额不足，请先充值"});
 x.status="sold";
 const seller=getUser(x.sellerUid,x.sellerName);
 const fee=Math.round(x.price*0.05*100)/100;const gain=Math.round((x.price-fee)*100)/100;
 buyer.pku=Math.round(((buyer.pku||0)-x.price)*100)/100;
 seller.pku=Math.round(((seller.pku||0)+gain)*100)/100;
 db.poolPku=Math.round(((db.poolPku||0)+fee)*100)/100;
 const order={id:"od"+Date.now().toString(36)+Math.random().toString(36).slice(2,8),itemId:x.id,title:x.title,price:x.price,sellerUid:x.sellerUid,sellerName:x.sellerName,buyerUid:me.uid,buyerName:me.username,ship,status:"paid",createdAt:Date.now(),shippedAt:0,doneAt:0};
 db.orders.push(order);
 buyer.records=buyer.records||[];buyer.records.unshift(stamp(["集市买入 "+x.title,"-"+x.price+" PKU"]));
 seller.records=seller.records||[];seller.records.unshift(stamp(["集市卖出 "+x.title,"+"+gain+" PKU"]));
 saveDb();res.json({ok:true,order:jishiOrder(order),pku:buyer.pku})});
app.post("/api/jishi/mine",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();const u=getUser(me.uid,me.username);
 const isAdmin=JISHI_ADMINS.includes(me.username);
 res.json({ok:true,username:me.username,pku:u.pku||0,isAdmin,
  myListings:db.jishi.filter(x=>x.sellerUid===me.uid).slice().reverse().map(jishiPub),
  bought:db.orders.filter(o=>o.buyerUid===me.uid).slice().reverse().map(jishiOrder),
  sold:db.orders.filter(o=>o.sellerUid===me.uid).slice().reverse().map(jishiOrder),
  favorites:db.jishi.filter(x=>(u.jishiFavs||[]).includes(x.id)).slice().reverse().map(jishiPub),favIds:u.jishiFavs||[],
  adminOrders:isAdmin?db.orders.slice().reverse().map(jishiOrder):[],
  adminReports:isAdmin?db.jishi.flatMap(x=>(x.reports||[]).map(r=>({itemId:x.id,title:x.title,sellerName:x.sellerName,by:r.by,reason:r.reason,at:r.at}))).sort((a,b)=>b.at-a.at):[]})});
app.post("/api/jishi/ship",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();const o=db.orders.find(v=>v.id===String(req.body.orderId||""));if(!o)return res.json({ok:false,error:"订单不存在"});if(o.sellerUid!==me.uid)return res.json({ok:false,error:"只有卖家能发货"});if(o.status!=="paid")return res.json({ok:false,error:"订单状态不对，不能发货"});o.status="shipped";o.shippedAt=Date.now();saveDb();res.json({ok:true,order:jishiOrder(o)})});
app.post("/api/jishi/confirm",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();const o=db.orders.find(v=>v.id===String(req.body.orderId||""));if(!o)return res.json({ok:false,error:"订单不存在"});if(o.buyerUid!==me.uid)return res.json({ok:false,error:"只有买家能确认收货"});if(o.status!=="shipped")return res.json({ok:false,error:"卖家还没发货"});o.status="done";o.doneAt=Date.now();saveDb();res.json({ok:true,order:jishiOrder(o)})});

app.post("/api/jishi/fav",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();const u=getUser(me.uid,me.username);const x=db.jishi.find(v=>v.id===String(req.body.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});u.jishiFavs=Array.isArray(u.jishiFavs)?u.jishiFavs:[];const i=u.jishiFavs.indexOf(x.id);if(i>=0)u.jishiFavs.splice(i,1);else u.jishiFavs.push(x.id);saveDb();res.json({ok:true,faved:i<0,favIds:u.jishiFavs})});
app.post("/api/jishi/comment",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();getUser(me.uid,me.username);const x=db.jishi.find(v=>v.id===String(req.body.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});const text=String(req.body.text||"").trim().slice(0,300);if(!text)return res.json({ok:false,error:"留言不能为空"});x.comments=Array.isArray(x.comments)?x.comments:[];x.comments.push({id:"cm"+Date.now().toString(36),from:me.username,isSeller:x.sellerUid===me.uid,text,at:Date.now()});if(x.comments.length>200)x.comments=x.comments.slice(-200);saveDb();res.json({ok:true,comments:x.comments.slice(-100)})});
app.post("/api/jishi/report",async(req,res)=>{const me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});jishiDb();getUser(me.uid,me.username);const x=db.jishi.find(v=>v.id===String(req.body.id||""));if(!x)return res.json({ok:false,error:"商品不存在"});if(x.sellerUid===me.uid)return res.json({ok:false,error:"不能举报自己的商品"});const reason=String(req.body.reason||"其他").trim().slice(0,200)||"其他";x.reports=Array.isArray(x.reports)?x.reports:[];if(x.reports.some(r=>r.by===me.username))return res.json({ok:false,error:"你已举报过，管理员会处理"});x.reports.push({by:me.username,reason,at:Date.now()});saveDb();res.json({ok:true})});

app.listen(process.env.PORT || 3000);
app.post("/api/game/reward",async(req,res)=>{var me=await verifyUser(req.body.accessToken);if(!me)return res.status(401).json({ok:false});var u=getUser(me.uid,me.username);var day=new Date().toLocaleDateString("zh-CN",{timeZone:"Asia/Shanghai"});if(u.gameDay!==day){u.gameDay=day;u.gameToday=0}var _b=0;(u.nfts||[]).forEach(function(id){var f=NFTS.find(function(x){return x.id===id});if(f&&f.bonus>_b)_b=f.bonus});var n=Math.min(10*(1+_b)-(u.gameToday||0),Math.max(0,(Number(req.body.pkc)||0)*(1+_b)));n=Math.round(n*100)/100;u.gameToday=(u.gameToday||0)+n;u.pkc+=n;u.records=u.records||[];if(n>0)u.records.unshift(["游戏厅奖励","+"+n+" PKC",new Date().toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})]);saveDb();res.json({ok:true,pkc:u.pkc,earned:u.gameToday,cap:10*(1+_b),bonus:_b})});