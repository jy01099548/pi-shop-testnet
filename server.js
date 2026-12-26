import express from "express";
import fs from "fs";
import PiNetworkPkg from "pi-backend";
const PiNetwork = PiNetworkPkg.default || PiNetworkPkg;
const app = express();
app.use(express.json());
app.use(express.static("."));

const KEY = () => (process.env.PI_API_KEY || "").trim();
const SEED = () => (process.env.PI_WALLET_SEED || "").trim();

/* ===== 钱包/挖矿数据（服务端保存） ===== */
const DB_FILE = process.env.WALLET_DB || (fs.existsSync("/data") ? "/data/wallet-db.json" : "./wallet-db.json");
let db = { users: {}, processed: {}, messages: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); if(!db.messages)db.messages=[]; } catch (e) {}
function saveDb() { try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) {} }
function getUser(uid, username) {
  if (!db.users[uid]) db.users[uid] = { username, pkc: 0, pku: 0, mineStart: 0, records: [], friends: [], friendReqs: [], profile: { nickname: "", bio: "", avatar: "" } };
  if (!db.users[uid].profile) db.users[uid].profile = { nickname: "", bio: "", avatar: "" };
  if (!db.users[uid].friends) db.users[uid].friends = [];
  if (!db.users[uid].friendReqs) db.users[uid].friendReqs = [];
  if (username) db.users[uid].username = username;
  return db.users[uid];
}
function settle(u) {
  if (!u.mineStart) return 0;
  const elapsed = (Date.now() - u.mineStart) / 1000;
  const mined = Math.min(12, elapsed * 0.5 / 3600);
  if (elapsed >= 86400) {
    u.pkc += 12; u.mineStart = 0;
    u.records.unshift(["挖矿一轮完成", "+12.0000 PKC"]);
    saveDb(); return 0;
  }
  return mined;
}
function walletView(u) {
  const mined = settle(u);
  const totalMined = Object.values(db.users).reduce((s, x) => s + x.pkc + (x.mineStart ? Math.min(12, (Date.now() - x.mineStart) / 1000 * 0.5 / 3600) : 0), 0);
  return {
    pkc: u.pkc + mined, pku: u.pku, mined,
    mineStart: u.mineStart, mining: !!u.mineStart,
    totalMined, records: u.records.slice(0, 30), profile: u.profile || { nickname: "", bio: "", avatar: "" }
  };
}
async function verifyUser(accessToken) {
  if (!accessToken) return null;
  const r = await fetch("https://api.minepi.com/v2/me", { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!r.ok) return null;
  const me = await r.json();
  return me && me.uid ? me : null;
}

app.post("/api/wallet", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  res.json({ ok: true, username: me.username, ...walletView(getUser(me.uid, me.username)) });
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
  if (pkc > u.pkc && pkc < 100000) u.pkc = pkc;
  if (pku > u.pku && pku < 100000) u.pku = pku;
  if (!u.mineStart && mineStart > 0 && Date.now() - mineStart < 86400000 && mineStart <= Date.now()) u.mineStart = mineStart;
  if (Array.isArray(req.body.records)) {
    const seen = new Set(u.records.map(r => r.join("|")));
    req.body.records.slice(0, 30).forEach(r => { if (Array.isArray(r) && !seen.has(r.join("|"))) u.records.push([String(r[0]).slice(0,60), String(r[1]).slice(0,40)]); });
  }
  saveDb();
  res.json({ ok: true, ...walletView(u) });
});


