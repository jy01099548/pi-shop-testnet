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
    u.pkc += rate*24; u.mineStart = 0;
    u.records.unshift(["挖矿一轮完成", "+"+(rate*24).toFixed(4)+" PKC"]);
    if (u.invitedBy && !u.inviteRoundRewarded) {
      const inv = db.users[u.invitedBy];
      if (inv) { inv.pkc += 7; inv.inviteReward = (inv.inviteReward||0) + 7; inv.records.unshift(["邀请好友挖满一轮奖励", "+7.0000 PKC"]); }
      u.inviteRoundRewarded = true;
    }
    saveDb(); return 0;
  }
  return mined;
}
function walletView(u) {
  const mined = settle(u);
  const totalMined = totalMinedAll();
  return {
    pkc: u.pkc + mined, pku: u.pku, mined,
    mineStart: u.mineStart, mining: !!u.mineStart,
    totalMined, rate:u.mineStart?(u.mineRate||0.5):currentRate(), totalSupply:TOTAL_SUPPLY, userCount:Object.keys(db.users).length, records: u.records.slice(0, 30), inviteCode: u.inviteCode, invitedBy: !!u.invitedBy, inviteCount: u.inviteCount||0, inviteReward: u.inviteReward||0, profile: u.profile || { nickname: "", bio: "", avatar: "" }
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


app.post("/api/mine/start", async (req, res) => {
  const me = await verifyUser(req.body.accessToken);
  if (!me) return res.status(401).json({ ok: false, error: "请先 Pi 登录" });
  const u = getUser(me.uid, me.username);
  settle(u);
  if (!u.mineStart) {
    if(totalMinedAll()>=TOTAL_SUPPLY)return res.json({ok:false,error:"PKC 已挖完"});
    u.mineRate=currentRate();
    u.mineStart = Date.now();
    u.records.unshift(["开始挖矿（24小时一轮）", "+"+(u.mineRate*24)+" PKC/轮"]);
    if (u.invitedBy && !u.inviteFirstMineRewarded) { u.pkc += 5; u.inviteReward = (u.inviteReward||0) + 5; u.inviteFirstMineRewarded = true; u.records.unshift(["受邀首次挖矿奖励", "+5.0000 PKC"]); }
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
  u.records.unshift(["填写邀请码奖励","+5.0000 PKC"]);
  inv.pkc+=3; inv.inviteCount=(inv.inviteCount||0)+1; inv.inviteReward=(inv.inviteReward||0)+3;
  inv.records.unshift(["邀请好友绑定奖励","+3.0000 PKC"]);
  saveDb(); res.json({ok:true,...walletView(u)});
});
app.get("/api/stats",(req,res)=>{res.json({ok:true,totalMined:totalMinedAll(),userCount:Object.keys(db.users).length,rate:currentRate()})});
app.get("/api/plaza", (req,res)=>{ res.json({ok:true,messages:(db.plaza||[]).slice(-50)}); });
app.post("/api/plaza/send", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const text=String(req.body.text||"").trim().slice(0,300); if(!text) return res.json({ok:false,error:"内容为空"});
  if(!db.plaza) db.plaza=[];
  db.plaza.push({name:me.username,text,time:new Date().toLocaleString("zh-CN",{hour12:false})});
  if(db.plaza.length>200) db.plaza=db.plaza.slice(-200);
  saveDb(); res.json({ok:true});
});
app.post("/api/suggest", async (req,res)=>{
  const me=await verifyUser(req.body.accessToken); if(!me) return res.status(401).json({ok:false,error:"请先 Pi 登录"});
  const text=String(req.body.text||"").trim().slice(0,500); if(!text) return res.json({ok:false,error:"内容为空"});
  if(!db.suggestions) db.suggestions=[];
  db.suggestions.push({name:me.username,text,time:new Date().toLocaleString("zh-CN",{hour12:false})});
  saveDb(); res.json({ok:true});
});
app.listen(process.env.PORT || 3000);
