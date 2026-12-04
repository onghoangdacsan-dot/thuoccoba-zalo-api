const express = require("express");
const CryptoJS = require("crypto-js");
const cors = require("cors");
const { Pool } = require("pg");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());
const ADMIN_ASSETS_DIR = path.join(__dirname, "admin-assets");
app.use("/admin-assets", express.static(ADMIN_ASSETS_DIR, {
  maxAge: "7d",
  fallthrough: true,
  index: false,
  setHeaders(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
  },
}));
// Fallback: serve known assets even if path case differs
app.get("/admin-assets/:file", (req, res, next) => {
  const file = String(req.params.file || "").replace(/[^a-zA-Z0-9._-]/g, "");
  const full = path.join(ADMIN_ASSETS_DIR, file);
  if (!full.startsWith(ADMIN_ASSETS_DIR)) return res.status(400).end();
  res.sendFile(full, (err) => {
    if (err) {
      console.error("admin-asset missing:", file, err.message);
      res.status(404).type("text/plain").send("Missing asset: " + file);
    }
  });
});

const { createOrder: createJnTOrder } = require("./src/server/jntService");

app.post("/api/jnt/create-order", async (req, res) => {
  try {
    const result = await createJnTOrder(req.body);
    res.json({ success: true, data: result });
  } catch (error) {
    console.error("JNT create order error:", error.message);
    res.status(500).json({
      success: false,
      message: error.response?.data || error.message,
    });
  }
});

const PRIVATE_KEY = "fe49f1b0e06649e498929a7379cfdfbf";

// ===== Zalo Checkout: cập nhật trạng thái giao dịch (updateOrderStatus) =====
const ZALO_MINI_APP_ID = process.env.ZALO_MINI_APP_ID || "1175503438081610646";
const ZALO_CHECKOUT_APP_ID = process.env.ZALO_CHECKOUT_APP_ID || ""; // appId trong Notify; nếu trống sẽ dùng appId lưu từ Notify

// resultCode: 1 = thành công, 0 = hoàn tiền/hoàn trả, -1 = thất bại/hủy
async function updateZaloOrderStatus(order, resultCode) {
  try {
    const zaloOrderId = order && order.zaloOrderId;
    const appId = (order && order.zaloAppId) || ZALO_CHECKOUT_APP_ID;
    if (!zaloOrderId || !appId) {
      console.warn("updateZaloOrderStatus: thiếu zaloOrderId/appId cho đơn", order && order.id);
      return { skipped: true };
    }
    if (order.zaloStatusSent === resultCode) return { skipped: true };
    const str = "appId=" + appId + "&orderId=" + zaloOrderId + "&resultCode=" + resultCode + "&privateKey=" + PRIVATE_KEY;
    const mac = CryptoJS.HmacSHA256(str, PRIVATE_KEY).toString();
    const r = await fetch(
      "https://payment-mini.zalo.me/api/transaction/" + ZALO_MINI_APP_ID + "/cod-callback-payment",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId, orderId: zaloOrderId, resultCode, mac }),
      }
    );
    const j = await r.json().catch(() => ({}));
    console.log("Zalo updateOrderStatus", order.id, zaloOrderId, resultCode, JSON.stringify(j));
    if (j && j.err === 0) {
      order.zaloStatusSent = resultCode;
      try {
        await pool.query("UPDATE orders SET data = $1 WHERE id = $2", [order, order.id]);
      } catch (e) {}
    }
    return j;
  } catch (e) {
    console.error("updateZaloOrderStatus lỗi:", e);
    return { error: String(e) };
  }
}

const ADMIN_PASSWORD = "thuoccoba2026";
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    })
  : null;

const TIERS = [
  { key: "dong", label: "Đồng", minPoints: 0 },
  { key: "bac", label: "Bạc", minPoints: 200 },
  { key: "vang", label: "Vàng", minPoints: 500 },
  { key: "kimcuong", label: "Kim Cương", minPoints: 1000 },
];

function getTier(points) {
  let cur = TIERS[0];
  for (const t of TIERS) if (points >= t.minPoints) cur = t;
  return cur;
}

function getNextTier(points) {
  return TIERS.find((t) => t.minPoints > points) || null;
}

function pointsForOrder(total) {
  return Number(total || 0) >= 300000 ? 10 : 5;
}

async function initDB() {
  if (!pool) {
    console.error("THIẾU DATABASE_URL — server chạy nhưng không lưu đơn được");
    return;
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id VARCHAR(50) PRIMARY KEY,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        status VARCHAR(50) NOT NULL
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS customers (
        phone VARCHAR(20) PRIMARY KEY,
        full_name VARCHAR(255),
        points INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS points_history (
        id SERIAL PRIMARY KEY,
        phone VARCHAR(20) NOT NULL,
        order_id VARCHAR(50),
        points_change INT NOT NULL,
        reason VARCHAR(255),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS redemptions (
        id SERIAL PRIMARY KEY,
        phone VARCHAR(20) NOT NULL,
        gift_label VARCHAR(255) NOT NULL,
        points_cost INT NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    console.log(
      "Database PostgreSQL sẵn sàng (orders, customers, points_history, redemptions)."
    );
  } catch (err) {
    console.error("Lỗi initDB:", err);
  }
}
initDB();

function normalizePhone(p) {
  let s = String(p || "").replace(/\D/g, "");
  if (s.startsWith("84") && s.length >= 11) s = "0" + s.slice(2);
  if (s.startsWith("840")) s = "0" + s.slice(3);
  return s;
}

async function ensureCustomer(phone, fullName) {
  if (!pool) return null;
  const p = normalizePhone(phone);
  if (!p) return null;
  const existing = await pool.query("SELECT * FROM customers WHERE phone=$1", [p]);
  if (existing.rows.length) {
    if (fullName) {
      await pool.query(
        "UPDATE customers SET full_name=$1, updated_at=now() WHERE phone=$2",
        [fullName, p]
      );
    }
    return existing.rows[0];
  }
  const inserted = await pool.query(
    "INSERT INTO customers (phone, full_name) VALUES ($1,$2) RETURNING *",
    [p, fullName || null]
  );
  return inserted.rows[0];
}

async function awardPointsForOrder(order) {
  if (!pool || !order) return;
  const phone = normalizePhone(order.shippingInfo?.phone);
  if (!phone) return;
  const already = await pool.query(
    "SELECT id FROM points_history WHERE order_id=$1",
    [order.id]
  );
  if (already.rows.length) return;
  await ensureCustomer(phone, order.shippingInfo?.fullName);
  const pts = pointsForOrder(order.total);
  await pool.query(
    "INSERT INTO points_history (phone, order_id, points_change, reason) VALUES ($1,$2,$3,$4)",
    [phone, order.id, pts, "Đơn hàng hoàn tất " + order.id]
  );
  await pool.query(
    "UPDATE customers SET points = points + $1, updated_at = now() WHERE phone=$2",
    [pts, phone]
  );
}

app.post("/api/get-phone-number", async (req, res) => {
  try {
    const { token, accessToken } = req.body;
    const APP_SECRET_KEY =
      process.env.ZALO_APP_SECRET_KEY || process.env.ZALO_SECRET_KEY;
    if (!token || !accessToken) {
      return res.status(400).json({ error: "Thiếu token hoặc accessToken" });
    }
    if (!APP_SECRET_KEY) {
      return res.status(500).json({ error: "Chưa cấu hình ZALO_APP_SECRET_KEY" });
    }
    const zaloRes = await fetch("https://graph.zalo.me/v2.0/me/info", {
      method: "GET",
      headers: {
        access_token: accessToken,
        code: token,
        secret_key: APP_SECRET_KEY,
      },
    });
    const data = await zaloRes.json();
    if (data?.data?.number) {
      return res.json({ phoneNumber: data.data.number, phone: data.data.number });
    }
    return res.status(400).json({ error: data?.message || "Không giải mã được SĐT" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi server khi lấy SĐT" });
  }
});

app.post("/api/orders", async (req, res) => {
  if (!pool) return res.status(500).json({ error: "Chưa cấu hình DATABASE_URL" });
  try {
    const orderId = "ORD_" + Date.now();
    const createdAt = new Date().toISOString();
    const order = {
      id: orderId,
      items: req.body.items || [],
      shippingInfo: req.body.shippingInfo || {},
      subTotal: req.body.subTotal || 0,
      shippingFee: req.body.shippingFee || 0,
      total: req.body.total || req.body.finalTotal || 0,
      paymentMethod: req.body.paymentMethod || "COD",
      note: req.body.note || "",
      status: "pending",
      createdAt,
      updatedAt: createdAt,
    };
    await pool.query(
      "INSERT INTO orders (id, data, created_at, status) VALUES ($1, $2, $3, $4)",
      [orderId, order, createdAt, "pending"]
    );
    if (order.shippingInfo?.phone) {
      ensureCustomer(order.shippingInfo.phone, order.shippingInfo.fullName).catch(
        (e) => console.error("ensureCustomer lỗi:", e)
      );
    }
    console.log("Tạo đơn:", orderId);
    res.json({ orderId, status: "pending" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Cannot create order" });
  }
});

app.get("/api/orders", async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const result = await pool.query(
      "SELECT data FROM orders ORDER BY created_at DESC"
    );
    res.json(result.rows.map((r) => r.data));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Cannot get orders" });
  }
});

app.post("/api/orders/:orderId/cancel", async (req, res) => {
  if (!pool) return res.status(500).json({ error: "Chưa cấu hình DATABASE_URL" });
  try {
    const { orderId } = req.params;
    const { reason, phone } = req.body || {};
    const result = await pool.query("SELECT data FROM orders WHERE id = $1", [
      orderId,
    ]);
    if (!result.rows.length)
      return res.status(404).json({ error: "Không tìm thấy đơn" });
    const order = result.rows[0].data;
    const a = normalizePhone(phone);
    const b = normalizePhone(order.shippingInfo?.phone);
    if (a && b && a !== b) {
      return res.status(403).json({ error: "Bạn không có quyền hủy đơn này" });
    }
    if (order.status !== "pending") {
      return res
        .status(400)
        .json({ error: "Chỉ hủy được đơn đang chờ xác nhận" });
    }
    const created = new Date(order.createdAt).getTime();
    if (Number.isNaN(created) || Date.now() - created > TWO_HOURS_MS) {
      return res
        .status(400)
        .json({ error: "Đã quá 2 giờ — không thể hủy đơn." });
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "Vui lòng chọn lý do hủy" });
    }
    order.status = "cancelled";
    order.cancelReason = String(reason).trim();
    order.cancelledAt = new Date().toISOString();
    order.updatedAt = order.cancelledAt;
    await pool.query(
      "UPDATE orders SET data = $1, status = $2 WHERE id = $3",
      [order, "cancelled", orderId]
    );
    updateZaloOrderStatus(order, -1);
    res.json(order);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Không hủy được đơn" });
  }
});

app.patch("/api/orders/:orderId/status", async (req, res) => {
  if (!pool) return res.status(500).json({ error: "Chưa cấu hình DATABASE_URL" });
  const password = req.headers["x-admin-password"] || req.body.password;
  if (password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Sai mật khẩu admin" });
  }
  const { orderId } = req.params;
  const { status } = req.body;
  const allowed = [
    "pending",
    "preparing",
    "shipping",
    "completed",
    "cancelled",
  ];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: "Trạng thái không hợp lệ" });
  }
  try {
    const result = await pool.query("SELECT data FROM orders WHERE id = $1", [
      orderId,
    ]);
    if (!result.rows.length)
      return res.status(404).json({ error: "Không tìm thấy đơn" });
    const order = result.rows[0].data;
    order.status = status;
    order.updatedAt = new Date().toISOString();
    if (status === "preparing") order.confirmedAt = order.updatedAt;
    if (status === "shipping") order.shippingAt = order.updatedAt;
    if (status === "completed") order.completedAt = order.updatedAt;
    if (status === "cancelled") {
      order.cancelledAt = order.updatedAt;
      if (req.body.reason) order.cancelReason = String(req.body.reason);
    }
    await pool.query(
      "UPDATE orders SET data = $1, status = $2 WHERE id = $3",
      [order, status, orderId]
    );
    if (status === "completed") {
      try {
        await awardPointsForOrder(order);
      } catch (e) {
        console.error("awardPointsForOrder lỗi:", e);
      }
    }
    if (status === "completed") updateZaloOrderStatus(order, 1);
    if (status === "cancelled") updateZaloOrderStatus(order, -1);
    res.json(order);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi cập nhật trạng thái" });
  }
});