function pubUser(uid){const u=db.users[uid];return{uid,username:u.username,nickname:(u.profile&&u.profile.nickname)||"",avatar:(u.profile&&u.profile.avatar)||""};}
app.post("/api/social", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken);
  if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const u=getUser(me.uid,me.username);
  const users=Object.keys(db.users).filter(id=>id!==me.uid).map(pubUser);
  res.json({ok:true,users,friends:u.friends.map(pubUser),requests:u.friendReqs.map(pubUser)});
});
app.post("/api/friend/request", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken);
  if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const peer=String(req.body.peer||"");const u=getUser(me.uid,me.username);
  if(!db.users[peer]||peer===me.uid)return res.status(400).json({ok:false,error:"用户不存在"});
  if(u.friends.includes(peer))return res.json({ok:true,msg:"已经是好友"});
  const t=db.users[peer];if(!t.friendReqs)t.friendReqs=[];
  if(!t.friendReqs.includes(me.uid))t.friendReqs.push(me.uid);
  saveDb();res.json({ok:true,msg:"好友申请已发送"});
});
app.post("/api/friend/accept", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken);
  if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const peer=String(req.body.peer||"");const u=getUser(me.uid,me.username);
  if(!db.users[peer])return res.status(400).json({ok:false,error:"用户不存在"});
  u.friendReqs=u.friendReqs.filter(id=>id!==peer);
  if(!u.friends.includes(peer))u.friends.push(peer);
  const t=db.users[peer];if(!t.friends)t.friends=[];
  if(!t.friends.includes(me.uid))t.friends.push(me.uid);
  saveDb();res.json({ok:true,msg:"已成为好友"});
});
app.post("/api/chat/list", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken);
  if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const peer=String(req.body.peer||"");
  const msgs=db.messages.filter(m=>(m.from===me.uid&&m.to===peer)||(m.from===peer&&m.to===me.uid)).slice(-100);
  res.json({ok:true,messages:msgs});
});
app.post("/api/chat/send", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken);
  if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const peer=String(req.body.peer||""),text=String(req.body.text||"").trim().slice(0,500);
  const u=getUser(me.uid,me.username);
  if(!u.friends.includes(peer))return res.status(400).json({ok:false,error:"先加好友才能聊天"});
  if(!text)return res.status(400).json({ok:false,error:"消息不能为空"});
  db.messages.push({from:me.uid,to:peer,text,time:Date.now()});
  if(db.messages.length>5000)db.messages=db.messages.slice(-5000);
  saveDb();res.json({ok:true});
});
app.post("/api/transfer", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken);
  if(!me)return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const peer=String(req.body.peer||""),amount=Number(req.body.amount);
  const u=getUser(me.uid,me.username);settle(u);
  if(!u.friends.includes(peer))return res.status(400).json({ok:false,error:"先加好友才能发送积分"});
  if(!(amount>0)||amount>u.pkc)return res.status(400).json({ok:false,error:"PKC余额不足"});
  const t=db.users[peer];settle(t);
  u.pkc-=amount;t.pkc+=amount;
  u.records.unshift(["发送 PKC 给 "+t.username,"-"+amount.toFixed(4)+" PKC"]);
  t.records.unshift(["收到 "+u.username+" 的 PKC","+"+amount.toFixed(4)+" PKC"]);
  saveDb();res.json({ok:true,...walletView(u)});
});

app.post("/api/mine/start", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  settle(u);
  if (!u.mineStart) {
    u.mineStart = Date.now();
    u.records.unshift(["开始挖矿（24小时一轮）", "+12 PKC/轮"]);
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
  u.pku += amount * 10;
  db.processed[paymentId] = true;
  u.records.unshift([`充值 ${amount} Pi 自动兑换`, `+${(amount * 10).toFixed(2)} PKU`]);
  saveDb();
  res.json({ ok: true, ...walletView(u) });
});

app.post("/api/withdraw", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const amount = Number(req.body.amount);
  const u = getUser(me.uid, me.username);
  settle(u);
  if (!(amount > 0)) return res.status(400).json({ ok: false, error: "请输入提币数量" });
  if (amount > u.pku) return res.status(400).json({ ok: false, error: "PKU 余额不足" });
  const piAmount = amount / 10 * 0.95;
  u.pku -= amount; saveDb();
  try {
    const pi = new PiNetwork(KEY(), SEED());
    const id = await pi.createPayment({ amount: piAmount, memo: "PKU提币（扣5%手续费）", metadata: { type: "pku-withdraw" }, uid: me.uid });
    const txid = await pi.submitPayment(id);
    await pi.completePayment(id, txid);
    u.records.unshift([`提币 ${amount.toFixed(2)} PKU（手续费5%）`, `到账 ${piAmount.toFixed(4)} Pi`]);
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
app.listen(process.env.PORT || 3000);