app.get("/api/loyalty/summary", async (req, res) => {
  if (!pool) return res.status(500).json({ error: "Chưa cấu hình DATABASE_URL" });
  try {
    const phone = normalizePhone(req.query.phone);
    if (!phone) return res.status(400).json({ error: "Thiếu số điện thoại" });
    const result = await pool.query("SELECT * FROM customers WHERE phone=$1", [
      phone,
    ]);
    const points = result.rows.length ? result.rows[0].points : 0;
    res.json({
      phone,
      points,
      tier: getTier(points),
      nextTier: getNextTier(points),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi lấy thông tin tích điểm" });
  }
});

app.get("/api/loyalty/history", async (req, res) => {
  if (!pool) return res.json([]);
  try {
    const phone = normalizePhone(req.query.phone);
    if (!phone) return res.status(400).json({ error: "Thiếu số điện thoại" });
    const result = await pool.query(
      "SELECT * FROM points_history WHERE phone=$1 ORDER BY created_at DESC LIMIT 100",
      [phone]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi lấy lịch sử điểm" });
  }
});

app.post("/api/loyalty/redeem", async (req, res) => {
  if (!pool) return res.status(500).json({ error: "Chưa cấu hình DATABASE_URL" });
  try {
    const phone = normalizePhone(req.body.phone);
    const { giftLabel, pointsCost } = req.body || {};
    if (!phone || !giftLabel || !pointsCost) {
      return res.status(400).json({ error: "Thiếu thông tin đổi quà" });
    }
    const result = await pool.query("SELECT * FROM customers WHERE phone=$1", [
      phone,
    ]);
    const current = result.rows.length ? result.rows[0].points : 0;
    if (current < Number(pointsCost)) {
      return res.status(400).json({ error: "Không đủ điểm để đổi quà này" });
    }
    await pool.query(
      "UPDATE customers SET points = points - $1, updated_at = now() WHERE phone=$2",
      [pointsCost, phone]
    );
    await pool.query(
      "INSERT INTO points_history (phone, order_id, points_change, reason) VALUES ($1,NULL,$2,$3)",
      [phone, -Math.abs(pointsCost), "Đổi quà: " + giftLabel]
    );
    const redemption = await pool.query(
      "INSERT INTO redemptions (phone, gift_label, points_cost) VALUES ($1,$2,$3) RETURNING *",
      [phone, giftLabel, pointsCost]
    );
    res.json({
      success: true,
      remainingPoints: current - Number(pointsCost),
      redemption: redemption.rows[0],
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi đổi quà" });
  }
});

app.get("/api/admin/redemptions", async (req, res) => {
  if (req.headers["x-admin-password"] !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Sai mật khẩu admin" });
  }
  if (!pool) return res.json([]);
  try {
    const result = await pool.query(
      "SELECT * FROM redemptions ORDER BY created_at DESC LIMIT 200"
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi lấy danh sách đổi quà" });
  }
});

app.patch("/api/admin/redemptions/:id/fulfill", async (req, res) => {
  if (req.headers["x-admin-password"] !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Sai mật khẩu admin" });
  }
  if (!pool) return res.status(500).json({ error: "Chưa cấu hình DATABASE_URL" });
  try {
    await pool.query("UPDATE redemptions SET status='fulfilled' WHERE id=$1", [
      req.params.id,
    ]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi cập nhật" });
  }
});

app.get("/api/admin/customers", async (req, res) => {
  if (req.headers["x-admin-password"] !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Sai mật khẩu admin" });
  }
  if (!pool) return res.json([]);
  try {
    const result = await pool.query(
      "SELECT * FROM customers ORDER BY points DESC LIMIT 500"
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Lỗi lấy danh sách khách hàng" });
  }
});

app.post("/api/create-mac", (req, res) => {
  try {
    const body = req.body;
    const dataMac = Object.keys(body)
      .sort()
      .map((key) => {
        const value =
          typeof body[key] === "object"
            ? JSON.stringify(body[key])
            : body[key];
        return key + "=" + value;
      })
      .join("&");
    res.json({ mac: CryptoJS.HmacSHA256(dataMac, PRIVATE_KEY).toString() });
  } catch (err) {
    res.status(500).json({ error: "Cannot create mac" });
  }
});

app.post("/api/zalo-notify", async (req, res) => {
  if (!pool) return res.json({ returnCode: 0, returnMessage: "No database" });
  try {
    const { data, mac } = req.body || {};
    if (!data || !mac)
      return res.json({ returnCode: 0, returnMessage: "Missing data or mac" });
    const { appId, orderId, method, extradata, resultCode } = data;
    const str = "appId=" + appId + "&orderId=" + orderId + "&method=" + method;
    if (CryptoJS.HmacSHA256(str, PRIVATE_KEY).toString() !== mac) {
      return res.json({ returnCode: 0, returnMessage: "Invalid mac" });
    }
    try {
      const extra =
        typeof extradata === "string" ? JSON.parse(extradata) : extradata;
      const myOrderId = extra && extra.orderId;
      if (myOrderId) {
        const result = await pool.query(
          "SELECT data FROM orders WHERE id = $1",
          [myOrderId]
        );
        if (result.rows.length) {
          const order = result.rows[0].data;
          order.zaloOrderId = orderId;
          order.zaloAppId = appId;
          order.zaloMethod = method;
          await pool.query("UPDATE orders SET data = $1 WHERE id = $2", [order, myOrderId]);
          if (order.status === "cancelled") await updateZaloOrderStatus(order, -1);
          else if (method === "COD" || order.status === "completed")
            await updateZaloOrderStatus(order, 1);
          if (
            (String(resultCode) === "1" || resultCode === 1) &&
            order.status !== "cancelled"
          ) {
            order.status = "preparing";
            order.confirmedAt = new Date().toISOString();
            order.updatedAt = order.confirmedAt;
            await pool.query(
              "UPDATE orders SET data = $1, status = $2 WHERE id = $3",
              [order, "preparing", myOrderId]
            );
          }
        }
      }
    } catch (e) {}
    return res.json({ returnCode: 1, returnMessage: "Success" });
  } catch (err) {
    return res.json({ returnCode: 0, returnMessage: "Error" });
  }
});

app.post("/api/zalo-callback", (req, res) => {
  res.json({ returnCode: 1, returnMessage: "Success" });
});

app.get(["/admin", "/admin.html"], (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.get("host") || "";
  const base = process.env.PUBLIC_URL || process.env.RAILWAY_PUBLIC_DOMAIN
    ? (process.env.PUBLIC_URL || ("https://" + process.env.RAILWAY_PUBLIC_DOMAIN))
    : (proto + "://" + host);
  res.send(getAdminHTML(String(base).replace(/\/$/, "")));
});

function getAdminHTML(ASSET_BASE) {
  const BASE = ASSET_BASE || "";
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Thuộc Cô Ba · Admin</title>
<link href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;500;600;700;800;900&display=swap" rel="stylesheet"/>
<script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
<style>
/* ====================== GIAO DIỆN ADMIN v6 — Chuyên nghiệp / Burgundy & Vàng đồng ====================== */
:root{
  --bg:#f3f1ef;
  --surface:#ffffff;
  --surface2:#faf8f7;
  --line:#e8e2df;
  --line2:#f0ebe8;
  --primary:#7a1f2b;
  --primary2:#9c2c3a;
  --primary-dark:#3b0d14;
  --gold:#b8892b;
  --gold2:#d9ae4a;
  --text:#1f1a1b;
  --muted:#7b6f6e;
  --ok:#15803d;--ok-bg:#e6f4ea;
  --warn:#b45309;--warn-bg:#fdf1dc;
  --info:#1d4ed8;--info-bg:#e5edfd;
  --violet:#6d28d9;--violet-bg:#efe8fc;
  --bad:#b91c1c;--bad-bg:#fde8e8;
  --shadow:0 1px 2px rgba(31,26,27,.04),0 4px 16px -6px rgba(31,26,27,.08);
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;font-family:'Be Vietnam Pro',system-ui,sans-serif;background:var(--bg);color:var(--text);min-height:100vh;-webkit-font-smoothing:antialiased;font-size:14px}
button,input,select{font:inherit;color:inherit}
button{cursor:pointer;border:none;border-radius:10px;padding:9px 14px;font-weight:700;background:none;transition:background .15s,color .15s,box-shadow .15s,transform .1s}
button:active{transform:scale(.97)}
button:disabled{opacity:.45;cursor:not-allowed}
.layout{display:grid;grid-template-columns:248px 1fr;min-height:100vh}

/* ---------- Sidebar ---------- */
.sidebar{
  background:linear-gradient(185deg,#4a1119 0%,#36090f 55%,#260509 100%);
  padding:20px 14px 16px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column;
  border-right:1px solid rgba(255,255,255,.04);
}
.brand{display:flex;gap:12px;align-items:center;padding:4px 8px 20px;margin-bottom:10px;border-bottom:1px solid rgba(255,255,255,.08)}
.brand-badge{
  width:42px;height:42px;border-radius:12px;flex-shrink:0;
  background:linear-gradient(135deg,var(--gold2),var(--gold));
  display:flex;align-items:center;justify-content:center;font-weight:900;color:#3b0d14;font-size:14px;letter-spacing:.5px;
  box-shadow:0 4px 12px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.4);
}
.brand h1{font-size:15px;margin:0;color:#fff;font-weight:800;letter-spacing:.2px}
.brand span{font-size:10px;color:rgba(255,255,255,.5);text-transform:uppercase;letter-spacing:1.4px;font-weight:600}
.nav-label{font-size:10px;font-weight:700;letter-spacing:1.3px;text-transform:uppercase;color:rgba(255,255,255,.35);padding:12px 12px 6px}
.nav button{
  width:100%;text-align:left;color:rgba(255,255,255,.7);margin-bottom:3px;padding:10px 12px;border-radius:10px;
  font-size:13.5px;font-weight:600;display:flex;align-items:center;gap:11px;position:relative;
}
.nav button .ic{width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:rgba(255,255,255,.07);font-size:14px;flex-shrink:0}
.nav button:hover{background:rgba(255,255,255,.07);color:#fff}
.nav button.on{background:rgba(255,255,255,.12);color:#fff}
.nav button.on .ic{background:linear-gradient(135deg,var(--gold2),var(--gold))}
.nav button.on::before{content:'';position:absolute;left:-14px;top:9px;bottom:9px;width:3px;border-radius:0 3px 3px 0;background:var(--gold2)}
.nav .nav-bottom{margin-top:auto}
.side-foot{margin-top:auto;padding:12px;border-radius:12px;background:rgba(255,255,255,.05);color:rgba(255,255,255,.55);font-size:11px;line-height:1.5}
.side-foot b{color:#fff;font-weight:700}

/* ---------- Main ---------- */
.main{padding:0 0 100px;min-width:0}
.topbar{
  position:sticky;top:0;z-index:30;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;
  padding:16px 32px;background:rgba(243,241,239,.88);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
  border-bottom:1px solid var(--line);
}
.topbar h2{margin:0;font-size:21px;font-weight:800;color:var(--text);letter-spacing:-.2px}
.sub{color:var(--muted);font-size:12px;margin-top:3px;font-weight:500}
.actions{display:flex;gap:8px;flex-wrap:wrap}
.content{padding:22px 32px 0}
.btn-gold{background:linear-gradient(135deg,var(--gold2),var(--gold));color:#3b0d14;box-shadow:0 2px 8px rgba(184,137,43,.35)}
.btn-gold:hover{box-shadow:0 4px 14px rgba(184,137,43,.45)}
.btn-primary{background:linear-gradient(135deg,var(--primary2),var(--primary));color:#fff;box-shadow:0 2px 8px rgba(122,31,43,.3)}
.btn-primary:hover{box-shadow:0 4px 14px rgba(122,31,43,.4)}
.btn-ghost{background:var(--surface);border:1px solid var(--line);color:var(--primary)}
.btn-ghost:hover{border-color:var(--primary2);background:#fff7f7}

/* ---------- KPI ---------- */
.kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:14px;margin-bottom:20px}
.kpi{
  position:relative;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:16px 16px 14px;
  box-shadow:var(--shadow);overflow:hidden;
}
.kpi::before{content:'';position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--kc,var(--primary))}
.kpi::after{
  position:absolute;right:12px;top:12px;width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;
  font-size:16px;background:var(--kb,#f6e9ea);
}
.kpi .label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);padding-right:40px}
.kpi .value{font-size:22px;font-weight:800;margin-top:10px;letter-spacing:-.3px;color:var(--text);white-space:nowrap}
.kpi .hint{font-size:11.5px;color:var(--muted);margin-top:8px;font-weight:500}
.kpi .trend{display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:700;margin-top:9px;padding:3px 8px;border-radius:20px;background:#f2efed;color:var(--muted)}
.kpi .trend.up{background:var(--ok-bg);color:var(--ok)}
.kpi .trend.down{background:var(--bad-bg);color:var(--bad)}
.kpi-1{--kc:#7a1f2b;--kb:#f6e4e6}.kpi-1::after{content:'📦'}
.kpi-2{--kc:#b8892b;--kb:#fbf0d6}.kpi-2::after{content:'💰'}
.kpi-3{--kc:#15803d;--kb:#e3f3e8}.kpi-3::after{content:'✅'}
.kpi-4{--kc:#1d4ed8;--kb:#e5edfd}.kpi-4::after{content:'🧾'}
.kpi-5{--kc:#6d28d9;--kb:#efe8fc}.kpi-5::after{content:'⏳'}
.kpi-6{--kc:#b91c1c;--kb:#fde8e8}.kpi-6::after{content:'✕'}

/* ---------- Panel ---------- */
.panel{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:18px 20px;margin-bottom:16px;box-shadow:var(--shadow)}
.panel-title{font-size:14.5px;font-weight:800;margin:0 0 14px;color:var(--text);display:flex;align-items:center;gap:8px}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.panel-head .panel-title{margin:0}

/* ---------- Filters ---------- */
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.seg{display:inline-flex;background:var(--surface2);border:1px solid var(--line);border-radius:12px;padding:3px;gap:2px}
.chip{background:transparent;border:none;color:var(--muted);border-radius:9px;padding:7px 14px;font-size:12.5px;font-weight:700}
.chip:hover{color:var(--primary)}
.chip.on{background:var(--surface);color:var(--primary);box-shadow:0 1px 4px rgba(31,26,27,.12)}
input,select{background:var(--surface);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:9px 12px;outline:none;transition:border-color .15s,box-shadow .15s}
input:focus,select:focus{border-color:var(--primary2);box-shadow:0 0 0 3px rgba(156,44,58,.12)}
.searchbox{position:relative;flex:1;min-width:220px}
.searchbox input{width:100%;padding-left:36px}
.searchbox::before{content:'🔍';position:absolute;left:12px;top:50%;transform:translateY(-50%);font-size:13px;opacity:.55}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-top:14px;padding-top:14px;border-top:1px dashed var(--line)}
.tab{background:var(--surface2);border:1px solid var(--line);color:var(--muted);border-radius:999px;padding:6px 8px 6px 14px;font-size:12.5px;font-weight:700;display:inline-flex;align-items:center;gap:8px}
.tab .n{min-width:22px;height:22px;border-radius:11px;background:#fff;border:1px solid var(--line);display:inline-flex;align-items:center;justify-content:center;font-size:11px;padding:0 6px;color:var(--text)}
.tab:hover{border-color:var(--primary2);color:var(--primary)}
.tab.on{background:var(--primary);border-color:var(--primary);color:#fff}
.tab.on .n{background:rgba(255,255,255,.2);border-color:transparent;color:#fff}
#statusFilter{display:none}

/* ---------- Table ---------- */
.tbl-wrap{overflow-x:auto;margin:0 -20px;padding:0 20px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;color:var(--primary);font-weight:700;padding:10px 8px;border-bottom:2px solid var(--line);font-size:11px;text-transform:uppercase;letter-spacing:.4px}
td{padding:12px 8px;border-bottom:1px solid #f3e6e3;vertical-align:top}
tbody tr:hover{background:#fdf6f5}
.tbl-wrap table{border-collapse:separate;border-spacing:0}
.tbl-wrap th{color:var(--muted);padding:10px 10px;border-bottom:1px solid var(--line);letter-spacing:.6px;background:var(--surface2);white-space:nowrap}
.tbl-wrap th:first-child{border-radius:10px 0 0 10px}.tbl-wrap th:last-child{border-radius:0 10px 10px 0}
.tbl-wrap td{padding:14px 10px;border-bottom:1px solid var(--line2)}
.tbl-wrap tbody tr{transition:background .12s}
.tbl-wrap tbody tr:hover{background:#fcf9f8}
.tbl-wrap tbody tr.sel{background:#fbf1f2}
.tbl-wrap tbody tr:last-child td{border-bottom:none}
.chk{width:18px;height:18px;accent-color:var(--primary);cursor:pointer;margin:2px 0 0;padding:0}
.col-chk{width:34px}
.cust{display:flex;gap:11px;align-items:flex-start;min-width:260px}
.avatar{width:36px;height:36px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:13px;color:#fff;background:linear-gradient(135deg,var(--primary2),var(--primary-dark))}
.cust .nm{font-weight:700;color:var(--text);line-height:1.3}
.cust .ph{color:var(--muted);font-size:12px;margin-top:1px;font-weight:500}
.cust .ad{color:var(--muted);font-size:12px;margin-top:2px;line-height:1.4;max-width:420px}
.products{font-size:11.5px;color:#6b5f5e;margin-top:6px;line-height:1.5;background:var(--surface2);border:1px solid var(--line2);border-radius:8px;padding:6px 9px;display:inline-block}
.products.note{background:#fff8e6;border-color:#f3e2b3}
.products.bad{background:var(--bad-bg);border-color:#f8cfcf;color:var(--bad)}
.order-id{cursor:pointer;color:var(--primary);font-weight:800;font-size:12.5px;letter-spacing:.2px}
.order-id:hover{text-decoration:underline}
.oid-sub{color:var(--muted);font-size:11px;margin-top:3px}
.money{font-weight:800;font-size:14px;white-space:nowrap}
.pm{display:inline-block;margin-top:4px;font-size:10.5px;font-weight:700;color:var(--muted);background:var(--surface2);border:1px solid var(--line);border-radius:6px;padding:1px 7px}
.badge{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;font-size:11.5px;font-weight:700;white-space:nowrap}
.badge::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}
.pending{background:var(--warn-bg);color:var(--warn)}.preparing{background:var(--info-bg);color:var(--info)}
.shipping{background:var(--violet-bg);color:var(--violet)}.completed{background:var(--ok-bg);color:var(--ok)}.cancelled{background:var(--bad-bg);color:var(--bad)}
.row-btns{display:flex;flex-wrap:wrap;gap:5px;min-width:180px;max-width:230px}
.pill-btn{font-size:11.5px;padding:6px 10px;border-radius:8px;font-weight:700;display:inline-flex;align-items:center;gap:4px;border:1px solid transparent;white-space:nowrap}
.pill-prep{background:var(--info-bg);color:var(--info)}.pill-prep:hover{background:var(--info);color:#fff}
.pill-ship{background:var(--violet-bg);color:var(--violet)}.pill-ship:hover{background:var(--violet);color:#fff}
.pill-ok{background:var(--ok-bg);color:var(--ok)}.pill-ok:hover{background:var(--ok);color:#fff}
.pill-bad{background:var(--bad-bg);color:var(--bad)}.pill-bad:hover{background:var(--bad);color:#fff}
.pill-view{background:var(--surface);border-color:var(--line);color:var(--primary)}.pill-view:hover{border-color:var(--primary2);background:#fff7f7}
.pill-btn.cur{box-shadow:inset 0 0 0 2px currentColor;opacity:.55;pointer-events:none}
.muted{color:var(--muted);font-size:12px}
.empty{text-align:center;padding:48px 10px;color:var(--muted)}
.empty .big{font-size:34px;margin-bottom:6px}

/* ---------- Bulk bar ---------- */
#bulkBar{
  position:fixed;left:50%;bottom:22px;transform:translate(-50%,24px);opacity:0;pointer-events:none;z-index:500;
  background:#2a0a10;color:#fff;border-radius:16px;padding:10px 12px 10px 18px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  box-shadow:0 18px 50px -10px rgba(0,0,0,.55);border:1px solid rgba(255,255,255,.1);transition:all .22s ease;max-width:calc(100vw - 24px);
}
#bulkBar.show{transform:translate(-50%,0);opacity:1;pointer-events:auto}
#bulkBar .cnt{font-weight:700;font-size:13.5px;white-space:nowrap}
#bulkBar .cnt b{color:var(--gold2);font-size:16px}
#bulkBar button{padding:9px 14px;font-size:13px;border-radius:10px}
#bulkBar .b-ghost{background:rgba(255,255,255,.1);color:#fff}
#bulkBar .b-ghost:hover{background:rgba(255,255,255,.18)}
#bulkBar .sep{width:1px;height:24px;background:rgba(255,255,255,.15)}

/* ---------- Capture modal ---------- */
#capModal{display:none;position:fixed;inset:0;background:rgba(20,8,10,.6);z-index:10000;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(3px)}
#capModal.show{display:flex}
.cap-box{background:var(--surface);border-radius:20px;width:100%;max-width:460px;padding:24px;box-shadow:0 30px 80px rgba(0,0,0,.45)}
.cap-box h3{margin:0 0 4px;font-size:18px;font-weight:800}
.cap-box .sub2{color:var(--muted);font-size:13px;margin-bottom:16px}
.opt{display:flex;gap:12px;align-items:flex-start;border:1.5px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:8px;cursor:pointer;transition:all .15s}
.opt:hover{border-color:var(--primary2)}
.opt.on{border-color:var(--primary);background:#fdf4f5}
.opt input{margin-top:3px;accent-color:var(--primary);padding:0}
.opt b{display:block;font-size:13.5px}
.opt span{font-size:12px;color:var(--muted)}
.prog{height:8px;background:var(--line2);border-radius:6px;overflow:hidden;margin:14px 0 6px}
.prog i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--gold2),var(--primary));border-radius:6px;transition:width .2s}
.prog-txt{font-size:12.5px;color:var(--muted);min-height:18px}
.cap-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:18px}
.cap-host{position:absolute;left:-12000px;top:0;width:640px;pointer-events:none}
.cap-card{width:640px;background:#fff}

/* ---------- Dashboard ---------- */
.chart{display:flex;align-items:flex-end;gap:14px;height:150px}
.bar-wrap{flex:1;text-align:center;display:flex;flex-direction:column;justify-content:flex-end;height:100%}
.bar{background:linear-gradient(180deg,var(--gold2),var(--primary));border-radius:8px 8px 3px 3px;min-height:4px}
.bar-label{font-size:11px;color:var(--muted);margin-top:8px;font-weight:600}
#loginBox{max-width:400px;margin:14vh auto;background:#fff;border:1px solid var(--line);border-radius:22px;padding:34px;box-shadow:0 24px 60px rgba(59,13,20,.18)}
#loginBox h1{margin:0 0 8px;font-size:22px;color:var(--primary);font-weight:800}
#loginBox p{color:var(--muted);font-size:13px;margin:0}
#loginBox input{width:100%;margin:18px 0 12px}
#loginBox button{width:100%;background:linear-gradient(135deg,var(--primary2),var(--primary));color:#fff;font-weight:800;padding:12px}
.err{color:var(--bad);font-size:13px;margin-top:8px}
.banner-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.banner-card{border-radius:14px;overflow:hidden;border:1px solid var(--line);background:#fff;min-height:120px;position:relative}
.banner-card .bg{position:absolute;inset:0;opacity:.3;background-size:cover;background-position:center}
.banner-card .body{position:relative;padding:14px}
.banner-card h4{margin:0 0 4px;font-size:14px;color:var(--primary)}.banner-card p{margin:0;font-size:12px;color:var(--muted)}
.hidden{display:none!important}
.tier-badge{display:inline-block;padding:3px 10px;border-radius:999px;font-size:11px;font-weight:700}
.t-dong{background:#f5e6d3;color:#8B5A2B}.t-bac{background:#e8eef5;color:#64748b}
.t-vang{background:#fff3cd;color:#b8860b}.t-kimcuong{background:#e0f2fe;color:#0284c7}

@media(max-width:1280px){.kpis{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:980px){.layout{grid-template-columns:1fr}.sidebar{display:none}.topbar,.content{padding-left:16px;padding-right:16px}}
@media(max-width:640px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.kpi .value{font-size:18px}.topbar h2{font-size:18px}}

/* ===== HOÁ ĐƠN — giữ nguyên như đã chốt, không đổi ===== */
#orderDetailBox{display:none;position:fixed;inset:0;background:rgba(40,28,18,.55);z-index:9999;align-items:center;justify-content:center;padding:8px}
#orderDetailBox.show{display:flex}
.invoice-wrap{background:transparent;border-radius:12px;max-width:640px;width:100%;max-height:96vh;overflow:auto;box-shadow:0 16px 48px rgba(0,0,0,.28)}
.invoice{
  position:relative;overflow:hidden;
  padding:0;
  background-color:#FFFFFF;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;
  min-height:0;color:#1e293b;
}
.invoice::before{
  content:"";position:absolute;left:0;top:0;width:100%;height:24px;
  background:#0d2b4e;z-index:1;
}
.invoice::after{display:none;content:none}
.inv-pattern{
  position:absolute !important;left:0;top:1%;
  width:50%;height:80%;
  object-fit:contain;object-position:left center;
  opacity:.16;z-index:0 !important;pointer-events:none;
  margin:0;padding:0;border:0;display:block;
}
.invoice > *:not(.inv-pattern){position:relative;z-index:2}
.invoice img{background:transparent}.invoice img:not(.inv-pattern){max-width:100%}

.inv-body{padding:8px 16px 0}

.inv-header{
  display:flex;justify-content:space-between;align-items:flex-start;
  gap:6px;margin-bottom:0;padding-top:8px;
}
.inv-brand{display:flex;align-items:center;gap:8px;padding-top:10px}
.inv-brand img.logo{
  width:46px;height:46px;border-radius:50%;object-fit:cover;
  box-shadow:0 2px 6px rgba(0,0,0,.1);flex-shrink:0;
}
.inv-brand .name{
  font-size:13.5px;font-weight:800;color:#1e293b;
  display:inline-flex;align-items:center;gap:3px;line-height:1.2;
  white-space:nowrap;
}
.inv-brand .name img.verified{
  width:14px;height:14px;object-fit:contain;flex-shrink:0;
  margin-left:1px;vertical-align:middle;
}
.inv-brand .sub{font-size:11px;color:#64748b;margin-top:1px;font-weight:500}

.inv-jars-wrap{
  margin-top:-12px;margin-right:-18px;margin-left:auto;
  flex-shrink:0;display:block;line-height:0;
}
.inv-jars{
  height:140px;width:auto;max-width:190px;object-fit:contain;
  object-position:top right;display:block;margin-left:auto;
  filter:drop-shadow(0 4px 10px rgba(0,0,0,.1));
}

.inv-barcode{text-align:center;margin:0}
.inv-barcode svg{max-width:170px;height:28px;display:block;margin:0 auto}
.inv-barcode .code{
  font-size:9px;color:#94a3b8;margin-top:0;letter-spacing:.3px;
  font-family:ui-monospace,Consolas,monospace;line-height:1.1;
}

.inv-title{
  text-align:center;font-size:22px;font-weight:900;color:#334155;
  letter-spacing:.5px;margin:2px 0 8px;text-transform:uppercase;
}

.inv-grid{
  display:grid;grid-template-columns:1.2fr 0.9fr;gap:6px 10px;
  margin-bottom:6px;
}
.inv-box:last-child{
  justify-self:end;
  width:100%;
  max-width:260px;
  margin-left:auto;
  text-align:left;
}
.inv-box:last-child h4{text-align:left}
.inv-box:last-child .inv-row{
  grid-template-columns:98px 1fr;
}

.inv-box h4{margin:0 0 4px;font-size:12.5px;color:#0d2b4e;font-weight:700}
.inv-row{
  display:grid;grid-template-columns:108px 1fr;gap:1px 6px;
  margin:0 0 2px;align-items:start;font-size:12px;line-height:1.35;
}
.inv-row .k{color:#64748b;font-weight:500;white-space:nowrap}
.inv-row .v{color:#1e293b;font-weight:600;word-break:break-word}

.inv-table{
  width:100%;border-collapse:collapse;font-size:12px;
  margin:0 0 2px;table-layout:fixed;
}
.inv-table th{
  text-align:left;color:#0d2b4e;font-weight:700;
  padding:6px 4px;border-bottom:2px solid #0d2b4e;font-size:11.5px;
  white-space:nowrap;
}
.inv-table th.col-name{width:auto}
.inv-table th.col-qty{width:68px;text-align:center}
.inv-table th.col-price{width:88px;text-align:right}
.inv-table th.col-w{width:84px;text-align:center}
.inv-table td{
  padding:6px 4px;border-bottom:1px solid #e2e8f0;color:#1e293b;
  vertical-align:middle;
}
.inv-table td.col-qty{text-align:center;font-weight:600}
.inv-table td.col-price{text-align:right;font-weight:700;font-variant-numeric:tabular-nums}
.inv-table td.col-w{text-align:center;color:#64748b}
.inv-table td.col-name{word-break:break-word}

.inv-sums{
  margin-left:auto;width:220px;font-size:12px;margin-top:2px;
}
.inv-sums .row{
  display:grid;grid-template-columns:1fr 88px;
  gap:4px;padding:1px 0;color:#475569;align-items:center;
}
.inv-sums .row span:last-child,
.inv-sums .row b{
  text-align:right;font-variant-numeric:tabular-nums;font-weight:700;color:#1e293b;
}
.inv-sums .inv-voucher span:first-child{color:#16a34a;font-weight:600;font-size:11px}

.inv-total{
  background:#0d2b4e;color:#fff;
  padding:8px 12px;display:grid;grid-template-columns:1fr auto;
  align-items:center;gap:8px;
  font-weight:800;font-size:13.5px;margin:4px 0 6px;border-radius:2px;
}
.inv-total span:last-child{font-variant-numeric:tabular-nums}

.inv-bottom{
  display:grid;grid-template-columns:1fr 130px;
  gap:8px 12px;align-items:center;
  margin-bottom:6px;min-height:0;margin-bottom:4px;
}
.inv-pay{align-self:center}
.inv-pay h4{margin:0 0 5px;font-size:12px;color:#0d2b4e;font-weight:700}
.inv-pay p{margin:2px 0;font-size:11.5px;color:#475569;line-height:1.4}
.inv-pay b{color:#1e293b}
.inv-stamp-img{
  width:120px;height:auto;display:block;
  mix-blend-mode:multiply;justify-self:end;align-self:center;margin:0;
}

.inv-legal{
  position:relative;
  background:#0f2744;
  background-image:url('/admin-assets/footer-bg.png');
  background-size:cover;
  background-position:center;
  border-top:none;
  padding:12px 28px 10px;margin:0 auto;
  text-align:center;font-size:10px;color:rgba(255,255,255,.88);line-height:1.5;
  overflow:hidden;
  max-width:100%;
  box-sizing:border-box;
}
.inv-legal-inner{
  max-width:480px;margin:0 auto;
}
.inv-legal::before{
  content:"";position:absolute;inset:0;
  background:rgba(10,25,50,.55);z-index:0;
}
.inv-legal > *{position:relative;z-index:1}
.inv-legal .certs{
  display:flex;align-items:center;justify-content:center;
  gap:8px;flex-wrap:nowrap;margin:0 auto 10px;max-width:100%;
}
.inv-legal .certs img{
  height:32px;width:auto;object-fit:contain;
  max-width:90px;
  background:#fff;
  border:2px solid #2a2a2a;
  border-radius:999px;
  padding:6px 18px;
  box-shadow:0 2px 0 #1a1a1a, 0 3px 6px rgba(0,0,0,.25);
  box-sizing:content-box;
}
.inv-legal .legal-title{
  font-size:11px;font-weight:700;color:#fff;margin:0 0 4px;
  display:inline-flex;align-items:center;justify-content:center;gap:4px;
  flex-wrap:nowrap;white-space:nowrap;
  line-height:1.2;
}
.inv-trophy{
  height:22px;width:auto;object-fit:contain;vertical-align:middle;
  display:inline-block;margin-left:2px;flex-shrink:0;
}
.inv-legal .legal-line{margin:1px auto;color:rgba(255,255,255,.85);max-width:520px}
.inv-legal .legal-copy{margin-top:5px;font-size:9.5px;color:rgba(255,255,255,.7)}

.inv-legal-row{
  display:flex;flex-direction:column;align-items:center;
  gap:8px;width:100%;max-width:480px;margin:0 auto;
}
.inv-legal-row .legal-text{text-align:center;width:100%}
.inv-legal .legal-addr{
  white-space:nowrap;
  font-size:9.5px;
  overflow:hidden;text-overflow:ellipsis;
  max-width:100%;
}
.inv-qr-wrap{
  display:flex;justify-content:center;align-items:center;
  gap:14px;width:100%;margin-top:4px;
}
.inv-foot-logo{
  width:72px;height:72px;object-fit:cover;border-radius:10px;
  background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.2);
}
.inv-qr{
  width:72px;height:72px;object-fit:contain;
  background:#fff;border:2px solid rgba(255,255,255,.4);border-radius:6px;
}

.inv-actions{
  padding:10px 14px;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;
  background:#fff;border-top:1px solid #e2e8f0;position:sticky;bottom:0;
}

@media(max-width:640px){
  .inv-body{padding:8px 12px 0}
  .inv-grid,.inv-bottom{grid-template-columns:1fr}
  .inv-row{grid-template-columns:100px 1fr}
  .inv-title{font-size:18px;margin:4px 0 8px}
  .inv-jars{height:120px;max-width:150px}
  .inv-jars-wrap{margin-top:-8px;margin-right:-12px}
  .inv-sums{width:100%}
  .inv-stamp-img{width:100px;margin:4px auto 0;justify-self:center}
  .inv-legal-row{flex-direction:column}
  .inv-qr{margin-top:4px}
  .invoice::before{height:18px}
}
@media print{
  #orderDetailBox{position:static!important;background:none!important;display:block!important;padding:0!important}
  .invoice-wrap{box-shadow:none;max-height:none;border-radius:0}
  .inv-actions{display:none!important}
  body{background:#fff}
}

.inv-actions button{padding:9px 14px;font-size:13px}
@media print{.sidebar,.topbar,#bulkBar,#capModal,.cap-host{display:none!important}}
</style>
</head>
<body>
<div id="loginBox">
  <h1>Thuộc Cô Ba Admin</h1>
  <p>Quản trị đơn hàng · Hội viên · Báo cáo</p>
  <input id="pwd" type="password" placeholder="Mật khẩu admin" onkeydown="if(event.key==='Enter')login()"/>
  <button type="button" onclick="login()">Đăng nhập</button>
  <div id="loginErr" class="err"></div>
</div>
<div id="app" class="layout" style="display:none">
  <aside class="sidebar">
    <div class="brand"><div class="brand-badge">CB</div><div><h1>Thuộc Cô Ba</h1><span>Admin Panel</span></div></div>
    <nav class="nav">
      <div class="nav-label">Quản lý</div>
      <button type="button" class="on" id="navOrders" onclick="showView('orders')"><span class="ic">📦</span>Đơn hàng</button>
      <button type="button" id="navDash" onclick="showView('dash')"><span class="ic">📊</span>Tổng quan</button>
      <button type="button" id="navLoyalty" onclick="showView('loyalty')"><span class="ic">🎖️</span>Hội viên &amp; Tích điểm</button>
      <button type="button" id="navBanner" onclick="showView('banner')"><span class="ic">🖼️</span>Banner</button>
      <div class="nav-label">Công cụ</div>
      <button type="button" onclick="exportCSV()"><span class="ic">⬇</span>Xuất CSV</button>
      <button type="button" onclick="logout()"><span class="ic">🚪</span>Đăng xuất</button>
    </nav>
    <div class="side-foot"><b>Mẹo:</b> tick chọn nhiều đơn rồi bấm <b>Xuất ảnh hoá đơn</b> để chụp hàng loạt gửi khách / đối tác vận chuyển.</div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div><h2 id="pageTitle">Đơn hàng</h2><div class="sub" id="lastUpdated">—</div></div>
      <div class="actions">
        <button type="button" class="btn-ghost" onclick="loadOrders()">↻ Đồng bộ</button>
        <button type="button" class="btn-ghost" onclick="exportCSV()">⬇ Xuất CSV</button>
        <button type="button" class="btn-gold" onclick="openCapModal(true)">📷 Xuất ảnh hoá đơn</button>
      </div>
    </div>
    <div class="content">
    <div class="kpis" id="statsCards"></div>
    <div id="viewOrders">
      <div class="panel">
        <div class="filters">
          <div class="seg">
            <button type="button" class="chip" id="fToday" onclick="setRange('today')">Hôm nay</button>
            <button type="button" class="chip" id="f7" onclick="setRange('7d')">7 ngày</button>
            <button type="button" class="chip on" id="f30" onclick="setRange('30d')">30 ngày</button>
            <button type="button" class="chip" id="fAll" onclick="setRange('all')">Tất cả</button>
          </div>
          <input type="date" id="fromDate"/><span class="muted">→</span><input type="date" id="toDate"/>
          <button type="button" class="btn-ghost" style="padding:8px 14px" onclick="setRange('custom')">Áp dụng</button>
          <div class="searchbox"><input type="search" id="q" placeholder="Tìm mã đơn, khách, SĐT, địa chỉ..." oninput="applyFilters()"/></div>
          <select id="statusFilter" onchange="applyFilters()">
            <option value="">Mọi trạng thái</option>
            <option value="pending">Chờ xác nhận</option>
            <option value="preparing">Đang chuẩn bị</option>
            <option value="shipping">Đang giao</option>
            <option value="completed">Đã giao</option>
            <option value="cancelled">Đã hủy</option>
          </select>
        </div>
        <div class="tabs" id="statusTabs"></div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">📋 Danh sách đơn <span class="muted" id="filterInfo"></span></div>
          <div class="actions">
            <button type="button" class="btn-ghost" style="padding:7px 12px;font-size:12.5px" onclick="toggleAllSel(true)">☑ Chọn tất cả đã lọc</button>
          </div>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead><tr><th class="col-chk"><input type="checkbox" class="chk" id="chkAll" title="Chọn tất cả"/></th><th>Mã đơn</th><th>Thời gian</th><th>Khách hàng / Sản phẩm</th><th>Tổng</th><th>Trạng thái</th><th>Thao tác</th></tr></thead>
            <tbody id="tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
    <div id="viewDash" class="hidden">
      <div class="panel"><div class="panel-title">📈 Phân bổ trạng thái</div><div class="chart" id="statusChart"></div></div>
      <div class="panel"><div class="panel-title">💡 Gợi ý vận hành</div><p class="muted" id="insights" style="line-height:1.6;margin:0">—</p></div>
    </div>
    <div id="viewLoyalty" class="hidden">
      <div class="panel"><div class="panel-title">🎖️ Hội viên theo hạng</div><div class="kpis" id="tierCards"></div></div>
      <div class="panel"><div class="panel-title">🏆 Top khách hàng theo điểm</div>
        <div class="tbl-wrap"><table><thead><tr><th>SĐT</th><th>Tên</th><th>Điểm</th><th>Hạng</th><th>Cập nhật</th></tr></thead><tbody id="customersBody"></tbody></table></div>
      </div>
      <div class="panel"><div class="panel-title">🎁 Quà đã đổi (chờ giao)</div>
        <div class="tbl-wrap"><table><thead><tr><th>SĐT</th><th>Quà</th><th>Điểm</th><th>Trạng thái</th><th>Thời gian</th><th>Thao tác</th></tr></thead><tbody id="redemptionsBody"></tbody></table></div>
      </div>
    </div>
    <div id="viewBanner" class="hidden">
      <div class="panel"><div class="panel-title">🖼️ Banner &amp; chiến dịch</div>
        <div class="banner-grid">
          <div class="banner-card"><div class="bg" style="background-image:url('https://images.unsplash.com/photo-1555939594-58edc776e4b2?w=600')"></div><div class="body"><h4>OCOP 4 sao</h4><p>Cam kết ATVSTP · HACCP.</p></div></div>
          <div class="banner-card"><div class="bg" style="background-image:url('https://images.unsplash.com/photo-1504674900247-0877df9cc836?w=600')"></div><div class="body"><h4>Freeship từ 500k</h4><p>Mã COBAFREESHIP.</p></div></div>
          <div class="banner-card"><div class="bg" style="background-image:url('https://images.unsplash.com/photo-1540189549336-e6e99c3679fe?w=600')"></div><div class="body"><h4>Combo tiết kiệm</h4><p>Mắm mực + mắm cái.</p></div></div>
        </div>
      </div>
    </div>
    </div>
  </main>
</div>

<div id="bulkBar">
  <div class="cnt">Đã chọn <b id="bulkN">0</b> đơn</div>
  <div class="sep"></div>
  <button type="button" class="btn-gold" onclick="openCapModal(false)">📷 Xuất ảnh hoá đơn</button>
  <button type="button" class="b-ghost" onclick="copySelectedMsgs()">📋 Copy tin nhắn</button>
  <button type="button" class="b-ghost" onclick="toggleAllSel(true)">Chọn tất cả</button>
  <button type="button" class="b-ghost" onclick="clearSel()">✕ Bỏ chọn</button>
</div>

<div id="capModal" onclick="if(event.target===this)closeCapModal()">
  <div class="cap-box">
    <h3>📷 Xuất ảnh hoá đơn</h3>
    <div class="sub2" id="capSub">—</div>
    <label class="opt on" data-mode="zip"><input type="radio" name="capMode" value="zip" checked/><div><b>File ZIP — mỗi đơn 1 ảnh</b><span>Tải 1 file .zip, bên trong là ảnh PNG từng đơn (khuyên dùng).</span></div></label>
    <label class="opt" data-mode="long"><input type="radio" name="capMode" value="long"/><div><b>Ghép thành ảnh dài</b><span>Nhiều hoá đơn xếp dọc trong 1 ảnh, tự chia phần nếu quá dài.</span></div></label>
    <label class="opt" data-mode="each"><input type="radio" name="capMode" value="each"/><div><b>Tải từng ảnh riêng</b><span>Tải lần lượt từng ảnh PNG (trình duyệt có thể hỏi cho phép tải nhiều file).</span></div></label>
    <div class="prog"><i id="capBar"></i></div>
    <div class="prog-txt" id="capTxt"></div>
    <div class="cap-actions">
      <button type="button" class="btn-ghost" onclick="closeCapModal()" id="capClose">Đóng</button>
      <button type="button" class="btn-primary" onclick="runCapture()" id="capGo">Bắt đầu chụp</button>
    </div>
  </div>
</div>
<div class="cap-host" id="capHost"></div>

<div id="orderDetailBox" onclick="if(event.target===this)closeOrderDetail()">
  <div class="invoice-wrap" onclick="event.stopPropagation()">
    <div class="invoice" id="invoiceBody"></div>
    <div class="inv-actions">
      <button type="button" class="btn-ghost" onclick="closeOrderDetail()">Đóng</button>
      <button type="button" class="btn-ghost" onclick="copyOrderDetail()">📋 Copy tin nhắn</button>
      <button type="button" class="btn-ghost" onclick="saveCurrentImage()">📷 Lưu ảnh</button>
      <button type="button" class="btn-ghost" onclick="copyCurrentImage()">🖼 Copy ảnh</button>
      <button type="button" class="btn-gold" onclick="printInvoice()">🖨 In hoá đơn</button>
    </div>
  </div>
</div>

<script>
var STATUS_LABEL={pending:'Chờ xác nhận',preparing:'Đang chuẩn bị',shipping:'Đang giao',completed:'Đã giao',cancelled:'Đã hủy'};
var TIERS=[{key:'dong',label:'Đồng',minPoints:0,cls:'t-dong'},{key:'bac',label:'Bạc',minPoints:200,cls:'t-bac'},{key:'vang',label:'Vàng',minPoints:500,cls:'t-vang'},{key:'kimcuong',label:'Kim Cương',minPoints:1000,cls:'t-kimcuong'}];
function tierOf(p){var c=TIERS[0];TIERS.forEach(function(t){if(p>=t.minPoints)c=t});return c}
var ASSET_BASE='${BASE}';window.ASSET_BASE=ASSET_BASE;var GH_ASSETS='https://raw.githubusercontent.com/onghoangdacsan-dot/thuoccoba-zalo-api/main/admin-assets';function assetUrl(file){
  var f=String(file||'');
  while(f.charAt(0)==='/') f=f.slice(1);
  return GH_ASSETS+'/'+f;
}
function assetImg(srcFile, cls, alt, extraStyle){
  var f=String(srcFile||'');
  while(f.charAt(0)==='/') f=f.slice(1);
  var local=(ASSET_BASE||'')+'/admin-assets/'+f;
  var gh=GH_ASSETS+'/'+f;
  var c=cls?(' class="'+cls+'"'):'';
  var a=alt!=null?(' alt="'+String(alt).replace(/"/g,'')+'"'):' alt=""';
  var st=extraStyle?(' style="'+extraStyle+'"'):'';
  return '<img'+c+a+st+' src="'+local+'" data-fb="'+gh+'" onerror="this.onerror=null;this.src=this.dataset.fb" loading="eager" referrerpolicy="no-referrer"/>';
}
var allOrders=[],rangeMode='30d',fromTs=null,toTs=null,ADMIN_PASS='thuoccoba2026';
window._lastOrderMsg='';
function getPwd(){return sessionStorage.getItem('admin_pwd')||''}
function login(){var p=(document.getElementById('pwd').value||'').trim(),err=document.getElementById('loginErr');if(!p){err.textContent='Vui lòng nhập mật khẩu';return}if(p!==ADMIN_PASS){err.textContent='Sai mật khẩu';return}sessionStorage.setItem('admin_pwd',p);err.textContent='';document.getElementById('loginBox').style.display='none';document.getElementById('app').style.display='grid';setRange('30d');loadOrders()}
function logout(){sessionStorage.removeItem('admin_pwd');location.reload()}
function showView(v){document.getElementById('viewOrders').classList.toggle('hidden',v!=='orders');document.getElementById('viewDash').classList.toggle('hidden',v!=='dash');document.getElementById('viewLoyalty').classList.toggle('hidden',v!=='loyalty');document.getElementById('viewBanner').classList.toggle('hidden',v!=='banner');document.getElementById('navOrders').classList.toggle('on',v==='orders');document.getElementById('navDash').classList.toggle('on',v==='dash');document.getElementById('navLoyalty').classList.toggle('on',v==='loyalty');document.getElementById('navBanner').classList.toggle('on',v==='banner');document.getElementById('pageTitle').textContent={orders:'Đơn hàng',dash:'Tổng quan',loyalty:'Hội viên & Tích điểm',banner:'Banner'}[v]||'';if(v==='dash')renderDash();if(v==='loyalty')loadLoyalty()}
function startOfDay(d){var x=new Date(d);x.setHours(0,0,0,0);return x.getTime()}
function endOfDay(d){var x=new Date(d);x.setHours(23,59,59,999);return x.getTime()}
function setRange(mode){rangeMode=mode;var now=new Date();['fToday','f7','f30','fAll'].forEach(function(id){var el=document.getElementById(id);if(el)el.classList.remove('on')});if(mode==='today'){fromTs=startOfDay(now);toTs=endOfDay(now);document.getElementById('fToday').classList.add('on')}else if(mode==='7d'){fromTs=startOfDay(new Date(now.getTime()-6*864e5));toTs=endOfDay(now);document.getElementById('f7').classList.add('on')}else if(mode==='30d'){fromTs=startOfDay(new Date(now.getTime()-29*864e5));toTs=endOfDay(now);document.getElementById('f30').classList.add('on')}else if(mode==='all'){fromTs=null;toTs=null;document.getElementById('fAll').classList.add('on')}else if(mode==='custom'){var f=document.getElementById('fromDate').value,t=document.getElementById('toDate').value;fromTs=f?startOfDay(f):null;toTs=t?endOfDay(t):null}applyFilters()}
function money(n){return Number(n||0).toLocaleString('vi-VN')}
function escapeHtml(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function filteredList(){var q=(document.getElementById('q').value||'').trim().toLowerCase(),st=document.getElementById('statusFilter').value;return allOrders.filter(function(o){var ts=new Date(o.createdAt).getTime();if(fromTs!=null&&ts<fromTs)return false;if(toTs!=null&&ts>toTs)return false;if(st&&o.status!==st)return false;if(q){var s=o.shippingInfo||{},items=(o.items||[]).map(function(i){return i.name||''}).join(' '),hay=[o.id,s.fullName,s.phone,s.address,o.note,o.cancelReason,items].join(' ').toLowerCase();if(hay.indexOf(q)===-1)return false}return true})}

/* ====== Danh sách đơn trong kỳ liền trước (cùng độ dài) để tính xu hướng tăng/giảm ====== */
function previousPeriodList(){
  if(fromTs==null||toTs==null) return null; // 'Tất cả' -> không có kỳ trước để so sánh
  var span=toTs-fromTs, prevTo=fromTs-1, prevFrom=prevTo-span;
  return allOrders.filter(function(o){
    var ts=new Date(o.createdAt).getTime();
    return ts>=prevFrom && ts<=prevTo;
  });
}
function trendHtml(curVal, prevVal, hasPrev){
  if(!hasPrev) return '<span class="trend flat">— so với kỳ trước</span>';
  if(prevVal<=0){
    if(curVal<=0) return '<span class="trend flat">— chưa có dữ liệu</span>';
    return '<span class="trend up">▲ Mới so với kỳ trước</span>';
  }
  var pct=((curVal-prevVal)/prevVal)*100;
  var cls=pct>0.5?'up':(pct<-0.5?'down':'flat');
  var arrow=pct>0.5?'▲':(pct<-0.5?'▼':'—');
  return '<span class="trend '+cls+'">'+arrow+' '+Math.abs(pct).toFixed(1)+'% so với kỳ trước</span>';
}

function renderStats(list){
  var c={pending:0,preparing:0,shipping:0,completed:0,cancelled:0},revenue=0,active=0,cancelAmt=0;
  list.forEach(function(o){if(c[o.status]!=null)c[o.status]++;var t=Number(o.total||0);if(o.status==='completed')revenue+=t;if(o.status==='cancelled')cancelAmt+=t;else active+=t});
  var done=list.filter(function(o){return o.status==='completed'}),aov=done.length?Math.round(revenue/done.length):0;

  var prevList=previousPeriodList();
  var hasPrev=prevList!=null;
  var pc={pending:0,preparing:0,shipping:0,completed:0,cancelled:0},prevRevenue=0,prevActive=0,prevAov=0;
  if(hasPrev){
    prevList.forEach(function(o){if(pc[o.status]!=null)pc[o.status]++;var t=Number(o.total||0);if(o.status==='completed')prevRevenue+=t;if(o.status!=='cancelled')prevActive+=t});
    var prevDone=prevList.filter(function(o){return o.status==='completed'});
    prevAov=prevDone.length?Math.round(prevRevenue/prevDone.length):0;
  }

  document.getElementById('statsCards').innerHTML=
    '<div class="kpi kpi-1"><div class="label">Đơn (lọc)</div><div class="value">'+list.length+'</div>'+trendHtml(list.length, hasPrev?prevList.length:0, hasPrev)+'</div>'+
    '<div class="kpi kpi-2"><div class="label">Doanh thu đã giao</div><div class="value">'+money(revenue)+'đ</div>'+trendHtml(revenue, prevRevenue, hasPrev)+'</div>'+
    '<div class="kpi kpi-3"><div class="label">Giá trị hiệu lực</div><div class="value">'+money(active)+'đ</div>'+trendHtml(active, prevActive, hasPrev)+'</div>'+
    '<div class="kpi kpi-4"><div class="label">AOV đã giao</div><div class="value">'+money(aov)+'đ</div>'+trendHtml(aov, prevAov, hasPrev)+'</div>'+
    '<div class="kpi kpi-5"><div class="label">Đang xử lý</div><div class="value">'+(c.pending+c.preparing+c.shipping)+'</div><div class="hint">Chờ xác nhận: '+c.pending+'</div></div>'+
    '<div class="kpi kpi-6"><div class="label">Đã hủy</div><div class="value">'+c.cancelled+'</div>'+trendHtml(c.cancelled, hasPrev?pc.cancelled:0, hasPrev)+'</div>';
}

function renderDash(){var list=filteredList(),c={pending:0,preparing:0,shipping:0,completed:0,cancelled:0};list.forEach(function(o){if(c[o.status]!=null)c[o.status]++});var max=Math.max(1,c.pending,c.preparing,c.shipping,c.completed,c.cancelled),keys=['pending','preparing','shipping','completed','cancelled'];document.getElementById('statusChart').innerHTML=keys.map(function(k){var h=Math.round((c[k]/max)*100),short=(STATUS_LABEL[k]||k).split(' ').pop();return '<div class="bar-wrap"><div class="bar" style="height:'+h+'%"></div><div class="bar-label">'+short+'<br/>'+c[k]+'</div></div>'}).join('');var tip='Hệ thống ổn định.';if(c.pending>=3)tip='Có '+c.pending+' đơn chờ xác nhận — ưu tiên xử lý trong ngày.';else if(c.cancelled>c.completed&&list.length>2)tip='Tỷ lệ hủy cao — kiểm tra phí ship / mô tả SP.';else if(c.shipping>0)tip='Có đơn đang giao — theo dõi vận chuyển.';document.getElementById('insights').textContent=tip}

function buildOrderMessage(o){
  var s=o.shippingInfo||{},items=o.items||[];
  var products=items.length?items.map(function(i){return (i.name||'SP')+' x'+(i.quantity||1)}).join(', '):'—';
  var qty=items.reduce(function(n,i){return n+(Number(i.quantity)||1)},0);
  var time=o.createdAt?new Date(o.createdAt).toLocaleString('vi-VN'):'—';
  var ship=Number(o.shippingFee||0),total=Number(o.total||0);
  var sub=o.subTotal!=null?Number(o.subTotal):total-ship;
  var lines=[
    '📋 THÔNG TIN ĐƠN HÀNG 📋',
    '👤 Tên khách hàng: '+(s.fullName||'—'),
    '📍 Địa chỉ: '+(s.address||'—'),
    '📞 Liên hệ (SĐT): '+(s.phone||'—'),
    '🛍️ Sản phẩm: '+products,
    '📦 Số lượng: '+qty,
    '💵 Tổng giá tiền: '+money(sub)+'đ',
    '🚚 Phí ship: '+money(ship)+'đ',
    '💰 TỔNG THANH TOÁN: '+money(total)+'đ',
    '📝 Ghi chú từ khách: '+(o.note||'Không có'),
    '⏰ Thời gian đặt: '+time,
    '💳 Hình thức thanh toán: '+(o.paymentMethod==='COD'||!o.paymentMethod?'Thanh toán khi nhận hàng (COD)':o.paymentMethod)
  ];
  return lines.join(String.fromCharCode(10));
}

function invoiceHTML(o){

  var s=o.shippingInfo||{},items=o.items||[];
  var created=o.createdAt?new Date(o.createdAt):null;
  var timeStr=created?created.toLocaleTimeString('vi-VN',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';
  var dateStr=created?created.toLocaleDateString('vi-VN'):'—';
  var ship=Number(o.shippingFee||0),total=Number(o.total||0);
  var sub=o.subTotal!=null?Number(o.subTotal):Math.max(0,total-ship);
  var statusLabel=STATUS_LABEL[o.status]||o.status||'Đã xác nhận';

  var discount=0;
  if(o.discount!=null) discount=Number(o.discount)||0;
  else if(o.autoDiscount!=null) discount=Number(o.autoDiscount)||0;
  else if(o.voucherDiscount!=null) discount=Number(o.voucherDiscount)||0;
  else discount=Math.max(0, Math.round((sub+ship)-total));

  var voucherLabel=o.voucherLabel||o.promoLabel||o.discountLabel||'';
  if(!voucherLabel && discount>0){
    if(discount===5000) voucherLabel='Giảm 5.000đ khi quan tâm Zalo OA';
    else if(ship===0 && sub>=500000) voucherLabel='Miễn phí vận chuyển đơn từ 500.000đ';
    else voucherLabel='Ưu đãi / voucher từ Mini App';
  }
  var voucherRow=discount>0
    ? ('<div class="row inv-voucher"><span>'+escapeHtml(voucherLabel)+'</span><span style="color:#16a34a">-'+money(discount)+'đ</span></div>')
    : (ship===0 && sub>=500000
        ? '<div class="row inv-voucher"><span>Miễn phí vận chuyển đơn từ 500.000đ</span><span style="color:#16a34a">-0đ</span></div>'
        : '');

  var rows=items.length?items.map(function(i){
    var line=Number(i.price||0)*Number(i.quantity||1);
    var weight=i.weight||i.unit||'—';
    return '<tr>'+
      '<td class="col-name">'+escapeHtml(i.name||'Sản phẩm')+'</td>'+
      '<td class="col-qty">'+(i.quantity||1)+'</td>'+
      '<td class="col-price">'+money(line)+'đ</td>'+
      '<td class="col-w">'+escapeHtml(String(weight))+'</td>'+
    '</tr>';
  }).join(''):'<tr><td colspan="4" style="color:#888;text-align:center">Không có sản phẩm</td></tr>';

  return assetImg('pattern.png','inv-pattern','')+
    '<div class="inv-body">'+
    '<div class="inv-header">'+
      '<div class="inv-brand">'+
        assetImg('logo.png','logo','')+
        '<div>'+
          '<div class="name">Hộ kinh doanh Thuộc Cô Ba '+assetImg('verified.png','verified','')+'</div>'+
          '<div class="sub">Đặc sản Tam Quan</div>'+
        '</div>'+
      '</div>'+
      '<div class="inv-jars-wrap">'+
        assetImg('jars.png','inv-jars','')+
      '</div>'+
    '</div>'+
    '<div class="inv-barcode"><svg class="inv-bc" data-code="'+escapeHtml(o.id)+'"></svg><div class="code">'+escapeHtml(o.id)+'</div></div>'+
    '<div class="inv-title">HOÁ ĐƠN BÁN HÀNG ONLINE</div>'+
    '<div class="inv-grid">'+
      '<div class="inv-box">'+
        '<h4>Thông tin khách hàng</h4>'+
        '<div class="inv-row"><span class="k">Địa chỉ:</span><span class="v">'+escapeHtml(s.address||'—')+'</span></div>'+
        '<div class="inv-row"><span class="k">Số điện thoại:</span><span class="v">'+escapeHtml(s.phone||'—')+'</span></div>'+
        '<div class="inv-row"><span class="k">Họ &amp; tên:</span><span class="v">'+escapeHtml(s.fullName||'—')+'</span></div>'+
      '</div>'+
      '<div class="inv-box">'+
        '<h4>Chi tiết đơn hàng</h4>'+
        '<div class="inv-row"><span class="k">Thời gian đặt:</span><span class="v">'+timeStr+'</span></div>'+
        '<div class="inv-row"><span class="k">Ngày/tháng/năm:</span><span class="v">'+dateStr+'</span></div>'+
        '<div class="inv-row"><span class="k">Ghi chú từ khách:</span><span class="v">'+escapeHtml(o.note||'—')+'</span></div>'+
      '</div>'+
    '</div>'+
    '<table class="inv-table">'+
      '<thead><tr>'+
        '<th class="col-name">Danh sách sản phẩm</th>'+
        '<th class="col-qty">Số lượng</th>'+
        '<th class="col-price">Giá</th>'+
        '<th class="col-w">Trọng lượng</th>'+
      '</tr></thead>'+
      '<tbody>'+rows+'</tbody>'+
    '</table>'+
    '<div class="inv-sums">'+
      '<div class="row"><span>Tổng giá trị đơn</span><span>'+money(sub)+'đ</span></div>'+
      '<div class="row"><span>Phí vận chuyển</span><span>'+money(ship)+'đ</span></div>'+
      voucherRow+
    '</div>'+
    '<div class="inv-total">'+
      '<span>Tổng thanh toán</span><span>'+money(total)+'đ</span>'+
    '</div>'+
    '<div class="inv-bottom">'+
      '<div class="inv-pay">'+
        '<h4>Payment Information</h4>'+
        '<p>Mã đơn hàng: <b>'+escapeHtml(o.id)+'</b></p>'+
        '<p>Đơn vị vận chuyển: J&amp;T Express</p>'+
        '<p>Tình trạng đơn hàng: <b>'+escapeHtml(statusLabel)+'</b></p>'+
      '</div>'+
      assetImg('stamp.png','inv-stamp-img','Gian hàng chính hãng')+
    '</div>'+
    '</div>'+
    '<div class="inv-legal">'+
      '<div class="certs">'+
        assetImg('boct.png','','')+
        assetImg('ocop.png','','')+
        assetImg('hangvn.png','','')+
        assetImg('haccp.png','','')+
        assetImg('vfa.png','','')+
      '</div>'+
      '<div class="inv-legal-row">'+
        '<div class="legal-text">'+
          '<div class="legal-title">® Ứng dụng Thuộc Cô Ba Store — Phiên bản cao cấp được Zalo chứng nhận '+assetImg('trophy.png','inv-trophy','')+'</div>'+
          '<div class="legal-line">Chịu trách nhiệm quản lý nội dung: Nguyễn Thị Thuộc</div>'+
          '<div class="legal-line">Tổng đài hỗ trợ: 0977322861</div>'+
          '<div class="legal-line">Mã số doanh nghiệp: 83271137688-001 do Cục cảnh sát QLHC về TTXH</div>'+
          '<div class="legal-line legal-addr">Địa chỉ: 1117/5 Võ Nguyên Giáp, khu phố Tăng Long 2, phường Tam Quan Nam, thị xã Hoài Nhơn, tỉnh Bình Định (Gia Lai mới)</div>'+
          '<div class="legal-copy">Được sở hữu độc quyền của hộ kinh doanh Nguyễn Thị Thuộc™</div>'+
        '</div>'+
        '<div class="inv-qr-wrap">'+
          assetImg('logo-footer.png','inv-foot-logo','')+
          '<img class="inv-qr" src="https://api.qrserver.com/v1/create-qr-code/?size=160x160&amp;margin=8&amp;data='+encodeURIComponent('https://zalo.me/s/1175503438081610646/')+'" alt="QR Mini App" width="72" height="72"/>'+
        '</div>'+
      '</div>'+
    '</div>';

}

function drawBarcodes(root){
  try{
    [].forEach.call(root.querySelectorAll('svg.inv-bc'),function(el){
      var code=String(el.getAttribute('data-code')||'').replace(/[^0-9A-Za-z_-]/g,'')||('ORD'+Date.now());
      if(window.JsBarcode){JsBarcode(el,code,{format:'CODE128',width:1.6,height:40,displayValue:false,margin:0,background:'transparent'})}
    });
  }catch(e){console.warn(e)}
}
var _curOrder=null;
function openOrderDetail(orderId){
  var o=allOrders.find(function(x){return x.id===orderId});
  if(!o)return;
  _curOrder=o;
  window._lastOrderMsg=buildOrderMessage(o);
  document.getElementById('invoiceBody').innerHTML=invoiceHTML(o);
  document.getElementById('orderDetailBox').classList.add('show');
  setTimeout(function(){drawBarcodes(document.getElementById('invoiceBody'))},40);
}

function closeOrderDetail(){document.getElementById('orderDetailBox').classList.remove('show')}
function copyOrderDetail(){var t=window._lastOrderMsg||'';if(!t)return;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(function(){alert('Đã copy mẫu tin nhắn!')})}else{var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);alert('Đã copy mẫu tin nhắn!')}}
function printInvoice(){window.print()}

async function loadLoyalty(){var pwd=getPwd();try{var custRes=await fetch('/api/admin/customers',{headers:{'x-admin-password':pwd}});var customers=await custRes.json();if(!Array.isArray(customers))customers=[];var counts={dong:0,bac:0,vang:0,kimcuong:0};customers.forEach(function(c){counts[tierOf(c.points).key]++});document.getElementById('tierCards').innerHTML=TIERS.map(function(t){return '<div class="kpi kpi-3"><div class="label">Hạng '+t.label+'</div><div class="value">'+(counts[t.key]||0)+'</div><div class="hint">khách</div></div>'}).join('')+'<div class="kpi kpi-2"><div class="label">Tổng hội viên</div><div class="value">'+customers.length+'</div></div>';document.getElementById('customersBody').innerHTML=customers.length?customers.slice(0,100).map(function(c){var t=tierOf(c.points);return '<tr><td>'+escapeHtml(c.phone)+'</td><td>'+escapeHtml(c.full_name||'—')+'</td><td><b>'+c.points+'</b></td><td><span class="tier-badge '+t.cls+'">'+t.label+'</span></td><td class="muted">'+(c.updated_at?new Date(c.updated_at).toLocaleString('vi-VN'):'—')+'</td></tr>'}).join(''):'<tr><td colspan="5" class="muted">Chưa có hội viên</td></tr>';var redRes=await fetch('/api/admin/redemptions',{headers:{'x-admin-password':pwd}});var redemptions=await redRes.json();if(!Array.isArray(redemptions))redemptions=[];document.getElementById('redemptionsBody').innerHTML=redemptions.length?redemptions.map(function(r){var badgeCls=r.status==='fulfilled'?'completed':'pending';var btn=r.status==='fulfilled'?'<span class="muted">Đã giao</span>':'<button type="button" class="pill-btn pill-ok" onclick="fulfillRedemption('+r.id+')">Đánh dấu đã giao</button>';return '<tr><td>'+escapeHtml(r.phone)+'</td><td>'+escapeHtml(r.gift_label)+'</td><td>'+r.points_cost+'</td><td><span class="badge '+badgeCls+'">'+(r.status==='fulfilled'?'Đã giao':'Chờ giao')+'</span></td><td class="muted">'+new Date(r.created_at).toLocaleString('vi-VN')+'</td><td>'+btn+'</td></tr>'}).join(''):'<tr><td colspan="6" class="muted">Chưa có lượt đổi quà</td></tr>'}catch(e){console.error(e)}}
async function fulfillRedemption(id){var pwd=getPwd();try{var res=await fetch('/api/admin/redemptions/'+id+'/fulfill',{method:'PATCH',headers:{'x-admin-password':pwd}});if(!res.ok){alert('Lỗi cập nhật');return}loadLoyalty()}catch(e){alert(e.message)}}
var selected={};
function selCount(){return Object.keys(selected).length}
function baseListNoStatus(){var q=(document.getElementById('q').value||'').trim().toLowerCase();return allOrders.filter(function(o){var ts=new Date(o.createdAt).getTime();if(fromTs!=null&&ts<fromTs)return false;if(toTs!=null&&ts>toTs)return false;if(q){var s=o.shippingInfo||{},items=(o.items||[]).map(function(i){return i.name||''}).join(' '),hay=[o.id,s.fullName,s.phone,s.address,o.note,o.cancelReason,items].join(' ').toLowerCase();if(hay.indexOf(q)===-1)return false}return true})}
function initials(name){var p=String(name||'').trim().split(' ').filter(Boolean);if(!p.length)return '?';return (p[p.length-1].charAt(0)||'?').toUpperCase()}
function setStatusTab(v){document.getElementById('statusFilter').value=v;applyFilters()}
function renderTabs(){
  var base=baseListNoStatus(),cur=document.getElementById('statusFilter').value;
  var c={'':base.length,pending:0,preparing:0,shipping:0,completed:0,cancelled:0};
  base.forEach(function(o){if(c[o.status]!=null)c[o.status]++});
  var defs=[['','Tất cả'],['pending','Chờ xác nhận'],['preparing','Đang chuẩn bị'],['shipping','Đang giao'],['completed','Đã giao'],['cancelled','Đã hủy']];
  document.getElementById('statusTabs').innerHTML=defs.map(function(d){return '<button type="button" class="tab'+(cur===d[0]?' on':'')+'" data-act="tab" data-st="'+d[0]+'">'+d[1]+'<span class="n">'+c[d[0]]+'</span></button>'}).join('');
}
function updateBulkBar(){
  var n=selCount();
  document.getElementById('bulkN').textContent=n;
  document.getElementById('bulkBar').classList.toggle('show',n>0);
  var list=filteredList(),all=document.getElementById('chkAll');
  if(all){var k=list.filter(function(o){return selected[o.id]}).length;all.checked=list.length>0&&k===list.length;all.indeterminate=k>0&&k<list.length}
}
function toggleSel(id,on){if(on)selected[id]=1;else delete selected[id];var tr=document.querySelector('tr[data-row="'+id+'"]');if(tr)tr.classList.toggle('sel',!!on);updateBulkBar()}
function toggleAllSel(on){filteredList().forEach(function(o){if(on)selected[o.id]=1;else delete selected[o.id]});applyFilters()}
function clearSel(){selected={};applyFilters()}
function applyFilters(){
  var list=filteredList();renderStats(list);renderTabs();
  var labelMap={today:'Hôm nay','7d':'7 ngày','30d':'30 ngày',all:'Tất cả',custom:'Tùy chọn'};
  document.getElementById('filterInfo').textContent=' · '+(labelMap[rangeMode]||'')+' · '+list.length+'/'+allOrders.length;
  var tbody=document.getElementById('tbody');
  if(!list.length){tbody.innerHTML='<tr><td colspan="7"><div class="empty"><div class="big">🗂️</div>Không có đơn trong bộ lọc</div></td></tr>';updateBulkBar();return}
  tbody.innerHTML=list.map(function(o){
    var s=o.shippingInfo||{},st=o.status||'pending',items=o.items||[],id=escapeHtml(o.id);
    var products=items.length?'<div class="products">'+items.map(function(i){return escapeHtml(i.name||'SP')+' ×'+(i.quantity||1)}).join('<br/>')+'</div>':'';
    var note=o.note?'<br/><div class="products note">📝 '+escapeHtml(o.note)+'</div>':'';
    var cancel=(st==='cancelled'&&o.cancelReason)?'<br/><div class="products bad">Hủy: '+escapeHtml(o.cancelReason)+'</div>':'';
    var d=o.createdAt?new Date(o.createdAt):null;
    var time=d?('<b style="font-weight:700">'+d.toLocaleTimeString('vi-VN')+'</b><div class="muted">'+d.toLocaleDateString('vi-VN')+'</div>'):'—';
    function pb(cls,stt,label){return '<button type="button" class="pill-btn '+cls+(st===stt?' cur':'')+'" data-act="status" data-id="'+id+'" data-st="'+stt+'">'+label+'</button>'}
    return '<tr data-row="'+id+'" class="'+(selected[o.id]?'sel':'')+'">'+
      '<td class="col-chk"><input type="checkbox" class="chk rowchk" data-id="'+id+'"'+(selected[o.id]?' checked':'')+'/></td>'+
      '<td><span class="order-id" data-act="view" data-id="'+id+'">'+id+'</span><div class="oid-sub">'+items.length+' sản phẩm</div></td>'+
      '<td>'+time+'</td>'+
      '<td><div class="cust"><div class="avatar">'+escapeHtml(initials(s.fullName))+'</div><div><div class="nm">'+escapeHtml(s.fullName||'—')+'</div><div class="ph">'+escapeHtml(s.phone||'')+'</div><div class="ad">'+escapeHtml(s.address||'')+'</div>'+products+note+cancel+'</div></div></td>'+
      '<td><div class="money">'+money(o.total)+'đ</div><span class="pm">'+escapeHtml(o.paymentMethod||'COD')+'</span></td>'+
      '<td><span class="badge '+st+'">'+(STATUS_LABEL[st]||st)+'</span></td>'+
      '<td><div class="row-btns">'+
        '<button type="button" class="pill-btn pill-view" data-act="view" data-id="'+id+'">🧾 Hoá đơn</button>'+
        '<button type="button" class="pill-btn pill-view" data-act="shot" data-id="'+id+'">📷 Ảnh</button>'+
        pb('pill-prep','preparing','📦 Chuẩn bị')+pb('pill-ship','shipping','🚚 Đang giao')+pb('pill-ok','completed','✅ Hoàn tất')+pb('pill-bad','cancelled','✕ Hủy')+
      '</div></td></tr>'}).join('');
  updateBulkBar();
  if(!document.getElementById('viewDash').classList.contains('hidden'))renderDash()
}

/* ====== Sự kiện (ủy quyền) ====== */
document.addEventListener('click',function(e){
  var t=e.target.closest?e.target.closest('[data-act]'):null;if(!t)return;
  var act=t.getAttribute('data-act'),id=t.getAttribute('data-id');
  if(act==='view')openOrderDetail(id);
  else if(act==='status')setStatus(id,t.getAttribute('data-st'));
  else if(act==='shot')shotOne(id);
  else if(act==='tab')setStatusTab(t.getAttribute('data-st'));
});
document.addEventListener('change',function(e){
  var t=e.target;
  if(t.classList&&t.classList.contains('rowchk'))toggleSel(t.getAttribute('data-id'),t.checked);
  else if(t.id==='chkAll')toggleAllSel(t.checked);
  else if(t.name==='capMode'){[].forEach.call(document.querySelectorAll('#capModal .opt'),function(l){l.classList.toggle('on',l.getAttribute('data-mode')===t.value)})}
});

/* ====== Chụp ảnh hoá đơn ====== */
function loadScript(src){return new Promise(function(res,rej){var el=document.createElement('script');el.src=src;el.onload=res;el.onerror=function(){rej(new Error('Không tải được thư viện: '+src))};document.head.appendChild(el)})}
async function ensureCapLibs(need){
  if(!window.html2canvas)await loadScript('https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js');
  if(need&&!window.JSZip)await loadScript('https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js');
}
function waitImages(root){
  var imgs=[].slice.call(root.querySelectorAll('img'));
  return Promise.all(imgs.map(function(im){
    if(im.complete&&im.naturalWidth)return 0;
    return new Promise(function(r){im.addEventListener('load',r);im.addEventListener('error',r);setTimeout(r,7000)});
  }));
}
function svgToImg(root){
  [].forEach.call(root.querySelectorAll('svg.inv-bc'),function(sv){
    try{
      var xml=new XMLSerializer().serializeToString(sv);
      var im=document.createElement('img');
      im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(xml);
      im.style.cssText='display:block;margin:0 auto;width:144px;height:28px';
      sv.parentNode.replaceChild(im,sv);
    }catch(e){console.warn(e)}
  });
}
async function captureOrder(o){
  var host=document.getElementById('capHost');
  var wrap=document.createElement('div');wrap.className='cap-card';
  wrap.innerHTML='<div class="invoice">'+invoiceHTML(o)+'</div>';
  host.appendChild(wrap);
  try{
    drawBarcodes(wrap);
    svgToImg(wrap);
    await waitImages(wrap);
    await new Promise(function(r){setTimeout(r,60)});
    return await html2canvas(wrap,{scale:2,useCORS:true,backgroundColor:'#ffffff',windowWidth:1100,logging:false});
  }finally{host.removeChild(wrap)}
}
function canvasBlob(c){return new Promise(function(res){c.toBlob(res,'image/png')})}
function downloadBlob(blob,name){var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;document.body.appendChild(a);a.click();document.body.removeChild(a);setTimeout(function(){URL.revokeObjectURL(a.href)},4000)}
function safeName(id){return String(id||'don').replace(/[^0-9A-Za-z_-]/g,'')}
async function shotOne(id){
  var o=allOrders.find(function(x){return x.id===id});if(!o)return;
  try{await ensureCapLibs(false);var c=await captureOrder(o);downloadBlob(await canvasBlob(c),'HoaDon_'+safeName(o.id)+'.png')}
  catch(e){alert('Không chụp được ảnh: '+e.message)}
}
async function saveCurrentImage(){if(_curOrder)shotOne(_curOrder.id)}
async function copyCurrentImage(){
  if(!_curOrder)return;
  try{
    await ensureCapLibs(false);
    var c=await captureOrder(_curOrder),b=await canvasBlob(c);
    if(navigator.clipboard&&window.ClipboardItem){await navigator.clipboard.write([new ClipboardItem({'image/png':b})]);alert('Đã copy ảnh hoá đơn — dán (Ctrl+V) vào Zalo / Messenger.')}
    else{downloadBlob(b,'HoaDon_'+safeName(_curOrder.id)+'.png');alert('Trình duyệt không hỗ trợ copy ảnh, đã tải ảnh về máy.')}
  }catch(e){alert('Không copy được ảnh: '+e.message)}
}
var _capList=[],_capBusy=false;
function openCapModal(useFilterIfNone){
  var ids=Object.keys(selected);
  var list=ids.length?allOrders.filter(function(o){return selected[o.id]}):(useFilterIfNone?filteredList():[]);
  if(!list.length){alert('Chưa có đơn nào để xuất.');return}
  _capList=list;
  document.getElementById('capSub').textContent=ids.length?('Sẽ chụp '+list.length+' đơn đã chọn.'):('Chưa chọn đơn nào — sẽ chụp toàn bộ '+list.length+' đơn đang lọc. (Tick chọn để chụp riêng một số đơn.)');
  document.getElementById('capBar').style.width='0';document.getElementById('capTxt').textContent='';
  document.getElementById('capGo').disabled=false;document.getElementById('capGo').textContent='Bắt đầu chụp';
  document.getElementById('capModal').classList.add('show');
}
function closeCapModal(){if(_capBusy&&!confirm('Đang chụp, bạn có chắc muốn dừng?'))return;_capBusy=false;document.getElementById('capModal').classList.remove('show')}
async function runCapture(){
  if(_capBusy)return;
  var mode=(document.querySelector('input[name=capMode]:checked')||{}).value||'zip';
  var list=_capList.slice(),n=list.length,bar=document.getElementById('capBar'),txt=document.getElementById('capTxt'),go=document.getElementById('capGo');
  _capBusy=true;go.disabled=true;go.textContent='Đang chụp...';bar.style.width='0';
  try{
    txt.textContent='Đang tải thư viện chụp ảnh...';
    await ensureCapLibs(mode==='zip');
    var canvases=[],zip=(mode==='zip')?new JSZip():null;
    for(var k=0;k<n;k++){
      if(!_capBusy)throw new Error('Đã dừng');
      txt.textContent='Đang chụp '+(k+1)+'/'+n+' · '+list[k].id;
      var c=await captureOrder(list[k]);
      if(mode==='zip'){var blob=await canvasBlob(c);zip.file('HoaDon_'+safeName(list[k].id)+'.png',blob)}
      else if(mode==='each'){downloadBlob(await canvasBlob(c),'HoaDon_'+safeName(list[k].id)+'.png');await new Promise(function(r){setTimeout(r,350)})}
      else canvases.push(c);
      bar.style.width=Math.round(((k+1)/n)*(mode==='zip'?92:100))+'%';
    }
    var stamp=new Date().toISOString().slice(0,10);
    if(mode==='zip'){
      txt.textContent='Đang nén file ZIP...';
      var zb=await zip.generateAsync({type:'blob'});
      downloadBlob(zb,'HoaDon_'+n+'don_'+stamp+'.zip');bar.style.width='100%';
    }else if(mode==='long'){
      txt.textContent='Đang ghép ảnh...';
      var MAXH=16000,gap=24,part=1,group=[],h=0;
      var flush=async function(){
        if(!group.length)return;
        var W=group[0].width,H=group.reduce(function(a,c){return a+c.height},0)+gap*(group.length-1);
        var cv=document.createElement('canvas');cv.width=W;cv.height=H;var cx=cv.getContext('2d');cx.fillStyle='#e9e5e2';cx.fillRect(0,0,W,H);
        var y=0;group.forEach(function(c){cx.drawImage(c,0,y);y+=c.height+gap});
        downloadBlob(await canvasBlob(cv),'HoaDon_ghep_'+stamp+'_phan'+part+'.png');part++;group=[];h=0;
        await new Promise(function(r){setTimeout(r,350)});
      };
      for(var j=0;j<canvases.length;j++){
        if(group.length&&h+canvases[j].height>MAXH)await flush();
        group.push(canvases[j]);h+=canvases[j].height+gap;
      }
      await flush();
    }
    txt.textContent='✅ Hoàn tất '+n+' hoá đơn.';go.textContent='Chụp lại';
  }catch(e){
    txt.textContent='⚠ '+(e.message||e);go.textContent='Thử lại';
  }finally{_capBusy=false;go.disabled=false}
}
function copySelectedMsgs(){
  var list=allOrders.filter(function(o){return selected[o.id]});if(!list.length)return;
  var nl=String.fromCharCode(10),sep=nl+nl+'──────────'+nl+nl;
  var t=list.map(buildOrderMessage).join(sep);
  function ok(){alert('Đã copy tin nhắn của '+list.length+' đơn!')}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(ok)}
  else{var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);ok()}
}
async function loadOrders(){try{var res=await fetch('/api/orders');allOrders=await res.json();if(!Array.isArray(allOrders))allOrders=[];document.getElementById('lastUpdated').textContent='Cập nhật '+new Date().toLocaleString('vi-VN')+' · '+allOrders.length+' đơn toàn hệ thống';applyFilters()}catch(e){alert('Không tải được đơn: '+e.message)}}
async function setStatus(orderId,status){var pwd=getPwd();if(!pwd){logout();return}try{var body={status:status};if(status==='cancelled')body.reason=prompt('Lý do hủy:','Hủy bởi admin')||'Hủy bởi admin';var res=await fetch('/api/orders/'+encodeURIComponent(orderId)+'/status',{method:'PATCH',headers:{'Content-Type':'application/json','x-admin-password':pwd},body:JSON.stringify(body)});var data=await res.json();if(!res.ok){alert(data.error||'Lỗi');if(res.status===401)logout();return}loadOrders()}catch(e){alert(e.message)}}
function exportCSV(){
  var list=filteredList();
  if(!list.length){alert('Không có dữ liệu');return}
  var rows=[['Mã','Thời gian','Khách','SĐT','Địa chỉ','SP','Tổng','Trạng thái','Ghi chú','Lý do hủy']];
  list.forEach(function(o){
    var s=o.shippingInfo||{};
    rows.push([o.id,o.createdAt||'',s.fullName||'',s.phone||'',s.address||'',(o.items||[]).map(function(i){return (i.name||'')+' x'+(i.quantity||1)}).join('; '),o.total||0,o.status||'',o.note||'',o.cancelReason||'']);
  });
  var nl=String.fromCharCode(10);
  var csv=rows.map(function(r){return r.map(function(c){return '"'+String(c).replace(/"/g,'""')+'"'}).join(',')}).join(nl);
  var a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([String.fromCharCode(0xFEFF)+csv],{type:'text/csv;charset=utf-8'}));
  a.download='thuoc-co-ba-orders.csv';
  a.click();
}
if(getPwd()===ADMIN_PASS){document.getElementById('loginBox').style.display='none';document.getElementById('app').style.display='grid';setRange('30d');loadOrders()}
</script>
</body>
</html>`;
}

app.get("/", (req, res) => {
  res.send("Thuộc Cô Ba Zalo API (PostgreSQL) đang chạy ổn định!");
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Server chạy cổng", PORT));
