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
    console.error("Lỗi initDB (sẽ thử lại sau 30 giây):", err.message);
    setTimeout(initDB, 30000);
  }
}
initDB();

// Giữ cho cơ sở dữ liệu (Neon) không bị lưu trữ/ngủ đông vì không hoạt động
if (pool) {
  setInterval(() => {
    pool.query("SELECT 1").catch((e) => console.error("keep-alive DB:", e.message));
  }, 6 * 60 * 60 * 1000);
}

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
  if (!pool) return res.status(503).json({ error: "Chưa cấu hình DATABASE_URL" });
  try {
    const result = await pool.query(
      "SELECT data FROM orders ORDER BY created_at DESC"
    );
    res.json(result.rows.map((r) => r.data));
  } catch (err) {
    console.error("GET /api/orders:", err.message);
    res.status(503).json({ error: "Không đọc được cơ sở dữ liệu" });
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
  if (!isAdminValue(password)) {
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
  if (!isAdminValue(req.headers["x-admin-password"])) {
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
  if (!isAdminValue(req.headers["x-admin-password"])) {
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
  if (!isAdminValue(req.headers["x-admin-password"])) {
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

app.post(["/api/zalo-notify", "/api/zalo-callback"], async (req, res) => {
  console.log("Zalo Notify nhận:", JSON.stringify((req.body && req.body.data) || {}).slice(0, 300));
  if (!pool) return res.json({ returnCode: 0, returnMessage: "No database" });
  try {
    const { data, mac } = req.body || {};
    if (!data || !mac)
      return res.json({ returnCode: 0, returnMessage: "Missing data or mac" });
    const { appId, orderId, method, extradata, resultCode } = data;
    const str = "appId=" + appId + "&orderId=" + orderId + "&method=" + method;
    if (CryptoJS.HmacSHA256(str, PRIVATE_KEY).toString() !== mac) {
      console.warn("Zalo Notify: sai mac, đơn Zalo", orderId);
      return res.json({ returnCode: 0, returnMessage: "Invalid mac" });
    }
    try {
      // extradata có thể là JSON thường hoặc chuỗi đã mã hoá URL (%7B%22orderId...)
      let extra = extradata;
      if (typeof extra === "string") {
        try {
          extra = JSON.parse(extra);
        } catch (e1) {
          try {
            extra = JSON.parse(decodeURIComponent(extra));
          } catch (e2) {
            extra = null;
          }
        }
      }
      const myOrderId = extra && extra.orderId;
      if (!myOrderId) console.warn("Zalo Notify: không đọc được extradata/orderId");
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
        } else {
          console.warn("Zalo Notify: không tìm thấy đơn", myOrderId);
        }
      }
    } catch (e) {
      console.error("zalo-notify lỗi xử lý:", e);
    }
    return res.json({ returnCode: 1, returnMessage: "Success" });
  } catch (err) {
    return res.json({ returnCode: 0, returnMessage: "Error" });
  }
});



// ===== Đăng nhập SSO (GitHub / Zalo OA) + token phiên =====
const nodeCrypto = require("crypto");
const SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || nodeCrypto.createHash("sha256").update("sess|" + PRIVATE_KEY + "|" + ADMIN_PASSWORD).digest("hex");
const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function signToken(payload) {
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(nodeCrypto.createHmac("sha256", SESSION_SECRET).update(body).digest());
  return "sso." + body + "." + sig;
}
function verifyToken(t) {
  try {
    const p = String(t || "").split(".");
    if (p.length !== 3 || p[0] !== "sso") return null;
    const want = nodeCrypto.createHmac("sha256", SESSION_SECRET).update(p[1]).digest();
    const got = Buffer.from(p[2].replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (got.length !== want.length || !nodeCrypto.timingSafeEqual(got, want)) return null;
    const data = JSON.parse(Buffer.from(p[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch (e) { return null; }
}
function isAdminValue(v) {
  if (!v) return false;
  v = String(v);
  if (v === ADMIN_PASSWORD) return true;
  return !!verifyToken(v);
}

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";
const ADMIN_GITHUB_EMAILS = (process.env.ADMIN_GITHUB_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const ADMIN_GITHUB_LOGINS = (process.env.ADMIN_GITHUB_LOGINS || "onghoangdacsan-dot").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const ZALO_OA_APP_ID = process.env.ZALO_OA_APP_ID || "";
const ZALO_OA_APP_SECRET = process.env.ZALO_OA_APP_SECRET || "";
const ZALO_OA_ID = process.env.ZALO_OA_ID || "";
const SSO_TTL = 12 * 60 * 60 * 1000;
const ssoStates = new Map();
function ssoNewState(extra) {
  const st = nodeCrypto.randomBytes(16).toString("hex");
  ssoStates.set(st, Object.assign({ t: Date.now() }, extra || {}));
  for (const [k, v] of ssoStates) if (Date.now() - v.t > 10 * 60 * 1000) ssoStates.delete(k);
  return st;
}
function ssoBase(req) {
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.get("host") || "";
  const b = process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : proto + "://" + host);
  return String(b).replace(/\/$/, "");
}
function ssoFail(res, msg) { res.redirect("/admin#sso_err=" + encodeURIComponent(msg)); }
function ssoDone(res, name, via) {
  const tok = signToken({ n: name, via: via, exp: Date.now() + SSO_TTL });
  res.redirect("/admin#sso=" + tok + "&n=" + encodeURIComponent(name));
}

app.get("/auth/providers", (req, res) => {
  res.json({
    github: !!(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET),
    zalo: !!(ZALO_OA_APP_ID && ZALO_OA_APP_SECRET),
  });
});

app.get("/auth/github", (req, res) => {
  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) return ssoFail(res, "Chưa cấu hình GitHub OAuth trên Railway (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET).");
  const st = ssoNewState();
  const url = "https://github.com/login/oauth/authorize?client_id=" + encodeURIComponent(GITHUB_CLIENT_ID) +
    "&redirect_uri=" + encodeURIComponent(ssoBase(req) + "/auth/github/callback") +
    "&scope=" + encodeURIComponent("read:user user:email") + "&state=" + st;
  res.redirect(url);
});

app.get("/auth/github/callback", async (req, res) => {
  try {
    const st = String(req.query.state || "");
    if (!ssoStates.has(st)) return ssoFail(res, "Phiên đăng nhập hết hạn, vui lòng thử lại.");
    ssoStates.delete(st);
    if (!req.query.code) return ssoFail(res, "GitHub từ chối đăng nhập.");
    const tr = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, client_secret: GITHUB_CLIENT_SECRET, code: req.query.code, redirect_uri: ssoBase(req) + "/auth/github/callback" }),
    });
    const tj = await tr.json();
    if (!tj.access_token) return ssoFail(res, "Không lấy được mã truy cập từ GitHub.");
    const hd = { Authorization: "Bearer " + tj.access_token, Accept: "application/vnd.github+json", "User-Agent": "admin-panel" };
    const u = await (await fetch("https://api.github.com/user", { headers: hd })).json();
    let emails = [];
    try { const er = await (await fetch("https://api.github.com/user/emails", { headers: hd })).json(); if (Array.isArray(er)) emails = er.filter((e) => e.verified).map((e) => String(e.email).toLowerCase()); } catch (e) {}
    const login = String(u.login || "").toLowerCase();
    const ok = ADMIN_GITHUB_LOGINS.includes(login) || emails.some((e) => ADMIN_GITHUB_EMAILS.includes(e));
    if (!ok) return ssoFail(res, "Tài khoản GitHub này không có quyền quản trị.");
    ssoDone(res, u.name || u.login || "GitHub Admin", "github");
  } catch (e) {
    console.error("github sso", e.message);
    ssoFail(res, "Lỗi đăng nhập GitHub.");
  }
});

app.get("/auth/zalo", (req, res) => {
  if (!ZALO_OA_APP_ID || !ZALO_OA_APP_SECRET) return ssoFail(res, "Chưa cấu hình Zalo OA (ZALO_OA_APP_ID / ZALO_OA_APP_SECRET) trên Railway.");
  const verifier = b64u(nodeCrypto.randomBytes(32));
  const challenge = b64u(nodeCrypto.createHash("sha256").update(verifier).digest());
  const st = ssoNewState({ verifier });
  const url = "https://oauth.zaloapp.com/v4/oa/permission?app_id=" + encodeURIComponent(ZALO_OA_APP_ID) +
    "&redirect_uri=" + encodeURIComponent(ssoBase(req) + "/auth/zalo/callback") +
    "&code_challenge=" + challenge + "&code_challenge_method=S256&state=" + st;
  res.redirect(url);
});

app.get("/auth/zalo/callback", async (req, res) => {
  try {
    const st = String(req.query.state || "");
    const rec = ssoStates.get(st);
    if (!rec) return ssoFail(res, "Phiên đăng nhập hết hạn, vui lòng thử lại.");
    ssoStates.delete(st);
    if (!req.query.code) return ssoFail(res, "Zalo từ chối đăng nhập.");
    const form = new URLSearchParams({ code: String(req.query.code), app_id: ZALO_OA_APP_ID, grant_type: "authorization_code", code_verifier: rec.verifier });
    const tr = await fetch("https://oauth.zaloapp.com/v4/oa/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", secret_key: ZALO_OA_APP_SECRET },
      body: form.toString(),
    });
    const tj = await tr.json();
    if (!tj.access_token) return ssoFail(res, "Không lấy được mã truy cập từ Zalo OA.");
    const oa = await (await fetch("https://openapi.zalo.me/v2.0/oa/getoa", { headers: { access_token: tj.access_token } })).json();
    const oaId = String((oa && oa.data && oa.data.oa_id) || "");
    if (!ZALO_OA_ID) return ssoFail(res, "Chưa đặt ZALO_OA_ID trên Railway để xác thực chủ OA.");
    if (oaId !== String(ZALO_OA_ID)) return ssoFail(res, "Official Account này không có quyền quản trị.");
    ssoDone(res, (oa.data && oa.data.name) || "Zalo OA", "zalo");
  } catch (e) {
    console.error("zalo sso", e.message);
    ssoFail(res, "Lỗi đăng nhập Zalo OA.");
  }
});

app.get("/api/status", async (req, res) => {
  let dbOk = false, dbMs = null;
  if (pool) {
    const t0 = Date.now();
    try { await pool.query("SELECT 1"); dbOk = true; dbMs = Date.now() - t0; } catch (e) {}
  }
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    dbOk, dbMs,
    node: process.version,
    time: new Date().toISOString(),
    miniAppId: ZALO_MINI_APP_ID,
    github: !!(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET),
    zaloOA: !!(ZALO_OA_APP_ID && ZALO_OA_APP_SECRET),
  });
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
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=Be+Vietnam+Pro:wght@400;500;600;700;800;900&display=swap" rel="stylesheet"/>
<script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>
<style>
/* ====================== ADMIN v7 — Dashboard sáng, chủ đạo CAM ====================== */
:root{
  --bg:#fff7f0;
  --surface:#ffffff;
  --surface2:#fff6ee;
  --line:#f0e0d2;
  --line2:#f6ebe0;
  --primary:#d9480f;
  --primary2:#ea580c;
  --primary-dark:#7c2d12;
  --orange:#f97316;
  --orange2:#fb923c;
  --soft:#ffe9d6;
  --gold:#f59e0b;
  --gold2:#fbbf24;
  --text:#2b1608;
  --muted:#8a6f5d;
  --ok:#15803d;--ok-bg:#e3f4e8;
  --warn:#b45309;--warn-bg:#fdf0d2;
  --info:#1d4ed8;--info-bg:#e4ecfd;
  --violet:#6d28d9;--violet-bg:#eee7fc;
  --bad:#b91c1c;--bad-bg:#fde7e7;
  --shadow:0 1px 2px rgba(124,45,18,.04),0 8px 28px -12px rgba(124,45,18,.14);
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;font-family:'Be Vietnam Pro',system-ui,sans-serif;color:var(--text);min-height:100vh;-webkit-font-smoothing:antialiased;font-size:14px;
  background:linear-gradient(180deg,#fff9f4 0%,#fdeee0 100%) fixed}
button,input,select{font:inherit;color:inherit}
button{cursor:pointer;border:none;border-radius:12px;padding:9px 14px;font-weight:700;background:none;transition:background .15s,color .15s,box-shadow .15s,transform .1s}
button:active{transform:scale(.97)}
button:disabled{opacity:.45;cursor:not-allowed}
svg.ic{width:20px;height:20px;flex-shrink:0}
.layout{display:grid;grid-template-columns:236px 1fr;min-height:100vh}

/* ---------- Sidebar (sáng) ---------- */
.sidebar{background:rgba(255,255,255,.72);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border-right:1px solid var(--line);padding:22px 14px 16px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column}
.brand{display:flex;gap:11px;align-items:center;padding:2px 8px 26px}
.brand-badge{width:40px;height:40px;border-radius:14px;flex-shrink:0;position:relative;background:linear-gradient(135deg,var(--orange2),var(--primary2));display:flex;align-items:center;justify-content:center;font-weight:900;color:#fff;font-size:14px;letter-spacing:.3px;box-shadow:0 6px 14px -4px rgba(234,88,12,.55)}
.brand-badge::after{content:'';position:absolute;right:-4px;bottom:-3px;width:16px;height:16px;border-radius:50%;background:var(--gold2);border:2px solid #fff}
.brand h1{font-size:17px;margin:0;color:var(--text);font-weight:800;line-height:1.05;letter-spacing:-.3px}
.brand span{font-size:10.5px;color:var(--muted);font-weight:600;letter-spacing:.4px}
.nav button{width:100%;text-align:left;color:#6b5240;margin-bottom:4px;padding:11px 14px;border-radius:14px;font-size:14px;font-weight:600;display:flex;align-items:center;gap:13px}
.nav button svg{color:#8a6f5d}
.nav button:hover{background:#fff1e6;color:var(--text)}
.nav button.on{background:var(--soft);color:var(--primary);font-weight:700;box-shadow:inset 0 0 0 1px rgba(234,88,12,.12)}
.nav button.on svg{color:var(--primary2)}
.nav-sep{height:1px;background:var(--line);margin:12px 8px}
.side-foot{margin-top:auto;padding:14px;border-radius:16px;background:linear-gradient(135deg,#ffedd9,#ffe0c2);color:#7c4a2a;font-size:11.5px;line-height:1.55}
.side-foot b{color:var(--primary);font-weight:800}

/* ---------- Main ---------- */
.main{padding:0 0 90px;min-width:0}
.topbar{display:flex;align-items:center;gap:14px;padding:14px 32px 6px}
.gsearch{position:relative;flex:1;max-width:640px}
.gsearch svg{position:absolute;left:14px;top:50%;transform:translateY(-50%);width:18px;height:18px;color:#a8896f}
.gsearch input{width:100%;padding:11px 16px 11px 42px;border-radius:14px;background:rgba(255,255,255,.85);border:1px solid var(--line);font-size:13.5px}
.tb-right{margin-left:auto;display:flex;align-items:center;gap:10px}
.icon-btn{position:relative;width:42px;height:42px;border-radius:50%;background:#fff;border:1px solid var(--line);display:inline-flex;align-items:center;justify-content:center;padding:0;color:#6b5240}
.icon-btn:hover{border-color:var(--orange2);color:var(--primary)}
.icon-btn .dot{position:absolute;top:-4px;right:-4px;min-width:16px;height:16px;border-radius:8px;background:var(--orange);color:#fff;font-size:10px;font-weight:800;display:none;align-items:center;justify-content:center;padding:0 4px;border:2px solid #fff;box-sizing:content-box}
.icon-btn .dot.show{display:inline-flex}
.me{display:flex;align-items:center;gap:8px;padding:3px 10px 3px 3px;border-radius:24px;background:#fff;border:1px solid var(--line)}
.me .av{width:34px;height:34px;border-radius:50%;background:linear-gradient(135deg,var(--orange2),var(--primary));color:#fff;font-weight:800;font-size:12px;display:flex;align-items:center;justify-content:center}
.me svg{width:15px;height:15px;color:var(--muted)}
.pagehead{display:flex;align-items:flex-end;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:14px 32px 4px}
.pagehead h1{margin:0;font-size:32px;font-weight:800;letter-spacing:-.8px;color:var(--text)}
.sub{color:var(--muted);font-size:12.5px;margin-top:4px;font-weight:500}
.ph-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.content{padding:16px 32px 0}

.btn-gold{background:linear-gradient(135deg,var(--orange2),var(--primary2));color:#fff;box-shadow:0 6px 16px -6px rgba(234,88,12,.6)}
.btn-gold:hover{box-shadow:0 8px 20px -6px rgba(234,88,12,.75)}
.btn-primary{background:linear-gradient(135deg,var(--primary2),#c2410c);color:#fff;box-shadow:0 6px 16px -6px rgba(194,65,12,.6)}
.btn-ghost{background:var(--surface);border:1px solid var(--line);color:var(--primary)}
.btn-ghost:hover{border-color:var(--orange2);background:#fff7f0}

/* ---------- Cards ---------- */
.card,.panel{background:var(--surface);border:1px solid rgba(240,224,210,.7);border-radius:22px;padding:22px 24px;box-shadow:var(--shadow);margin-bottom:0}
.panel{margin-bottom:18px}
.panel-title{font-size:15px;font-weight:800;margin:0;color:var(--text);display:flex;align-items:center;gap:8px}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:16px}
.card h3{margin:0;font-size:20px;font-weight:800;letter-spacing:-.4px}
.card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px}
.card-head p{margin:3px 0 0;color:var(--muted);font-size:12.5px}
.link{color:var(--primary);font-weight:700;font-size:13px;display:inline-flex;align-items:center;gap:6px;cursor:pointer;background:none;padding:0;white-space:nowrap}
.link:hover{text-decoration:underline}
.link svg{width:15px;height:15px}
.grid2{display:grid;grid-template-columns:1.5fr 1fr;gap:18px;margin-bottom:18px}
.grid3{display:grid;grid-template-columns:.85fr 1.5fr;gap:18px;margin-bottom:18px}
.full{margin-bottom:18px}

/* ---------- Hero ---------- */
.hero{background:radial-gradient(110% 100% at 100% 0%,#ffd5b3 0%,rgba(255,213,179,0) 58%),radial-gradient(70% 70% at 0% 100%,#ffe6d1 0%,rgba(255,230,209,0) 60%),#fffaf6}
.hero-top{display:flex;align-items:center;gap:14px}
.hero-ico{width:46px;height:46px;border-radius:14px;background:#ffe9d6;color:var(--primary2);display:flex;align-items:center;justify-content:center}
.hero-ico svg{width:24px;height:24px}
.hero .big{font-size:48px;font-weight:800;letter-spacing:-1.8px;margin:14px 0 2px;color:var(--text);line-height:1.1}
.hero .big small{font-size:26px;font-weight:700;margin-left:2px}
.hero-sub{color:var(--muted);font-size:14px}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 16px;align-items:center}
.pillx{display:inline-flex;align-items:center;gap:8px;background:rgba(255,236,218,.9);color:var(--text);font-weight:700;border-radius:999px;padding:7px 14px;font-size:13.5px}
.pillx svg{width:18px;height:18px;color:var(--primary2)}
.trend{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:700;padding:5px 10px;border-radius:20px;background:#f3ebe5;color:var(--muted)}
.trend.up{background:var(--ok-bg);color:var(--ok)}
.trend.down{background:var(--bad-bg);color:var(--bad)}
.minis{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:18px}
.mini{background:rgba(255,255,255,.7);border:1px solid var(--line2);border-radius:14px;padding:10px 12px}
.mini .l{font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:.4px}
.mini .v{font-size:16px;font-weight:800;margin-top:3px;white-space:nowrap}
.stepper{display:flex;margin:6px 0 20px}
.sp{flex:1;text-align:center;position:relative}
.sp::before{content:'';position:absolute;top:13px;right:50%;width:100%;height:3px;background:#f1d9c6;z-index:0}
.sp:first-child::before{display:none}
.sp.done::before,.sp.cur::before{background:var(--primary2)}
.sp .dot{position:relative;z-index:1;width:28px;height:28px;border-radius:50%;margin:0 auto;display:flex;align-items:center;justify-content:center;background:#fff;border:2.5px solid #e9cdb7;color:#fff}
.sp.done .dot{background:var(--primary2);border-color:var(--primary2)}
.sp.done .dot svg{width:15px;height:15px;stroke-width:3}
.sp.cur .dot{border-color:var(--primary2);border-width:4px;background:#fff}
.sp.cur .dot::after{content:'';width:8px;height:8px;border-radius:50%;background:var(--primary2)}
.sp .lb{margin-top:8px;font-size:13px;color:var(--muted);font-weight:600}
.sp.cur .lb{color:var(--text);font-weight:800}
.sp .ct{font-size:11.5px;color:var(--muted);font-weight:600}
.cta{width:100%;background:linear-gradient(135deg,var(--primary2),#b83a0a);color:#fff;font-size:16px;padding:15px;border-radius:14px;display:flex;align-items:center;justify-content:center;gap:10px;box-shadow:0 10px 22px -10px rgba(184,58,10,.8)}
.cta:hover{filter:brightness(1.06)}
.cta svg{width:18px;height:18px}

/* ---------- Calendar ---------- */
.cal-head{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.cal-head .hero-ico{width:42px;height:42px;border-radius:12px;background:#e7f6ee;color:#0f766e}
.cal-head .hero-ico{background:#ffe9d6;color:var(--primary2)}
.cal-head h3{font-size:18px;line-height:1.15;flex:1}
.cal-nav{display:flex;gap:4px}
.cal-nav button{width:30px;height:30px;padding:0;border-radius:9px;border:1px solid var(--line);background:#fff;display:inline-flex;align-items:center;justify-content:center;color:var(--muted)}
.cal-nav button:hover{border-color:var(--orange2);color:var(--primary)}
.cal-nav svg{width:15px;height:15px}
.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}
.cal .wd{text-align:center;font-size:12px;color:var(--muted);font-weight:600;padding-bottom:4px}
.cal .d{height:36px;border-radius:9px;font-size:13px;font-weight:600;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#7c2d12;padding:0;background:#fdeee0;transition:transform .1s}
.cal .d:hover{transform:scale(1.08)}
.cal .d.d1{background:#fed9b4}.cal .d.d2{background:#fdba74}.cal .d.d3{background:#f97316;color:#fff}.cal .d.d4{background:#c2410c;color:#fff}
.cal .d.today{box-shadow:0 0 0 2px #fff,0 0 0 4px var(--primary2)}
.cal .d.blank{background:none;cursor:default;pointer-events:none}
.cal-legend{display:flex;align-items:center;gap:10px;font-size:11.5px;color:var(--muted);margin:14px 0 12px}
.cal-legend i{flex:1;height:8px;border-radius:5px;background:linear-gradient(90deg,#fdeee0,#fdba74,#c2410c)}
.cal-today{background:#fff3e8;border-radius:12px;text-align:center;padding:11px;font-weight:700;font-size:13.5px}

/* ---------- Strip ---------- */
.strip{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:14px}
.sitem{display:flex;gap:11px;align-items:center;cursor:pointer;min-width:0;padding:6px;border-radius:14px}
.sitem:hover{background:#fff6ee}
.sitem .m{min-width:0}
.sitem .n{font-weight:800;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sitem .p{font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:5px}
.cst{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:700;padding:3px 9px;border-radius:8px;white-space:nowrap}
.cst.pending{background:var(--warn-bg);color:var(--warn)}.cst.preparing{background:var(--info-bg);color:var(--info)}
.cst.shipping{background:var(--violet-bg);color:var(--violet)}.cst.completed{background:var(--ok-bg);color:var(--ok)}.cst.cancelled{background:var(--bad-bg);color:var(--bad)}
.avatar{width:42px;height:42px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:15px;color:#fff;box-shadow:0 0 0 2px #fff,0 2px 8px rgba(124,45,18,.18)}
.avatar.sm{width:34px;height:34px;font-size:13px}

/* ---------- Bars ---------- */
.bigcount{display:flex;align-items:baseline;gap:8px;margin:2px 0 14px}
.bigcount b{font-size:42px;font-weight:800;letter-spacing:-1.5px}
.bigcount span{color:var(--muted);font-size:13px}
.hb{display:grid;grid-template-columns:minmax(80px,140px) 1fr 40px;gap:12px;align-items:center;margin-bottom:11px}
.hb .nm{font-size:13.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hb .tr{height:10px;border-radius:6px;background:#fbeadc;overflow:hidden}
.hb .tr i{display:block;height:100%;border-radius:6px;background:linear-gradient(90deg,#fdba74,var(--primary2))}
.hb .vl{text-align:right;font-weight:700;font-size:13.5px}

/* ---------- Kanban ---------- */
.kan{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.kcol{border-radius:16px;padding:8px;background:#fdf1e6}
.kcol.c1{background:#fdf0cf}.kcol.c2{background:#e6eefc}.kcol.c3{background:#f1eafc}
.kh{display:flex;justify-content:space-between;align-items:center;padding:6px 8px 10px;font-weight:800;font-size:14px}
.kh .n{min-width:26px;height:24px;border-radius:12px;background:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:12px;padding:0 8px}
.kcard{display:flex;gap:10px;align-items:center;background:#fff;border-radius:13px;padding:9px 10px;margin-bottom:8px;box-shadow:0 1px 3px rgba(124,45,18,.07);cursor:pointer;position:relative}
.kcard:hover{box-shadow:0 4px 14px -4px rgba(124,45,18,.25)}
.kcard .m{min-width:0;flex:1}
.kcard .kn{font-weight:800;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kcard .kp{font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kcard .adv{width:28px;height:28px;border-radius:9px;padding:0;background:var(--soft);color:var(--primary);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}
.kcard .adv:hover{background:var(--primary2);color:#fff}
.kcard .adv svg{width:15px;height:15px}
.kmore{text-align:center;font-size:12px;color:var(--muted);padding:4px 0 6px;font-weight:600}
.kempty{text-align:center;color:var(--muted);font-size:12px;padding:18px 6px}

/* ---------- Filters / table ---------- */
.seg{display:inline-flex;background:rgba(255,255,255,.8);border:1px solid var(--line);border-radius:14px;padding:3px;gap:2px}
.chip{background:transparent;border:none;color:var(--muted);border-radius:11px;padding:7px 14px;font-size:12.5px;font-weight:700}
.chip:hover{color:var(--primary)}
.chip.on{background:linear-gradient(135deg,var(--orange2),var(--primary2));color:#fff;box-shadow:0 4px 10px -4px rgba(234,88,12,.7)}
input,select{background:#fff;border:1px solid var(--line);color:var(--text);border-radius:12px;padding:9px 12px;outline:none;transition:border-color .15s,box-shadow .15s}
input:focus,select:focus{border-color:var(--orange2);box-shadow:0 0 0 3px rgba(249,115,22,.15)}
select{padding-right:30px}
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.sbox{position:relative}
.sbox svg{position:absolute;left:12px;top:50%;transform:translateY(-50%);width:16px;height:16px;color:#a8896f}
.sbox input{padding-left:36px;min-width:240px;border-radius:14px}
.tbl-wrap{overflow-x:auto;margin:0 -8px;padding:0 8px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;color:var(--primary);font-weight:700;padding:10px 8px;border-bottom:2px solid var(--line);font-size:11px;text-transform:uppercase;letter-spacing:.4px}
td{padding:12px 8px;border-bottom:1px solid #f3e6e3;vertical-align:top}
tbody tr:hover{background:#fdf6f5}
.tbl-wrap table{border-collapse:separate;border-spacing:0}
.tbl-wrap th{color:var(--muted);padding:11px 12px;border-bottom:none;letter-spacing:.5px;background:#fff3e8;white-space:nowrap;font-size:12px;text-transform:none;font-weight:700}
.tbl-wrap th:first-child{border-radius:12px 0 0 12px}.tbl-wrap th:last-child{border-radius:0 12px 12px 0}
.tbl-wrap td{padding:13px 12px;border-bottom:1px solid var(--line2);vertical-align:middle}
.tbl-wrap tbody tr{transition:background .12s}
.tbl-wrap tbody tr:hover{background:#fffaf5}
.tbl-wrap tbody tr.sel{background:#fff1e4}
.tbl-wrap tbody tr:last-child td{border-bottom:none}
.chk{width:18px;height:18px;accent-color:var(--primary2);cursor:pointer;margin:0;padding:0}
.col-chk{width:34px}
.emp{display:flex;gap:12px;align-items:center;min-width:200px}
.emp .nm{font-weight:800;line-height:1.25;cursor:pointer}
.emp .nm:hover{color:var(--primary)}
.emp .id{font-size:11.5px;color:var(--muted);margin-top:1px;font-weight:500}
.emp .id u{text-decoration:none;color:var(--primary);cursor:pointer;font-weight:700}
.td-prod{min-width:200px;max-width:300px;line-height:1.35}
.td-prod .tag{display:inline-block;margin-top:5px;font-size:11px;padding:3px 8px;border-radius:8px;background:#fff6dc;color:#8a5a00}
.td-prod .tag.bad{background:var(--bad-bg);color:var(--bad)}
.td-loc{display:flex;gap:7px;align-items:flex-start;max-width:250px;color:#4b3626;line-height:1.35}
.td-loc svg{width:16px;height:16px;color:var(--orange);margin-top:1px}
.td-loc span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.money{font-weight:800;font-size:14px;white-space:nowrap}
.pm{display:block;margin-top:3px;font-size:10.5px;font-weight:700;color:var(--muted)}
.badge{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;white-space:nowrap}
.badge::before{content:'';width:7px;height:7px;border-radius:50%;background:currentColor}
.pending{background:var(--warn-bg);color:var(--warn)}.preparing{background:var(--info-bg);color:var(--info)}
.shipping{background:var(--violet-bg);color:var(--violet)}.completed{background:var(--ok-bg);color:var(--ok)}.cancelled{background:var(--bad-bg);color:var(--bad)}
.dots{width:34px;height:34px;padding:0;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;color:#8a6f5d}
.dots:hover{background:var(--soft);color:var(--primary)}
.pill-btn{font-size:11.5px;padding:6px 10px;border-radius:8px;font-weight:700;display:inline-flex;align-items:center;gap:4px;border:1px solid transparent;white-space:nowrap}
.pill-ok{background:var(--ok-bg);color:var(--ok)}.pill-ok:hover{background:var(--ok);color:#fff}
.muted{color:var(--muted);font-size:12px}
.empty{text-align:center;padding:48px 10px;color:var(--muted)}
.empty .big{font-size:34px;margin-bottom:6px}
.morebar{text-align:center;padding:16px 0 4px}
#rowMenu{position:fixed;z-index:9000;min-width:200px;background:#fff;border:1px solid var(--line);border-radius:14px;padding:6px;box-shadow:0 18px 40px -10px rgba(124,45,18,.35)}
#rowMenu button{display:flex;width:100%;text-align:left;align-items:center;gap:10px;padding:9px 12px;border-radius:9px;font-size:13px;font-weight:600;color:var(--text)}
#rowMenu button:hover{background:#fff1e4;color:var(--primary)}
#rowMenu button.cur{opacity:.4;pointer-events:none}
#rowMenu button.danger{color:var(--bad)}#rowMenu button.danger:hover{background:var(--bad-bg);color:var(--bad)}
#rowMenu hr{border:none;border-top:1px solid var(--line2);margin:5px 4px}

/* loyalty tiers (dùng lại .kpi) */
.kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:14px}
.kpi{position:relative;background:#fff6ee;border:1px solid var(--line);border-radius:16px;padding:16px}
.kpi .label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:var(--muted)}
.kpi .value{font-size:24px;font-weight:800;margin-top:8px;letter-spacing:-.3px}
.kpi .hint{font-size:11.5px;color:var(--muted);margin-top:4px}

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


/* ---------- v8 bổ sung ---------- */
.brand-badge.has-logo{background:#fff;box-shadow:0 4px 14px -4px rgba(124,45,18,.35);border:1px solid var(--line);overflow:visible}
.brand-badge.has-logo::after{display:none}
.brand-badge img{width:100%;height:100%;border-radius:13px;object-fit:contain;display:block}
.side-card{margin-top:14px;padding:14px 16px;border-radius:18px;background:#fff;border:1px solid var(--line);box-shadow:var(--shadow)}
.side-card .sc-t{font-size:11px;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:var(--primary);margin-bottom:8px;display:flex;align-items:center;gap:6px}
.side-card .sc-t::before{content:'';width:7px;height:7px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.2)}
.side-card .sc-r{display:flex;justify-content:space-between;align-items:baseline;font-size:12.5px;color:var(--muted);padding:5px 0;border-bottom:1px dashed var(--line2)}
.side-card .sc-r:last-child{border-bottom:none}
.side-card .sc-r b{color:var(--text);font-size:14px;font-weight:800}
.side-card .sc-r b.warn{color:var(--primary2)}
.side-art{margin-top:auto;padding:10px 6px 6px;display:flex;justify-content:center}
.side-art img{width:100%;max-width:190px;height:auto;filter:drop-shadow(0 14px 14px rgba(124,45,18,.25))}
.side-foot{margin-top:10px}
th.sortable{cursor:pointer;user-select:none}
th.sortable:hover{color:var(--primary)}
th.sortable i{font-style:normal;font-size:10px;color:var(--primary2)}
#spChip{margin-bottom:12px}
.spchip{display:inline-flex;align-items:center;gap:10px;background:#fff1e4;border:1px solid #fdd0a8;color:var(--primary);border-radius:12px;padding:8px 8px 8px 14px;font-weight:700;font-size:13px}
.spchip button{background:#fff;border-radius:8px;padding:4px 10px;font-size:12px;color:var(--primary)}
#toast{position:fixed;top:18px;right:18px;z-index:12000;background:#2b1608;color:#fff;border-radius:14px;padding:12px 18px;font-weight:700;font-size:13.5px;box-shadow:0 14px 34px -8px rgba(0,0,0,.45);opacity:0;transform:translateY(-12px);pointer-events:none;transition:all .25s}
#toast.show{opacity:1;transform:none}
.hero{position:relative;overflow:hidden}
.hero-chart{margin:2px 0 14px;background:rgba(255,255,255,.65);border:1px solid var(--line2);border-radius:16px;padding:12px 14px 8px}
.hc-title{display:flex;justify-content:space-between;align-items:baseline;font-size:12px;color:var(--muted);font-weight:700;margin-bottom:4px}
.hc-title b{color:var(--primary);font-size:12px}
.hero-chart svg{width:100%;height:96px;display:block;overflow:visible}
.hc-axis{display:flex;justify-content:space-between;font-size:10.5px;color:var(--muted);margin-top:2px}
@media(min-width:1900px){.hero-chart{position:absolute;right:30px;top:30px;width:40%;max-width:720px;margin:0}.hero-chart svg{height:120px}}
.alerts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
.al{border-radius:16px;padding:14px 16px;cursor:pointer;border:1px solid var(--line2);background:#fffaf5;transition:transform .12s,box-shadow .12s;display:flex;gap:14px;align-items:center;text-align:left;font-weight:500}
.al:hover{transform:translateY(-2px);box-shadow:0 10px 22px -12px rgba(124,45,18,.35)}
.al .n{font-size:32px;font-weight:800;letter-spacing:-1px;min-width:46px}
.al .t{font-size:13px;font-weight:700;color:var(--text);line-height:1.3}
.al .s{font-size:11.5px;color:var(--muted);margin-top:2px;font-weight:500}
.al.hot{background:#fff1e4;border-color:#fdc9a0}.al.hot .n{color:var(--primary2)}
.al.red{background:#fdecec;border-color:#f6c4c4}.al.red .n{color:var(--bad)}
.al.ok{background:#eaf7ee;border-color:#c5e8d0}.al.ok .n{color:var(--ok)}
.grid4{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;margin-bottom:18px}
.donut-wrap{display:flex;gap:18px;align-items:center;flex-wrap:wrap}
.donut{position:relative;width:150px;height:150px;flex-shrink:0}
.donut svg{width:150px;height:150px}
.donut .mid{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center}
.donut .mid b{font-size:26px;font-weight:800;letter-spacing:-.8px;line-height:1}
.donut .mid span{font-size:11px;color:var(--muted);margin-top:3px}
.lg{flex:1;min-width:150px}
.lg div{display:flex;align-items:center;gap:8px;font-size:13px;padding:4px 0}
.lg i{width:10px;height:10px;border-radius:3px;flex-shrink:0}
.lg span{flex:1}.lg b{font-weight:800}.lg em{font-style:normal;color:var(--muted);font-size:11.5px;width:42px;text-align:right}
.vip{display:flex;align-items:center;gap:12px;padding:8px 0;border-bottom:1px dashed var(--line2)}
.vip:last-child{border-bottom:none}
.vip .m{flex:1;min-width:0}
.vip .n{font-weight:800;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.vip .p{font-size:11.5px;color:var(--muted)}
.vip .v{font-weight:800;font-size:13.5px;white-space:nowrap}
.vip .rk{width:22px;font-weight:800;color:var(--primary2);font-size:14px;text-align:center}
.msum{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:0 0 12px}
.msum div{background:#fff6ee;border-radius:12px;padding:8px 10px}
.msum span{display:block;font-size:10.5px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:.3px}
.msum b{font-size:14px;font-weight:800}
#ovCal{display:flex;flex-direction:column}
#ovCal .cal-today{margin-top:auto}
@media(min-width:1200px){.cal .d{height:46px;font-size:14px}}
@media(max-width:1200px){.grid4{grid-template-columns:1fr}.alerts{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:640px){.alerts{grid-template-columns:1fr}}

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


@media(max-width:1200px){.grid2,.grid3{grid-template-columns:1fr}.strip{grid-template-columns:repeat(3,minmax(0,1fr))}.kpis{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media(max-width:980px){
  .layout{grid-template-columns:1fr}
  .sidebar{position:fixed;left:0;right:0;bottom:0;top:auto;height:62px;z-index:400;flex-direction:row;padding:6px 8px;border-right:none;border-top:1px solid var(--line);background:rgba(255,255,255,.95)}
  .brand,.side-foot,.nav-sep{display:none}
  .nav{display:flex;width:100%;gap:2px;justify-content:space-around}
  .nav button{flex-direction:column;gap:2px;font-size:10px;padding:6px 4px;margin:0;text-align:center;justify-content:center;align-items:center}
  .main{padding-bottom:100px}
  .topbar,.pagehead,.content{padding-left:16px;padding-right:16px}
  .pagehead h1{font-size:26px}
  #bulkBar{bottom:78px}
}
@media(max-width:640px){.strip{grid-template-columns:repeat(2,minmax(0,1fr))}.kan{grid-template-columns:1fr}.hero .big{font-size:38px}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.me span{display:none}.minis{grid-template-columns:1fr 1fr 1fr}}


/* ====================== LOGIN v9 ====================== */
#loginBox{max-width:none;margin:0;padding:0;border:none;border-radius:0;box-shadow:none;background:linear-gradient(135deg,#fff9f4 0%,#ffeadb 52%,#ffd7b8 100%);
  position:relative;min-height:100vh;display:grid;grid-template-columns:1.12fr .88fr;overflow:hidden;font-family:'Inter','Be Vietnam Pro',system-ui,sans-serif;color:#1c1209}
.lg-blob{position:absolute;border-radius:50%;pointer-events:none;filter:blur(2px)}
.lg-blob.b1{width:380px;height:380px;left:-110px;top:70px;background:radial-gradient(circle,rgba(255,255,255,.85),rgba(255,255,255,.25) 70%)}
.lg-blob.b2{width:340px;height:340px;left:34%;bottom:-130px;background:radial-gradient(circle,rgba(255,255,255,.75),rgba(255,255,255,.1) 72%)}
.lg-blob.b3{width:520px;height:520px;right:-180px;top:-160px;background:radial-gradient(circle,rgba(251,146,60,.38),rgba(251,146,60,0) 70%)}
.lg-sys{position:absolute;top:26px;right:34px;z-index:5;display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.85);border:1px solid #f4d8c0;border-radius:999px;padding:7px 14px;font-size:12px;font-weight:600;color:#6b4a30;backdrop-filter:blur(6px)}
.lg-sys i{width:8px;height:8px;border-radius:50%;background:#22c55e;box-shadow:0 0 0 3px rgba(34,197,94,.22)}
.lg-left{position:relative;z-index:2;padding:30px 56px 26px 60px;display:flex;flex-direction:column;justify-content:space-between;min-height:100vh}
.lg-brand{display:flex;align-items:center;gap:12px}
.lg-logo{width:44px;height:44px;border-radius:13px;background:linear-gradient(135deg,#fb923c,#ea580c);color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 10px 22px -8px rgba(234,88,12,.7);flex-shrink:0;overflow:hidden}
.lg-logo svg{width:22px;height:22px}
.lg-logo img{width:100%;height:100%;object-fit:contain;background:#fff;display:block}
.lg-logo.big{width:62px;height:62px;border-radius:18px;margin:0 auto 14px}
.lg-logo.big svg{width:30px;height:30px}
.lg-brand b{display:block;font-size:16px;font-weight:800;letter-spacing:-.02em;line-height:1.1}
.lg-brand span{font-size:11px;color:#8a6f5d;font-weight:500}
.lg-hero{max-width:640px;padding:30px 0}
.lg-pill{display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.8);border:1px solid #f6d6bd;border-radius:999px;padding:6px 14px;font-size:12px;font-weight:600;color:#c2410c;margin-bottom:26px}
.lg-pill svg{width:14px;height:14px}
.lg-hero h2{all:unset;display:block;font-size:clamp(38px,4.6vw,66px);font-weight:800;letter-spacing:-.045em;line-height:1.04;color:#14100b}
.lg-hero h2 em{font-style:normal;color:#f26a1b;display:block}
.lg-hero p{display:block;margin-top:22px;max-width:520px;font-size:15.5px;line-height:1.65;color:#6f5a49;font-weight:400}
.lg-feats{display:flex;gap:14px;margin-top:34px;flex-wrap:wrap}
.lg-feats div{width:150px;background:rgba(255,255,255,.78);border:1px solid rgba(250,224,204,.9);border-radius:16px;padding:14px 14px 15px;font-size:12.5px;font-weight:600;line-height:1.4;color:#3a2a1c;box-shadow:0 10px 28px -16px rgba(124,45,18,.35);backdrop-filter:blur(6px)}
.lg-feats span{display:flex;width:32px;height:32px;border-radius:10px;background:#fff1e4;color:#ea580c;align-items:center;justify-content:center;margin-bottom:12px}
.lg-feats svg{width:18px;height:18px}
.lg-foot{font-size:12px;color:#9a8270}
.lg-right{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:70px 40px 30px}
.lg-card-wrap{position:relative;width:100%;max-width:450px}
.lg-tilt{position:absolute;right:-26px;top:-34px;width:96px;height:96px;border-radius:26px;background:linear-gradient(135deg,#fdba74,#f97316);transform:rotate(12deg);opacity:.85;box-shadow:0 18px 36px -12px rgba(249,115,22,.55)}
.lg-card{position:relative;background:rgba(255,255,255,.88);border:1px solid rgba(255,255,255,.95);border-radius:28px;padding:34px 34px 24px;box-shadow:0 40px 80px -30px rgba(154,52,18,.45),0 2px 0 rgba(255,255,255,.9) inset;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.lg-card h3{all:unset;display:block;text-align:center;font-size:21px;font-weight:800;letter-spacing:-.03em}
.lg-sub{display:block;text-align:center;font-size:12.5px;color:#8a7260;margin:6px 0 26px;font-weight:500}
.lg-card label{display:block;font-size:12.5px;font-weight:700;color:#2b1c10;margin:0 0 7px}
.lg-field{position:relative;margin-bottom:16px}
.lg-field>svg{position:absolute;left:15px;top:50%;transform:translateY(-50%);width:18px;height:18px;color:#b8a08c;pointer-events:none}
#loginBox .lg-field input{width:100%;margin:0;padding:14px 46px 14px 44px;border-radius:14px;background:#fff6ee;border:1.5px solid transparent;font-size:14px;font-family:inherit;color:#1c1209;outline:none;transition:all .15s}
#loginBox .lg-field input::placeholder{color:#b5a291}
#loginBox .lg-field input:focus{background:#fff;border-color:#fb923c;box-shadow:0 0 0 4px rgba(249,115,22,.14)}
.lg-eye{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:38px;height:38px;padding:0;border-radius:10px;background:none;color:#a98f7a;display:flex;align-items:center;justify-content:center}
.lg-eye:hover{background:#ffeedd;color:#ea580c}
.lg-eye svg{width:19px;height:19px}
.lg-row{display:flex;justify-content:space-between;align-items:center;margin:2px 0 20px}
.lg-chk{display:inline-flex!important;align-items:center;gap:9px;font-size:12.5px!important;font-weight:500!important;color:#5c4636!important;margin:0!important;cursor:pointer}
.lg-chk input{position:absolute;opacity:0;width:0;height:0}
.lg-chk i{width:18px;height:18px;border-radius:5px;border:1.5px solid #e2c9b2;background:#fff;display:inline-flex;align-items:center;justify-content:center;color:transparent;transition:all .12s}
.lg-chk i svg{width:12px;height:12px;stroke-width:3.4}
.lg-chk input:checked+i{background:#f97316;border-color:#f97316;color:#fff}
.lg-row a{font-size:12.5px;font-weight:700;color:#ea580c;text-decoration:none}
.lg-row a:hover{text-decoration:underline}
.lg-btn{width:100%;display:flex;align-items:center;justify-content:center;gap:10px;padding:15px;border-radius:14px;background:linear-gradient(135deg,#fb923c,#ea580c);color:#fff;font-size:15px;font-weight:700;font-family:inherit;box-shadow:0 16px 30px -12px rgba(234,88,12,.75)}
.lg-btn:hover{filter:brightness(1.05);box-shadow:0 18px 34px -12px rgba(234,88,12,.9)}
.lg-btn svg{width:18px;height:18px}
.lg-card .err{text-align:center;min-height:18px;margin-top:10px;font-size:12.5px;font-weight:600}
.lg-badges{display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:14px}
.lg-badges span{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:600;color:#7a6350;background:#fff6ee;border:1px solid #f6e3d2;border-radius:999px;padding:5px 11px}
.lg-badges svg{width:12px;height:12px;color:#ea580c}
.lg-terms{text-align:center;font-size:11.5px;color:#9a8270;margin-top:22px;line-height:1.5;padding:0 14px}
.lg-power{position:absolute;right:34px;bottom:24px;font-size:11.5px;color:#9a8270}
@media(max-width:960px){
  #loginBox{grid-template-columns:1fr}
  .lg-left{min-height:0;padding:22px 24px 4px}
  .lg-hero{padding:18px 0 0}.lg-hero p,.lg-feats,.lg-foot{display:none}
  .lg-hero h2{font-size:34px}.lg-pill{margin-bottom:14px}
  .lg-right{padding:26px 18px 50px}
  .lg-sys{top:auto;bottom:16px;right:16px;font-size:11px}.lg-power{display:none}
  .lg-tilt{display:none}
}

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
  padding:6px 4px;border-bottom:2px solid #0d2b4e;font-size:11px;
  letter-spacing:.2px;text-transform:uppercase;white-space:nowrap;overflow:hidden;
}
.inv-table th.col-stt{width:30px;text-align:center}
.inv-table th.col-qty{width:44px;text-align:center}
.inv-table th.col-unit{width:82px;text-align:right}
.inv-table th.col-price{width:92px;text-align:right}
.inv-table td{
  padding:7px 4px;border-bottom:1px solid #e2e8f0;color:#1e293b;
  vertical-align:top;
}
.inv-table td.col-stt{text-align:center;color:#94a3b8;font-weight:600}
.inv-table td.col-qty{text-align:center;font-weight:700}
.inv-table td.col-unit{text-align:right;color:#475569;font-variant-numeric:tabular-nums}
.inv-table td.col-price{text-align:right;font-weight:800;font-variant-numeric:tabular-nums}
.inv-table td.col-name{word-break:break-word;line-height:1.35;font-weight:600}
.inv-table td.col-name small{display:block;margin-top:2px;font-size:10.5px;color:#64748b;font-weight:500}
.inv-words{margin:6px 0 2px;font-size:11px;color:#475569;font-style:italic;line-height:1.4}
.inv-words b{color:#0d2b4e;font-style:normal}
.inv-thanks-wrap{padding:6px 16px 12px}
.inv-thanks{padding:9px 12px;border-radius:10px;background:#fff7ed;border:1px solid #fed7aa;border-left:4px solid #f97316;font-size:11px;color:#7c2d12;line-height:1.5;text-align:center}
.inv-pay .pill{display:inline-block;padding:1px 8px;border-radius:999px;background:#e0f2fe;color:#075985;font-weight:700;font-size:10.5px}
.inv-sums{
  margin-left:auto;width:330px;font-size:12px;margin-top:2px;
}
.inv-sums .row{
  display:grid;grid-template-columns:1fr 92px;
  gap:4px;padding:2px 0;color:#475569;align-items:center;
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
  gap:8px;flex-wrap:nowrap;margin:0 auto 12px;max-width:100%;
}
.inv-legal .certs img{
  box-sizing:border-box;flex:0 0 auto;
  width:84px;height:44px;
  object-fit:contain;display:block;
  padding:7px 12px;
  background:linear-gradient(180deg,#ffffff 0%,#f1f5fa 100%);
  border:1.5px solid rgba(255,255,255,.95);
  border-radius:999px;
  box-shadow:0 0 0 1.5px rgba(212,175,55,.75),0 5px 12px rgba(0,0,0,.35),inset 0 -2px 4px rgba(15,40,80,.08);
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
  white-space:normal;
  font-size:9.5px;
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
@media print{.sidebar,.topbar,.pagehead,#bulkBar,#capModal,.cap-host,#rowMenu{display:none!important}}

/* v10 */
.brand-badge.has-logo{border-radius:50%;padding:0;overflow:hidden;background:#fff;border:2px solid #fff;box-shadow:0 0 0 1.5px #fdba74,0 6px 14px -4px rgba(124,45,18,.4)}
.brand-badge img{border-radius:50%;object-fit:cover;transform:scale(1.18)}
.lg-logo.has-img{background:#fff;border-radius:50%;padding:0;overflow:hidden;border:3px solid #fff;box-shadow:0 0 0 2px #fdba74,0 12px 24px -8px rgba(124,45,18,.45)}
.lg-logo.has-img img{border-radius:50%;object-fit:cover;transform:scale(1.18)}
.lg-or{display:flex;align-items:center;gap:10px;margin:16px 0 12px;color:#a8917d;font-size:12px}
.lg-or::before,.lg-or::after{content:'';flex:1;height:1px;background:#f0dccb}
.lg-sso{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.lg-sso button{display:flex;align-items:center;justify-content:center;gap:8px;padding:11px 8px;border-radius:12px;border:1.5px solid #f0dccb;background:#fff;font:600 13px inherit;font-family:inherit;color:#3b2a1c;cursor:pointer;transition:all .15s}
.lg-sso button:hover{border-color:#fb923c;background:#fff7ef;transform:translateY(-1px)}
.lg-sso svg{width:18px;height:18px}
#fwCanvas{position:fixed;inset:0;width:100%;height:100%;z-index:9999;pointer-events:none;background:transparent}
.app-foot{margin:26px 0 8px;padding:14px 10px;text-align:center;font-size:12.5px;color:#8a7360;border-top:1px dashed #efd9c6}
.app-foot b{color:#c2410c}
.ops-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:12px}
.ops-t{border:1px solid var(--line);border-radius:14px;padding:14px;background:linear-gradient(180deg,#fff,#fff8f1);display:flex;flex-direction:column;gap:6px;min-width:0}
.ops-t .oh{display:flex;align-items:center;gap:10px}
.ops-t .oi{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;font-size:13px;flex-shrink:0}
.ops-t h4{margin:0;font-size:14px}
.ops-t .st{font-size:11.5px;display:inline-flex;align-items:center;gap:5px;color:#16a34a;font-weight:600}
.ops-t .st i{width:7px;height:7px;border-radius:50%;background:#22c55e;display:inline-block;box-shadow:0 0 0 3px rgba(34,197,94,.2)}
.ops-t .st.bad{color:#dc2626}.ops-t .st.bad i{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.2)}
.ops-t .st.mid{color:#d97706}.ops-t .st.mid i{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.2)}
.ops-t dl{margin:0;display:grid;gap:4px;font-size:12px}
.ops-t dl div{display:flex;justify-content:space-between;gap:8px}
.ops-t dt{color:#9a8270}.ops-t dd{margin:0;font-weight:600;color:#3b2a1c;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:62%}
.ops-t .oa{display:flex;gap:6px;flex-wrap:wrap;margin-top:2px}
.ops-t .oa a,.ops-t .oa button{font:600 11.5px inherit;font-family:inherit;padding:5px 9px;border-radius:8px;border:1px solid #fed7aa;background:#fff7ed;color:#c2410c;text-decoration:none;cursor:pointer}
.ops-t .oa a:hover,.ops-t .oa button:hover{background:#ffedd5}
#guard{position:fixed;right:16px;bottom:16px;z-index:60;display:flex;align-items:center;gap:12px;padding:10px 14px 10px 10px;background:rgba(255,255,255,.92);backdrop-filter:blur(8px);border:1px solid #fed7aa;border-radius:20px;box-shadow:0 14px 34px -12px rgba(124,45,18,.45);max-width:330px}
#guard .gimg{position:relative;width:78px;height:78px;flex-shrink:0;display:flex;align-items:center;justify-content:center}
#guard .gimg img{position:relative;z-index:2;width:72px;height:72px;object-fit:contain;filter:url(#guardWave);animation:gfloat 4s ease-in-out infinite}
#guard .gimg i{position:absolute;inset:6px;border-radius:50%;border:2px solid rgba(249,115,22,.55);animation:gring 3s ease-out infinite;z-index:1}
#guard .gimg i:nth-child(2){animation-delay:1s}#guard .gimg i:nth-child(3){animation-delay:2s}
@keyframes gring{0%{transform:scale(.7);opacity:.85}100%{transform:scale(1.5);opacity:0}}
@keyframes gfloat{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}
#guard .gt{font-size:12px;color:#6b5645;line-height:1.35}
#guard .gt b{display:block;color:#9a3412;font-size:13px}
#guard .gt em{font-style:normal;color:#16a34a;font-weight:700;display:flex;align-items:center;gap:5px;margin-top:3px}
#guard .gt em::before{content:'';width:7px;height:7px;border-radius:50%;background:#22c55e;animation:gblink 1.6s infinite}
@keyframes gblink{50%{opacity:.3}}
#guard .gx{position:absolute;top:-8px;right:-6px;width:22px;height:22px;border-radius:50%;border:1px solid #fed7aa;background:#fff;color:#9a3412;cursor:pointer;font-size:13px;line-height:1;padding:0}
#guard.min{padding:6px;border-radius:50%}
#guard.min .gt,#guard.min .gx{display:none}
#guard.min .gimg{width:52px;height:52px;cursor:pointer}#guard.min .gimg img{width:48px;height:48px}
@media(max-width:900px){.ops-grid{grid-template-columns:1fr 1fr}}
@media(max-width:560px){.ops-grid{grid-template-columns:1fr}#guard{bottom:76px;right:10px;max-width:calc(100vw - 20px)}#guard .gimg{width:60px;height:60px}#guard .gimg img{width:56px;height:56px}}

/* ===== Banner 3D mâm cơm Việt ===== */
.mam{position:relative;height:196px;margin:46px 0 40px;border-radius:24px;color:#fff;z-index:6}
.mam-bg{position:absolute;inset:0;border-radius:24px;overflow:hidden;z-index:0;
 background:radial-gradient(120% 140% at 85% 40%,#fb923c 0%,#ea580c 38%,#9a3412 72%,#5a1e0a 100%);
 box-shadow:0 22px 44px -22px rgba(124,45,18,.75),inset 0 1px 0 rgba(255,255,255,.25)}
.mam-bg::before{content:'';position:absolute;inset:0;z-index:0;opacity:.16;
 background-image:radial-gradient(circle at 20% 30%,#fff 0 1.5px,transparent 2px),radial-gradient(circle at 70% 70%,#fff 0 1.5px,transparent 2px);background-size:34px 34px,46px 46px}
.mam-bg::after{content:'';position:absolute;top:0;bottom:0;width:38%;left:-45%;z-index:4;pointer-events:none;
 background:linear-gradient(100deg,transparent,rgba(255,255,255,.22),transparent);transform:skewX(-18deg);animation:mamSweep 7s ease-in-out infinite}
@keyframes mamSweep{0%,55%{left:-45%}100%{left:130%}}
.mam-txt{position:absolute;left:34px;top:0;bottom:0;z-index:5;display:flex;flex-direction:column;justify-content:center;gap:7px;max-width:52%}
.mam-k{font-size:11.5px;font-weight:800;letter-spacing:2.4px;text-transform:uppercase;color:#fde7c7;display:flex;align-items:center;gap:8px}
.mam-k::before{content:'';width:26px;height:2px;border-radius:2px;background:#fde7c7}
.mam-t{margin:0;font-size:31px;line-height:1.12;font-weight:900;letter-spacing:-.4px;text-shadow:0 3px 14px rgba(60,20,5,.45)}
.mam-t span{background:linear-gradient(90deg,#fff7d6,#ffd27a,#fff7d6);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:mamShine 5s linear infinite}
@keyframes mamShine{to{background-position:200% 0}}
.mam-s{font-size:13.5px;color:#ffe9d2;opacity:.95;max-width:470px;line-height:1.45}
.mam-chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:2px}
.mam-chips b{font-size:11.5px;font-weight:700;padding:5px 11px;border-radius:999px;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.3);backdrop-filter:blur(6px)}
.mam-scene{position:absolute;right:30px;top:-62px;width:640px;height:calc(100% + 110px);z-index:3;perspective:1000px;perspective-origin:50% 30%;pointer-events:none}
.mam-tilt{position:absolute;left:50%;top:50%;width:340px;height:340px;margin:-170px 0 0 -170px;transform-style:preserve-3d;
 transform:scale(1.12) rotateX(calc(54deg + var(--my,0deg))) rotateZ(var(--mx,0deg));transition:transform .25s ease-out}
.mam-tray{position:absolute;inset:0;transform-style:preserve-3d;animation:mamSway 11s ease-in-out infinite}
@keyframes mamSway{0%,100%{transform:rotateZ(-9deg)}50%{transform:rotateZ(9deg)}}
.m-l{position:absolute;inset:0;border-radius:50%}
.m-shadow{position:absolute;inset:-14px;border-radius:50%;background:radial-gradient(closest-side,rgba(40,12,2,.65),transparent);transform:translateZ(-6px);filter:blur(6px)}
.m-top{background:conic-gradient(from 20deg,#e8b25a,#fff0b8,#c98a2e,#f6d27e,#a9701c,#f2c76a,#e8b25a)}
.m-top::after{content:'';position:absolute;inset:11%;border-radius:50%;background:radial-gradient(circle at 40% 35%,#f7e1a3,#d9a441 60%,#b9812a);box-shadow:inset 0 0 0 3px rgba(120,70,10,.35),inset 0 6px 14px rgba(255,255,255,.35)}
.m-dish{position:absolute;transform-style:preserve-3d;animation:mamBob 4.2s ease-in-out infinite}
@keyframes mamBob{0%,100%{transform:translateZ(15px)}50%{transform:translateZ(22px)}}
.m-dish .m-l{border-radius:50%}
.m-food{position:absolute;inset:11%;border-radius:50%}
.m-steam{position:absolute;left:50%;top:50%;width:0;height:0;transform-style:preserve-3d;transform:translateZ(22px) rotateX(-62deg)}
.m-steam i{position:absolute;left:-7px;top:-7px;width:14px;height:14px;border-radius:50%;background:radial-gradient(circle,rgba(255,255,255,.85),rgba(255,255,255,0) 70%);opacity:0;animation:mamSteam 3.2s ease-in infinite}
.m-steam i:nth-child(2){animation-delay:1s;left:-1px}.m-steam i:nth-child(3){animation-delay:2s;left:-12px}
@keyframes mamSteam{0%{transform:translateY(0) scale(.6);opacity:0}25%{opacity:.85}100%{transform:translateY(-52px) scale(2.3);opacity:0}}
.m-stick{position:absolute;height:4px;border-radius:3px;background:linear-gradient(#e9c58a,#8a5a22);transform:translateZ(6px);box-shadow:0 3px 3px rgba(40,12,2,.5)}
.mam-glow{position:absolute;right:110px;top:0;width:340px;height:340px;border-radius:50%;background:radial-gradient(circle,rgba(255,226,160,.5),transparent 65%);z-index:1;animation:mamPulse 5s ease-in-out infinite}
@keyframes mamPulse{50%{transform:scale(1.15);opacity:.75}}
.mam-fl{position:absolute;z-index:2;width:7px;height:11px;border-radius:50%;background:#fff3cf;opacity:0;animation:mamFloat linear infinite}
.mam-fl.leaf{background:#bbf7a0;border-radius:0 80% 0 80%;width:10px;height:10px}
@keyframes mamFloat{0%{transform:translateY(40px) rotate(0);opacity:0}15%{opacity:.8}100%{transform:translateY(-230px) rotate(240deg);opacity:0}}
@media(max-width:900px){.mam-scene{transform:scale(.8);right:-90px}.mam-txt{max-width:62%}.mam-t{font-size:25px}}
@media(max-width:640px){.mam{height:170px;border-radius:18px;margin:34px 0 30px}.mam-bg{border-radius:18px}.mam-txt{left:18px;max-width:80%}.mam-t{font-size:21px}.mam-s{display:none}.mam-scene{transform:scale(.5);right:-300px;top:-40px;opacity:.4}.mam-chips b:nth-child(3){display:none}}
@media(prefers-reduced-motion:reduce){.mam *,.mam-bg::after{animation:none!important}}

.m-food{box-shadow:inset 0 6px 12px rgba(30,10,0,.45),inset 0 -2px 5px rgba(255,255,255,.2)}
.m-food::after{content:'';position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 30% 24%,rgba(255,255,255,.6),rgba(255,255,255,0) 36%),radial-gradient(circle at 70% 82%,rgba(0,0,0,.22),transparent 40%);pointer-events:none}
.m-food u,.m-food i{position:absolute;display:block;text-decoration:none}
.m-dome{position:absolute;border-radius:50%;box-shadow:0 5px 8px rgba(40,20,0,.35),inset 0 -4px 6px rgba(150,130,100,.35)}
.m-jar{position:absolute;width:30px;height:44px;transform-origin:50% 100%;transform:translateZ(16px) rotateX(-54deg);transform-style:flat;animation:mamBob 4.2s ease-in-out infinite;animation-delay:-2s}
.m-jar b{position:absolute;left:0;right:0;top:0;height:9px;border-radius:4px 4px 2px 2px;background:linear-gradient(90deg,#8d939c,#f4f6f8 45%,#7a808a);box-shadow:0 2px 3px rgba(0,0,0,.4)}
.m-jar span{position:absolute;left:1px;right:1px;top:8px;bottom:0;border-radius:3px 3px 8px 8px;background:linear-gradient(90deg,#d8603f,#ffb89a 30%,#e8724f 60%,#b8421f);box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.35),0 6px 10px rgba(30,10,0,.5)}
.m-jar em{position:absolute;left:3px;right:3px;top:20px;height:15px;border-radius:2px;background:#fff7e6;color:#9a3412;font:900 5.5px/7.5px sans-serif;text-align:center;font-style:normal;letter-spacing:.2px}
</style>
</head>
<body>
<div id="loginBox">
  <i class="lg-blob b1"></i><i class="lg-blob b2"></i><i class="lg-blob b3"></i>
  <div class="lg-sys"><i></i>Hệ thống đang hoạt động</div>
  <section class="lg-left">
    <div class="lg-brand"><div class="lg-logo" id="lgLogoSm"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8h14l-1 12H6L5 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg></div><div><b>Thuộc Cô Ba</b><span>Quản trị bán hàng</span></div></div>
    <div class="lg-hero">
      <div class="lg-pill"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6L12 3z"/><path d="m9 12 2.2 2.2L15.5 10"/></svg> Khu vực quản trị nội bộ</div>
      <h2>Cổng quản trị <em>an toàn &amp; gọn gàng.</em></h2>
      <p>Đăng nhập để theo dõi đơn hàng, hội viên và doanh thu của Thuộc Cô Ba trên một bảng điều khiển thống nhất, cập nhật theo thời gian thực.</p>
      <div class="lg-feats">
        <div><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6L12 3z"/><path d="m9 12 2.2 2.2L15.5 10"/></svg></span>Bảo mật phiên<br/>đăng nhập</div>
        <div><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l4 4v14H7V3z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg></span>Xuất hoá đơn<br/>hàng loạt</div>
        <div><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8"/></svg></span>Theo dõi đơn<br/>thời gian thực</div>
      </div>
    </div>
    <div class="lg-foot">© 2026 <b>Thuộc Cô Ba</b>: Được bảo lưu bởi An ninh mạng Quốc gia - Bản quyền phần mềm.</div>
  </section>
  <section class="lg-right">
    <div class="lg-card-wrap">
      <i class="lg-tilt"></i>
      <form class="lg-card" onsubmit="login();return false" autocomplete="on">
        <div class="lg-logo big" id="lgLogo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8h14l-1 12H6L5 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/></svg></div>
        <h3>Thuộc Cô Ba Admin</h3>
        <p class="lg-sub">Hệ thống quản trị đơn hàng · Hội viên · Báo cáo</p>
        <label for="usr">Tài khoản</label>
        <div class="lg-field"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4.5 21c.7-4 3.7-6 7.5-6s6.8 2 7.5 6"/></svg><input id="usr" type="text" placeholder="Nhập tên tài khoản" autocomplete="username"/></div>
        <label for="pwd">Mật khẩu</label>
        <div class="lg-field"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg><input id="pwd" type="password" placeholder="Nhập mật khẩu admin" autocomplete="current-password"/><button type="button" class="lg-eye" onclick="togglePwd()" title="Hiện / ẩn mật khẩu"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg></button></div>
        <div class="lg-row"><label class="lg-chk"><input type="checkbox" id="remember"/><i><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></i>Ghi nhớ đăng nhập</label><a href="#" onclick="forgotPwd();return false">Quên mật khẩu?</a></div>
        <button type="submit" class="lg-btn">Đăng nhập an toàn <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14m0 0-6-6m6 6-6 6"/></svg></button>
        <div class="lg-or">hoặc đăng nhập bằng</div><div class="lg-sso"><button type="button" data-act="sso" data-k="github"><svg viewBox="0 0 24 24" fill="#24292f"><path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.19 1.76 1.19 1.03 1.76 2.69 1.25 3.35.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.13v3.16c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5z"/></svg>GitHub</button><button type="button" data-act="sso" data-k="zalo"><svg viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0068ff"/><text x="12" y="16.5" text-anchor="middle" font-size="11" font-weight="800" fill="#fff" font-family="Arial">Zalo</text></svg>Zalo OA</button></div>
        <div id="loginErr" class="err"></div>
        <div class="lg-badges"><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M16 7l3 3"/></svg> Phiên bảo mật</span><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6L12 3z"/><path d="m9 12 2.2 2.2L15.5 10"/></svg> Mã hoá HTTPS</span><span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4.5 21c.7-4 3.7-6 7.5-6s6.8 2 7.5 6"/></svg> Chỉ quản trị viên</span></div>
      </form>
      <div class="lg-terms">Bằng việc đăng nhập, bạn đồng ý sử dụng hệ thống đúng mục đích quản trị cửa hàng.</div>
    </div>
    <div class="lg-power">Vận hành trên Zalo Mini App</div>
  </section>
</div>
<div id="app" class="layout" style="display:none">
  <aside class="sidebar">
    <div class="brand"><div class="brand-badge">CB</div><div><h1>Thuộc Cô Ba</h1><span>Admin · Quản trị</span></div></div>
    <nav class="nav">
      <button type="button" class="on" id="navDash" onclick="showView('dash')"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11.5 12 4l9 7.5"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/></svg>Tổng quan</button>
      <button type="button" id="navOrders" onclick="showView('orders')"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>Đơn hàng</button>
      <button type="button" id="navLoyalty" onclick="showView('loyalty')"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="9" r="5"/><path d="M8.5 13.5 7 21l5-3 5 3-1.5-7.5"/></svg>Hội viên</button>
      <button type="button" id="navBanner" onclick="showView('banner')"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 16-5-5-9 9"/></svg>Banner</button>
      <div class="nav-sep"></div>
      <button type="button" onclick="exportCSV()"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v12m0 0-4-4m4 4 4-4M4 20h16"/></svg>Xuất CSV</button>
      <button type="button" onclick="logout()"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M16 8l4 4-4 4M20 12H9"/></svg>Đăng xuất</button>
    </nav>
    <div class="side-card" id="sideToday"></div>
    <div class="side-art" id="sideArt"></div>
    <div class="side-foot"><b>Mẹo:</b> vào <b>Đơn hàng</b>, tick chọn nhiều đơn rồi bấm <b>Xuất ảnh hoá đơn</b> để chụp hàng loạt gửi khách / đơn vị vận chuyển.</div>
  </aside>
  <main class="main">
    <div class="topbar">
      <div class="gsearch"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input id="gq" type="search" placeholder="Tìm mã đơn, khách, SĐT, sản phẩm..." oninput="globalSearch(this.value)"/></div>
      <div class="tb-right">
        <button type="button" class="icon-btn" title="Đồng bộ dữ liệu" onclick="loadOrders()"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.5-3.5L4 9m0-5v5h5M4 13a8 8 0 0 0 14.5 3.5L20 15m0 5v-5h-5"/></svg></button>
        <button type="button" class="icon-btn" title="Đơn chờ xác nhận" data-act="goto" data-st="pending"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16z"/><path d="M10 21h4"/></svg><span class="dot" id="bellDot">0</span></button>
        <div class="me"><div class="av">CB</div><span style="font-weight:700;font-size:13px">Cô Ba</span><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></div>
      </div>
    </div>
    <div class="pagehead">
      <div><h1 id="pageTitle">Tổng quan</h1><div class="sub" id="lastUpdated">—</div></div>
      <div class="ph-actions" id="rangeSeg">
        <div class="seg">
          <button type="button" class="chip" id="fToday" onclick="setRange('today')">Hôm nay</button>
          <button type="button" class="chip" id="f7" onclick="setRange('7d')">7 ngày</button>
          <button type="button" class="chip on" id="f30" onclick="setRange('30d')">30 ngày</button>
          <button type="button" class="chip" id="fAll" onclick="setRange('all')">Tất cả</button>
        </div>
      </div>
    </div>
    <div class="content">

    <div id="viewDash">
      <div class="mam" id="mam">
        <div class="mam-bg" id="mamBg"></div>
        <div class="mam-glow"></div>
        <div class="mam-txt">
          <div class="mam-k" id="mamK">Mâm cơm gia đình Việt</div>
          <h2 class="mam-t">Bữa cơm sum vầy,<br><span>đậm đà hương vị Tam Quan</span></h2>
          <div class="mam-s">Từng hũ mắm ruốc Thuộc Cô Ba gói trọn hơi ấm gian bếp Việt đến mọi mâm cơm gia đình.</div>
          <div class="mam-chips" id="mamChips"></div>
        </div>
        <div class="mam-scene"><div class="mam-tilt" id="mamTilt"><div class="mam-tray" id="mamTray"></div></div></div>
      </div>
      <div class="grid2">
        <div class="card hero" id="ovHero"></div>
        <div class="card" id="ovCal"></div>
      </div>
      <div class="card full" id="ovAlerts"></div>
      <div class="card full" id="ovStrip"></div>
      <div class="grid3">
        <div class="card" id="ovBars"></div>
        <div class="card" id="ovKanban"></div>
      </div>
      <div class="grid4">
        <div class="card" id="ovStatus"></div>
        <div class="card" id="ovRegion"></div>
        <div class="card" id="ovVip"></div>
      </div>
      <div class="card full" id="ovOps"></div>
      <div class="card full" id="ovRecent"></div>
    </div>

    <div id="viewOrders" class="hidden">
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg> Danh sách đơn <span class="muted" id="filterInfo"></span></div>
          <div class="ph-actions">
            <button type="button" class="btn-ghost" style="padding:8px 14px;font-size:12.5px" onclick="toggleAllSel(true)">☑ Chọn tất cả đã lọc</button>
            <button type="button" class="btn-gold" style="padding:8px 16px;font-size:12.5px" onclick="openCapModal(true)"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/></svg> Xuất ảnh hoá đơn</button>
          </div>
        </div>
        <div id="spChip"></div>
        <div class="filters" style="margin-bottom:16px">
          <div class="sbox"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><input type="search" id="q" placeholder="Tìm đơn, khách hàng..." oninput="showN=50;syncQ();applyFilters()"/></div>
          <select id="statusFilter" onchange="showN=50;window._special='';applyFilters()">
            <option value="">Tất cả trạng thái</option>
            <option value="pending">Chờ xác nhận</option>
            <option value="preparing">Đang chuẩn bị</option>
            <option value="shipping">Đang giao</option>
            <option value="completed">Đã giao</option>
            <option value="cancelled">Đã hủy</option>
          </select>
          <span class="muted" style="margin-left:6px">Từ</span><input type="date" id="fromDate"/><span class="muted">đến</span><input type="date" id="toDate"/>
          <button type="button" class="btn-ghost" style="padding:8px 14px" onclick="setRange('custom')">Áp dụng</button>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead><tr><th class="col-chk"><input type="checkbox" class="chk" id="chkAll" title="Chọn tất cả"/></th><th>Khách hàng</th><th>Sản phẩm</th><th class="sortable" data-act="sort" data-k="time">Thời gian <i id="sTime"></i></th><th>Địa chỉ giao</th><th class="sortable" data-act="sort" data-k="total">Tổng <i id="sTotal"></i></th><th>Trạng thái</th><th></th></tr></thead>
            <tbody id="tbody"></tbody>
          </table>
        </div>
        <div class="morebar" id="moreBar"></div>
      </div>
    </div>

    <div id="viewLoyalty" class="hidden">
      <div class="panel"><div class="panel-head"><div class="panel-title"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="9" r="5"/><path d="M8.5 13.5 7 21l5-3 5 3-1.5-7.5"/></svg> Hội viên theo hạng</div></div><div class="kpis" id="tierCards"></div></div>
      <div class="panel"><div class="panel-head"><div class="panel-title">🏆 Top khách hàng theo điểm</div></div>
        <div class="tbl-wrap"><table><thead><tr><th>SĐT</th><th>Tên</th><th>Điểm</th><th>Hạng</th><th>Cập nhật</th></tr></thead><tbody id="customersBody"></tbody></table></div>
      </div>
      <div class="panel"><div class="panel-head"><div class="panel-title">🎁 Quà đã đổi (chờ giao)</div></div>
        <div class="tbl-wrap"><table><thead><tr><th>SĐT</th><th>Quà</th><th>Điểm</th><th>Trạng thái</th><th>Thời gian</th><th>Thao tác</th></tr></thead><tbody id="redemptionsBody"></tbody></table></div>
      </div>
    </div>
    <div id="viewBanner" class="hidden">
      <div class="panel"><div class="panel-head"><div class="panel-title"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 16-5-5-9 9"/></svg> Banner &amp; chiến dịch</div></div>
        <div class="banner-grid">
          <div class="banner-card"><div class="bg" style="background-image:url('https://images.unsplash.com/photo-1555939594-58edc776e4b2?w=600')"></div><div class="body"><h4>OCOP 4 sao</h4><p>Cam kết ATVSTP · HACCP.</p></div></div>
          <div class="banner-card"><div class="bg" style="background-image:url('https://images.unsplash.com/photo-1504674900247-0877df9cc836?w=600')"></div><div class="body"><h4>Freeship từ 500k</h4><p>Mã COBAFREESHIP.</p></div></div>
          <div class="banner-card"><div class="bg" style="background-image:url('https://images.unsplash.com/photo-1540189549336-e6e99c3679fe?w=600')"></div><div class="body"><h4>Combo tiết kiệm</h4><p>Mắm mực + mắm cái.</p></div></div>
        </div>
      </div>
    </div>
    </div>
<footer class="app-foot">© 2026 <b>Thuộc Cô Ba</b>: Được bảo lưu bởi An ninh mạng Quốc gia - Bản quyền phần mềm.</footer>
  </main>
</div>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><filter id="guardWave" x="-10%" y="-10%" width="120%" height="120%"><feTurbulence type="fractalNoise" baseFrequency="0.012 0.02" numOctaves="1" seed="3" result="n"><animate attributeName="baseFrequency" dur="6s" values="0.012 0.02;0.02 0.032;0.012 0.02" repeatCount="indefinite"/></feTurbulence><feDisplacementMap in="SourceGraphic" in2="n" scale="5" xChannelSelector="R" yChannelSelector="G"/></filter></defs></svg>
<div id="guard" style="display:none"><button type="button" class="gx" data-act="guardmin" title="Thu nhỏ">&minus;</button><div class="gimg" data-act="guardmin"><i></i><i></i><i></i><img alt="Lớp khoá bảo hộ" src="data:image/jpeg;base64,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"/></div><div class="gt"><b>Lớp khoá bảo hộ</b>Chống Hacker xâm nhập · đã thiết lập hiệu năng cao<em>Đang hoạt động</em></div></div>
<canvas id="fwCanvas" style="display:none"></canvas>

<div id="bulkBar">
  <div class="cnt">Đã chọn <b id="bulkN">0</b> đơn</div>
  <div class="sep"></div>
  <button type="button" class="btn-gold" onclick="openCapModal(false)">📷 Xuất ảnh hoá đơn</button>
  <button type="button" class="b-ghost" onclick="bulkStatus('shipping')">🚚 Đang giao</button>
  <button type="button" class="b-ghost" onclick="bulkStatus('completed')">✅ Hoàn tất</button>
  <button type="button" class="b-ghost" onclick="copySelectedMsgs()">📋 Copy tin nhắn</button>
  <button type="button" class="b-ghost" onclick="toggleAllSel(true)">Chọn tất cả</button>
  <button type="button" class="b-ghost" onclick="clearSel()">✕ Bỏ chọn</button>
</div>

<div id="toast"></div>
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
var BASE_REVENUE=320000000;
var allOrders=[],rangeMode='30d',fromTs=null,toTs=null,ADMIN_PASS='thuoccoba2026';
window._lastOrderMsg='';
function getPwd(){var p=sessionStorage.getItem('admin_pwd');if(p)return p;try{return localStorage.getItem('admin_remember')||''}catch(e){return ''}}
function login(){
  var p=(document.getElementById('pwd').value||'').trim(),u=(document.getElementById('usr').value||'').trim(),err=document.getElementById('loginErr');
  if(!p){err.textContent='Vui lòng nhập mật khẩu';return}
  if(p!==ADMIN_PASS){err.textContent='Sai mật khẩu, vui lòng thử lại';return}
  sessionStorage.setItem('admin_pwd',p);
  try{
    if(document.getElementById('remember').checked)localStorage.setItem('admin_remember',p);else localStorage.removeItem('admin_remember');
    if(u)localStorage.setItem('admin_user',u);
  }catch(e){}
  err.textContent='';
  enterApp(true);
}
function enterApp(fresh){
  document.getElementById('loginBox').style.display='none';
  document.getElementById('app').style.display='grid';
  var nm='Cô Ba';try{nm=localStorage.getItem('admin_user')||nm}catch(e){}
  var me=document.querySelector('.me span');if(me)me.textContent=nm;
  var av=document.querySelector('.me .av');if(av)av.textContent=(nm.trim().charAt(0)||'C').toUpperCase();
  setRange('30d');loadOrders();
  var g=document.getElementById('guard');if(g){g.style.display='flex';try{if(sessionStorage.getItem('guard_min')==='1')g.classList.add('min')}catch(e){}}
  loadOps();if(!window._opsT)window._opsT=setInterval(function(){if(!document.hidden)loadOps()},60000);
  if(fresh)startFireworks(5000);
}
function togglePwd(){var i=document.getElementById('pwd');i.type=i.type==='password'?'text':'password';i.focus()}
function forgotPwd(){document.getElementById('loginErr').textContent='Vui lòng liên hệ chủ cửa hàng để được cấp lại mật khẩu quản trị.'}
function logout(){sessionStorage.removeItem('admin_pwd');try{localStorage.removeItem('admin_remember')}catch(e){}location.reload()}
function showView(v){
  ['Dash','Orders','Loyalty','Banner'].forEach(function(n){
    document.getElementById('view'+n).classList.toggle('hidden',v!==n.toLowerCase());
    document.getElementById('nav'+n).classList.toggle('on',v===n.toLowerCase());
  });
  document.getElementById('pageTitle').textContent={orders:'Đơn hàng',dash:'Tổng quan',loyalty:'Hội viên & Tích điểm',banner:'Banner'}[v]||'';
  document.getElementById('rangeSeg').classList.toggle('hidden',v==='loyalty'||v==='banner');
  if(v==='dash')renderDash();
  if(v==='orders')applyFilters();
  if(v==='loyalty')loadLoyalty();
  window.scrollTo(0,0);
}
function startOfDay(d){var x=new Date(d);x.setHours(0,0,0,0);return x.getTime()}
function endOfDay(d){var x=new Date(d);x.setHours(23,59,59,999);return x.getTime()}
function setRange(mode){rangeMode=mode;var now=new Date();['fToday','f7','f30','fAll'].forEach(function(id){var el=document.getElementById(id);if(el)el.classList.remove('on')});if(mode==='today'){fromTs=startOfDay(now);toTs=endOfDay(now);document.getElementById('fToday').classList.add('on')}else if(mode==='7d'){fromTs=startOfDay(new Date(now.getTime()-6*864e5));toTs=endOfDay(now);document.getElementById('f7').classList.add('on')}else if(mode==='30d'){fromTs=startOfDay(new Date(now.getTime()-29*864e5));toTs=endOfDay(now);document.getElementById('f30').classList.add('on')}else if(mode==='all'){fromTs=null;toTs=null;document.getElementById('fAll').classList.add('on')}else if(mode==='custom'){var f=document.getElementById('fromDate').value,t=document.getElementById('toDate').value;fromTs=f?startOfDay(f):null;toTs=t?endOfDay(t):null}applyFilters()}
function money(n){return Number(n||0).toLocaleString('vi-VN')}
function escapeHtml(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function filteredList(){var q=(document.getElementById('q').value||'').trim().toLowerCase(),st=document.getElementById('statusFilter').value;return allOrders.filter(function(o){var ts=new Date(o.createdAt).getTime();if(window._special){if(!specialMatch(o,window._special))return false}else{if(fromTs!=null&&ts<fromTs)return false;if(toTs!=null&&ts>toTs)return false}if(st&&o.status!==st)return false;if(q){var s=o.shippingInfo||{},items=(o.items||[]).map(function(i){return i.name||''}).join(' '),hay=[o.id,s.fullName,s.phone,s.address,o.note,o.cancelReason,items].join(' ').toLowerCase();if(hay.indexOf(q)===-1)return false}return true})}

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

var SV={'home':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11.5 12 4l9 7.5"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/></svg>','box':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/></svg>','medal':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="9" r="5"/><path d="M8.5 13.5 7 21l5-3 5 3-1.5-7.5"/></svg>','image':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 16-5-5-9 9"/></svg>','download':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v12m0 0-4-4m4 4 4-4M4 20h16"/></svg>','logout':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M16 8l4 4-4 4M20 12H9"/></svg>','search':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>','bell':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15L6 16z"/><path d="M10 21h4"/></svg>','cal':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>','wallet':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h13v4"/><path d="M3 7v11a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1V10a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2z"/><circle cx="16" cy="14.5" r="1.2"/></svg>','users':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14.9c1.8.7 2.8 2.3 3 5.1"/></svg>','arrow':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14m0 0-6-6m6 6-6 6"/></svg>','check':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>','pin':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>','more':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/></svg>','sync':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.5-3.5L4 9m0-5v5h5M4 13a8 8 0 0 0 14.5 3.5L20 15m0 5v-5h-5"/></svg>','camera':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/></svg>','chev':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>','left':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m15 6-6 6 6 6"/></svg>','right':'<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>'};
var calY=new Date().getFullYear(),calM=new Date().getMonth();
var AV=['linear-gradient(135deg,#fb923c,#c2410c)','linear-gradient(135deg,#fbbf24,#d97706)','linear-gradient(135deg,#f472b6,#be185d)','linear-gradient(135deg,#a8744f,#6b3f22)','linear-gradient(135deg,#34d399,#0f766e)','linear-gradient(135deg,#a78bfa,#6d28d9)'];
function avColor(n){var h=0,t=String(n||'?');for(var i=0;i<t.length;i++)h+=t.charCodeAt(i);return AV[h%AV.length]}
function initials(name){var p=String(name||'').trim().split(' ').filter(Boolean);if(!p.length)return '?';return (p[p.length-1].charAt(0)||'?').toUpperCase()}
function avatarHtml(name,cls){return '<div class="avatar '+(cls||'')+'" style="background:'+avColor(name)+'">'+escapeHtml(initials(name))+'</div>'}
function shortProd(o){var it=(o.items||[]);if(!it.length)return '—';var n=String(it[0].name||'SP').split(' | ')[0].trim();return n+(it.length>1?' +'+(it.length-1)+' SP':'')}
function regionOf(o){return String((o.shippingInfo||{}).address||'').trim()||'—'}
function rangeList(){return allOrders.filter(function(o){var ts=new Date(o.createdAt).getTime();if(fromTs!=null&&ts<fromTs)return false;if(toTs!=null&&ts>toTs)return false;return true})}
function pad2(n){return n<10?'0'+n:''+n}
function ymd(d){return d.getFullYear()+'-'+pad2(d.getMonth()+1)+'-'+pad2(d.getDate())}
function sameDay(a,b){return a.getFullYear()===b.getFullYear()&&a.getMonth()===b.getMonth()&&a.getDate()===b.getDate()}
var ST_ICON={pending:'⏳',preparing:'📦',shipping:'🚚',completed:'✅',cancelled:'✕'};

function renderStats(list){
  renderSide();
  var open=allOrders.filter(function(o){return o.status==='pending'}).length;
  var dot=document.getElementById('bellDot');
  if(dot){dot.textContent=open>99?'99+':open;dot.classList.toggle('show',open>0)}
}

function renderHero(){
  var list=rangeList(),act=list.filter(function(o){return o.status!=='cancelled'});
  var revenue=0,done=0,doneAmt=0,cancel=0;
  list.forEach(function(o){var t=Number(o.total||0);if(o.status==='cancelled'){cancel++;return}revenue+=t;if(o.status==='completed'){done++;doneAmt+=t}});
  var aov=act.length?Math.round(revenue/act.length):0;
  var realRev=revenue;
  if(rangeMode==='all')revenue+=BASE_REVENUE;
  var prev=previousPeriodList(),hasPrev=prev!=null,prevRev=0;
  if(hasPrev)prev.forEach(function(o){if(o.status!=='cancelled')prevRev+=Number(o.total||0)});
  var labelMap={today:'hôm nay','7d':'7 ngày qua','30d':'30 ngày qua',all:'toàn thời gian',custom:'tuỳ chọn'};
  var c={pending:0,preparing:0,shipping:0,completed:0};
  allOrders.forEach(function(o){if(c[o.status]!=null)c[o.status]++});
  var cur=c.pending>0?0:(c.preparing>0?1:(c.shipping>0?2:3));
  var steps=[['Chờ xác nhận',c.pending],['Chuẩn bị',c.preparing],['Đang giao',c.shipping],['Hoàn tất',c.completed]];
  var st=steps.map(function(x,i){var cls=i<cur?'done':(i===cur?'cur':'');return '<div class="sp '+cls+'"><div class="dot">'+(i<cur?SV.check:'')+'</div><div class="lb">'+x[0]+'</div><div class="ct">'+x[1]+' đơn</div></div>'}).join('');
  var cta=c.pending>0?('Xử lý '+c.pending+' đơn chờ xác nhận'):'Xem tất cả đơn hàng';
  document.getElementById('ovHero').innerHTML=
    '<div class="hero-top"><div class="hero-ico">'+SV.wallet+'</div><h3>Doanh thu · '+(labelMap[rangeMode]||'')+'</h3></div>'+
    '<div class="big">'+money(revenue)+'<small>đ</small></div>'+
    '<div class="hero-sub">'+(rangeMode==='all'?('Gồm '+money(BASE_REVENUE)+'đ doanh thu trước đây + '+money(realRev)+'đ từ đơn trên hệ thống'):'Tổng giá trị đơn hiệu lực (không tính đơn hủy)')+'</div>'+
    '<div class="chips"><span class="pillx">'+SV.users+list.length+' đơn hàng</span>'+trendHtml(revenue,prevRev,hasPrev)+'</div>'+
    '<div class="minis"><div class="mini"><div class="l">Đã giao</div><div class="v">'+money(doneAmt)+'đ</div></div><div class="mini"><div class="l">TB / đơn</div><div class="v">'+money(aov)+'đ</div></div><div class="mini"><div class="l">Đã hủy</div><div class="v">'+cancel+' đơn</div></div></div>'+
    '<div class="stepper">'+st+'</div>'+
    '<button type="button" class="cta" data-act="goto" data-st="'+(c.pending>0?'pending':'')+'">'+cta+SV.arrow+'</button>';
  renderSpark();
}

function renderCal(){
  var now=new Date(),first=new Date(calY,calM,1),days=new Date(calY,calM+1,0).getDate();
  var counts={},max=0;
  allOrders.forEach(function(o){if(o.status==='cancelled')return;var d=new Date(o.createdAt);if(d.getFullYear()===calY&&d.getMonth()===calM){var k=d.getDate();counts[k]=(counts[k]||0)+1;if(counts[k]>max)max=counts[k]}});
  var off=(first.getDay()+6)%7,cells='';
  ['T2','T3','T4','T5','T6','T7','CN'].forEach(function(w){cells+='<div class="wd">'+w+'</div>'});
  for(var i=0;i<off;i++)cells+='<div class="d blank"></div>';
  for(var d=1;d<=days;d++){
    var n=counts[d]||0,lv=n?Math.max(1,Math.ceil(n/max*4)):0,dt=new Date(calY,calM,d);
    cells+='<button type="button" class="d d'+lv+(sameDay(dt,now)?' today':'')+'" data-act="day" data-d="'+ymd(dt)+'" title="'+n+' đơn">'+d+'</button>';
  }
  var mOrders=0,mRev=0,bestD=0,bestC=0;
  allOrders.forEach(function(o){if(o.status==='cancelled')return;var dd=new Date(o.createdAt);if(dd.getFullYear()===calY&&dd.getMonth()===calM){mOrders++;mRev+=Number(o.total||0)}});
  Object.keys(counts).forEach(function(k){if(counts[k]>bestC){bestC=counts[k];bestD=k}});
  var monthSum='<div class="msum"><div><span>Đơn trong tháng</span><b>'+mOrders+'</b></div><div><span>Doanh thu</span><b>'+money(mRev)+'đ</b></div><div><span>Ngày đông nhất</span><b>'+(bestD?('Ngày '+bestD+' · '+bestC):'—')+'</b></div></div>';
  var todayTxt=now.toLocaleDateString('vi-VN',{weekday:'long',day:'2-digit',month:'2-digit',year:'numeric'});
  document.getElementById('ovCal').innerHTML=
    '<div class="cal-head"><div class="hero-ico">'+SV.cal+'</div><h3>Lịch đơn hàng<br/>Tháng '+(calM+1)+'/'+calY+'</h3><div class="cal-nav"><button type="button" data-act="calnav" data-d="-1">'+SV.left+'</button><button type="button" data-act="calnav" data-d="1">'+SV.right+'</button></div></div>'+
    '<div class="cal">'+cells+'</div>'+
    '<div class="cal-legend"><span>Ít đơn</span><i></i><span>Nhiều đơn</span></div>'+
    monthSum+'<div class="cal-today">Hôm nay: '+escapeHtml(todayTxt)+'</div>';
}

function renderStrip(){
  var now=new Date(),today=allOrders.filter(function(o){return sameDay(new Date(o.createdAt),now)});
  var note='';
  if(!today.length){today=allOrders.slice().sort(function(a,b){return new Date(b.createdAt)-new Date(a.createdAt)});note='<span class="muted"> · chưa có đơn hôm nay, hiển thị đơn mới nhất</span>'}
  today=today.slice(0,5);
  var items=today.map(function(o){var s=o.shippingInfo||{},st=o.status||'pending';
    return '<div class="sitem" data-act="view" data-id="'+escapeHtml(o.id)+'">'+avatarHtml(s.fullName)+'<div class="m"><div class="n">'+escapeHtml(s.fullName||'—')+'</div><div class="p">'+escapeHtml(shortProd(o))+'</div><span class="cst '+st+'">'+(ST_ICON[st]||'')+' '+(STATUS_LABEL[st]||st)+'</span></div></div>'}).join('');
  document.getElementById('ovStrip').innerHTML=
    '<div class="card-head"><h3>Đơn hôm nay'+note+'</h3><button type="button" class="link" data-act="goto" data-st="">Xem tất cả đơn'+SV.arrow+'</button></div>'+
    (items?'<div class="strip">'+items+'</div>':'<div class="kempty">Chưa có đơn nào.</div>');
}

function renderBars(){
  var list=rangeList().filter(function(o){return o.status!=='cancelled'}),agg={},total=0;
  list.forEach(function(o){(o.items||[]).forEach(function(i){var n=String(i.name||'SP').split(' | ')[0].trim(),q=Number(i.quantity)||1;agg[n]=(agg[n]||0)+q;total+=q})});
  var rows=Object.keys(agg).map(function(k){return [k,agg[k]]}).sort(function(a,b){return b[1]-a[1]}).slice(0,7),max=rows.length?rows[0][1]:1;
  document.getElementById('ovBars').innerHTML=
    '<div class="card-head"><div><h3>Sản phẩm bán chạy</h3></div></div>'+
    '<div class="bigcount"><b>'+total+'</b><span>sản phẩm đã bán trong kỳ</span></div>'+
    (rows.length?rows.map(function(r){return '<div class="hb"><div class="nm" title="'+escapeHtml(r[0])+'">'+escapeHtml(r[0])+'</div><div class="tr"><i style="width:'+Math.max(6,Math.round(r[1]/max*100))+'%"></i></div><div class="vl">'+r[1]+'</div></div>'}).join(''):'<div class="kempty">Chưa có dữ liệu.</div>');
}

function renderKanban(){
  var cols=[['pending','Chờ xác nhận','c1','preparing','Chuyển sang Chuẩn bị'],['preparing','Đang chuẩn bị','c2','shipping','Chuyển sang Đang giao'],['shipping','Đang giao','c3','completed','Đánh dấu Hoàn tất']];
  var open=0,wait=0;
  var html=cols.map(function(c){
    var list=allOrders.filter(function(o){return o.status===c[0]}).sort(function(a,b){return new Date(b.createdAt)-new Date(a.createdAt)});
    open+=list.length;if(c[0]==='pending')wait=list.length;
    var cards=list.slice(0,3).map(function(o){var s=o.shippingInfo||{};
      return '<div class="kcard" data-act="view" data-id="'+escapeHtml(o.id)+'">'+avatarHtml(s.fullName,'sm')+'<div class="m"><div class="kn">'+escapeHtml(s.fullName||'—')+'</div><div class="kp">'+escapeHtml(shortProd(o))+' · '+money(o.total)+'đ</div></div><button type="button" class="adv" title="'+c[4]+'" data-act="status" data-id="'+escapeHtml(o.id)+'" data-st="'+c[3]+'">'+SV.arrow+'</button></div>'}).join('');
    var more=list.length>3?'<div class="kmore">+ '+(list.length-3)+' đơn nữa</div>':'';
    return '<div class="kcol '+c[2]+'"><div class="kh"><span>'+c[1]+'</span><span class="n">'+list.length+'</span></div>'+(cards||'<div class="kempty">Không có đơn</div>')+more+'</div>';
  }).join('');
  document.getElementById('ovKanban').innerHTML=
    '<div class="card-head"><div><h3>Quy trình đơn hàng</h3><p>'+open+' đơn đang xử lý · '+wait+' đơn chờ xác nhận</p></div><button type="button" class="link" data-act="goto" data-st="">Xem tất cả đơn'+SV.arrow+'</button></div>'+
    '<div class="kan">'+html+'</div>';
}

function renderRecent(){
  var list=rangeList().slice().sort(function(a,b){return new Date(b.createdAt)-new Date(a.createdAt)}).slice(0,6);
  document.getElementById('ovRecent').innerHTML=
    '<div class="card-head"><div><h3>Đơn gần đây</h3><p>'+rangeList().length+' đơn trong kỳ đã chọn</p></div><button type="button" class="link" data-act="goto" data-st="">Xem tất cả đơn'+SV.arrow+'</button></div>'+
    '<div class="tbl-wrap"><table><thead><tr><th>Khách hàng</th><th>Sản phẩm</th><th>Thời gian</th><th>Địa chỉ giao</th><th>Tổng</th><th>Trạng thái</th><th></th></tr></thead><tbody>'+
    (list.length?list.map(function(o){return rowHtml(o,false)}).join(''):'<tr><td colspan="7"><div class="empty">Chưa có đơn trong kỳ</div></td></tr>')+'</tbody></table></div>';
}


/* ====== v8: cảnh báo, biểu đồ, thống kê ====== */
function ageH(o){return (Date.now()-new Date(o.createdAt).getTime())/36e5}
function specialMatch(o,k){
  if(k==='pendingOld')return o.status==='pending'&&ageH(o)>12;
  if(k==='prepOld')return o.status==='preparing'&&ageH(o)>48;
  if(k==='shipOld')return o.status==='shipping'&&ageH(o)>120;
  return true;
}
var SP_LABEL={pendingOld:'Đơn chờ xác nhận quá 12 giờ',prepOld:'Đơn chuẩn bị quá 2 ngày',shipOld:'Đơn đang giao quá 5 ngày — cần đối soát'};
function renderSpChip(){
  var el=document.getElementById('spChip');if(!el)return;
  el.innerHTML=window._special?'<span class="spchip">🔎 '+escapeHtml(SP_LABEL[window._special]||'')+'<button type="button" data-act="clearsp">✕ Bỏ lọc</button></span>':'';
}
function renderSide(){
  var el=document.getElementById('sideToday');if(!el)return;
  var now=new Date(),n=0,rev=0,pend=0;
  allOrders.forEach(function(o){if(o.status==='pending')pend++;if(sameDay(new Date(o.createdAt),now)&&o.status!=='cancelled'){n++;rev+=Number(o.total||0)}});
  el.innerHTML='<div class="sc-t">Hôm nay</div><div class="sc-r"><span>Đơn mới</span><b>'+n+'</b></div><div class="sc-r"><span>Doanh thu</span><b>'+money(rev)+'đ</b></div><div class="sc-r"><span>Chờ xác nhận</span><b class="warn">'+pend+'</b></div>';
  var art=document.getElementById('sideArt');if(art&&!art.firstChild)art.innerHTML=assetImg('jars.png','','','');
}
function renderAlerts(){
  var c={pendingOld:0,prepOld:0,shipOld:0};
  allOrders.forEach(function(o){['pendingOld','prepOld','shipOld'].forEach(function(k){if(specialMatch(o,k)&&o.status!==undefined&&((k==='pendingOld'&&o.status==='pending')||(k==='prepOld'&&o.status==='preparing')||(k==='shipOld'&&o.status==='shipping')))c[k]++})});
  var list=rangeList(),canc=list.filter(function(o){return o.status==='cancelled'}).length,rate=list.length?Math.round(canc/list.length*1000)/10:0;
  function tile(n,t,sub,cls,attrs){return '<div class="al '+(n>0?cls:'ok')+'" '+attrs+'><div class="n">'+n+'</div><div><div class="t">'+t+'</div><div class="s">'+sub+'</div></div></div>'}
  var all0=!c.pendingOld&&!c.prepOld&&!c.shipOld;
  document.getElementById('ovAlerts').innerHTML=
    '<div class="card-head"><div><h3>Cần xử lý ngay</h3><p>'+(all0?'Không có đơn nào bị chậm — mọi thứ đang ổn ✔':'Các đơn đang chậm tiến độ, bấm vào để xem danh sách')+'</p></div></div>'+
    '<div class="alerts">'+
    tile(c.pendingOld,'Chờ xác nhận quá 12 giờ','Gọi khách / xác nhận ngay','red','data-act="goto" data-st="" data-sp="pendingOld"')+
    tile(c.prepOld,'Chuẩn bị quá 2 ngày','Kiểm tra hàng / đóng gói','hot','data-act="goto" data-st="" data-sp="prepOld"')+
    tile(c.shipOld,'Đang giao quá 5 ngày','Đối soát với đơn vị vận chuyển','hot','data-act="goto" data-st="" data-sp="shipOld"')+
    tile(canc,'Đơn hủy trong kỳ','Tỷ lệ hủy '+rate+'%','hot','data-act="goto" data-st="cancelled" data-sp=""')+
    '</div>';
}
function renderSpark(){
  var host=document.getElementById('ovHero');if(!host)return;
  var DAY=864e5,days=30,endMs=startOfDay(new Date());
  if(rangeMode==='today'||rangeMode==='7d')days=7;
  else if(rangeMode==='custom'&&fromTs&&toTs){days=Math.max(2,Math.min(60,Math.round((toTs-fromTs)/DAY)+1));endMs=startOfDay(new Date(toTs))}
  var startMs=endMs-(days-1)*DAY,ser=[],cnt=[];
  for(var i=0;i<days;i++){ser.push(0);cnt.push(0)}
  allOrders.forEach(function(o){if(o.status==='cancelled')return;var idx=Math.round((startOfDay(new Date(o.createdAt))-startMs)/DAY);if(idx>=0&&idx<days){ser[idx]+=Number(o.total||0);cnt[idx]++}});
  var max=Math.max.apply(null,ser.concat([1])),W=400,H=96,step=W/(days-1),pts=ser.map(function(v,i){return [i*step,H-6-(v/max)*(H-16)]});
  var line=pts.map(function(p,i){return (i?'L':'M')+p[0].toFixed(1)+' '+p[1].toFixed(1)}).join(' ');
  var area=line+' L'+W+' '+H+' L0 '+H+' Z';
  var hov=pts.map(function(p,i){var d=new Date(startMs+i*DAY);return '<rect x="'+Math.max(0,p[0]-step/2).toFixed(1)+'" y="0" width="'+step.toFixed(1)+'" height="'+H+'" fill="transparent"><title>'+pad2(d.getDate())+'/'+pad2(d.getMonth()+1)+' · '+cnt[i]+' đơn · '+money(ser[i])+'đ</title></rect>'}).join('');
  var peakI=ser.indexOf(Math.max.apply(null,ser)),pk=pts[peakI];
  var d0=new Date(startMs),d1=new Date(endMs);
  var html='<div class="hero-chart"><div class="hc-title"><span>Doanh thu theo ngày · '+days+' ngày</span><b>Cao nhất '+money(Math.max.apply(null,ser))+'đ</b></div>'+
    '<svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none"><defs><linearGradient id="hcg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#f97316" stop-opacity=".45"/><stop offset="100%" stop-color="#f97316" stop-opacity="0"/></linearGradient></defs>'+
    '<path d="'+area+'" fill="url(#hcg)"/><path d="'+line+'" fill="none" stroke="#ea580c" stroke-width="2.4" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>'+
    (max>1?'<line x1="'+pk[0].toFixed(1)+'" y1="'+pk[1].toFixed(1)+'" x2="'+pk[0].toFixed(1)+'" y2="'+H+'" stroke="#c2410c" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>':'')+hov+'</svg>'+
    '<div class="hc-axis"><span>'+pad2(d0.getDate())+'/'+pad2(d0.getMonth()+1)+'</span><span>'+pad2(d1.getDate())+'/'+pad2(d1.getMonth()+1)+'</span></div></div>';
  var m=host.querySelector('.minis');if(m)m.insertAdjacentHTML('beforebegin',html);
}
function renderStatus(){
  var list=rangeList(),keys=['pending','preparing','shipping','completed','cancelled'],col={pending:'#f59e0b',preparing:'#3b82f6',shipping:'#8b5cf6',completed:'#16a34a',cancelled:'#ef4444'},c={};
  keys.forEach(function(k){c[k]=0});list.forEach(function(o){if(c[o.status]!=null)c[o.status]++});
  var total=list.length||1,R=54,C=2*Math.PI*R,cum=0,segs='';
  keys.forEach(function(k){if(!c[k])return;var len=c[k]/total*C;segs+='<circle cx="70" cy="70" r="'+R+'" fill="none" stroke="'+col[k]+'" stroke-width="18" stroke-dasharray="'+len.toFixed(2)+' '+(C-len).toFixed(2)+'" stroke-dashoffset="'+(-cum).toFixed(2)+'" transform="rotate(-90 70 70)"/>';cum+=len});
  if(!list.length)segs='<circle cx="70" cy="70" r="'+R+'" fill="none" stroke="#f3e6da" stroke-width="18"/>';
  var lg=keys.map(function(k){return '<div><i style="background:'+col[k]+'"></i><span>'+(STATUS_LABEL[k]||k)+'</span><b>'+c[k]+'</b><em>'+Math.round(c[k]/total*100)+'%</em></div>'}).join('');
  document.getElementById('ovStatus').innerHTML=
    '<div class="card-head"><div><h3>Trạng thái đơn</h3><p>Tỷ lệ theo kỳ đã chọn</p></div></div>'+
    '<div class="donut-wrap"><div class="donut"><svg viewBox="0 0 140 140">'+segs+'</svg><div class="mid"><b>'+list.length+'</b><span>đơn</span></div></div><div class="lg">'+lg+'</div></div>';
}
function provinceOf(o){
  var a=String((o.shippingInfo||{}).address||'').split(',');var p=(a[a.length-1]||'').trim();
  ['Thành phố ','Tỉnh ','TP. ','TP '].forEach(function(x){if(p.indexOf(x)===0)p=p.slice(x.length).trim()});
  return p||'Không rõ';
}
function renderRegion(){
  var list=rangeList().filter(function(o){return o.status!=='cancelled'}),agg={};
  list.forEach(function(o){var k=provinceOf(o);agg[k]=(agg[k]||0)+1});
  var rows=Object.keys(agg).map(function(k){return [k,agg[k]]}).sort(function(a,b){return b[1]-a[1]}).slice(0,6),max=rows.length?rows[0][1]:1;
  document.getElementById('ovRegion').innerHTML=
    '<div class="card-head"><div><h3>Khu vực đặt nhiều</h3><p>Top tỉnh / thành theo số đơn</p></div></div>'+
    (rows.length?rows.map(function(r){return '<div class="hb" style="grid-template-columns:minmax(70px,130px) 1fr 38px"><div class="nm" title="'+escapeHtml(r[0])+'">'+escapeHtml(r[0])+'</div><div class="tr"><i style="width:'+Math.max(6,Math.round(r[1]/max*100))+'%"></i></div><div class="vl">'+r[1]+'</div></div>'}).join(''):'<div class="kempty">Chưa có dữ liệu.</div>');
}
function renderVip(){
  var list=rangeList().filter(function(o){return o.status!=='cancelled'}),agg={};
  list.forEach(function(o){var s=o.shippingInfo||{},k=s.phone||s.fullName||o.id;if(!agg[k])agg[k]={name:s.fullName||'—',phone:s.phone||'',n:0,sum:0};agg[k].n++;agg[k].sum+=Number(o.total||0)});
  var rows=Object.keys(agg).map(function(k){return agg[k]}).sort(function(a,b){return b.sum-a.sum}).slice(0,5);
  document.getElementById('ovVip').innerHTML=
    '<div class="card-head"><div><h3>Khách hàng thân thiết</h3><p>Top chi tiêu trong kỳ</p></div></div>'+
    (rows.length?rows.map(function(r,i){return '<div class="vip"><div class="rk">'+(i+1)+'</div>'+avatarHtml(r.name,'sm')+'<div class="m"><div class="n">'+escapeHtml(r.name)+'</div><div class="p">'+escapeHtml(r.phone)+' · '+r.n+' đơn</div></div><div class="v">'+money(r.sum)+'đ</div></div>'}).join(''):'<div class="kempty">Chưa có dữ liệu.</div>');
}
/* ====== Sắp xếp, toast, cập nhật hàng loạt ====== */
var sortKey='',sortDir=-1;
function sortList(list){
  var i1=document.getElementById('sTime'),i2=document.getElementById('sTotal');
  if(i1)i1.textContent=sortKey==='time'?(sortDir>0?'▲':'▼'):'';
  if(i2)i2.textContent=sortKey==='total'?(sortDir>0?'▲':'▼'):'';
  if(!sortKey)return list;
  return list.slice().sort(function(a,b){var x=sortKey==='time'?new Date(a.createdAt).getTime():Number(a.total||0),y=sortKey==='time'?new Date(b.createdAt).getTime():Number(b.total||0);return (x-y)*sortDir});
}
var _toastT=null;
function toast(msg,sticky){var t=document.getElementById('toast');t.textContent=msg;t.classList.add('show');clearTimeout(_toastT);if(!sticky)_toastT=setTimeout(function(){t.classList.remove('show')},3400)}
async function bulkStatus(st){
  var ids=Object.keys(selected);if(!ids.length)return;
  if(!confirm('Chuyển '+ids.length+' đơn sang "'+(STATUS_LABEL[st]||st)+'"?'))return;
  var pwd=getPwd();if(!pwd){logout();return}
  var ok=0,fail=0;
  for(var i=0;i<ids.length;i++){
    toast('Đang cập nhật '+(i+1)+'/'+ids.length+'...',true);
    try{var r=await fetch('/api/orders/'+encodeURIComponent(ids[i])+'/status',{method:'PATCH',headers:{'Content-Type':'application/json','x-admin-password':pwd},body:JSON.stringify({status:st})});if(r.ok)ok++;else fail++}catch(e){fail++}
  }
  selected={};await loadOrders(true);toast('Đã cập nhật '+ok+' đơn'+(fail?' · lỗi '+fail:''));
}
(function(){
  var b=document.querySelector('.brand-badge');if(!b)return;
  var im=new Image();im.alt='';
  im.onload=function(){b.classList.add('has-logo');b.textContent='';b.appendChild(im)};
  im.onerror=function(){if(!im.getAttribute('data-t')){im.setAttribute('data-t','1');im.src=GH_ASSETS+'/logo.png'}};
  im.src=(ASSET_BASE||'')+'/admin-assets/logo.png';
})();
setInterval(function(){
  if(document.hidden)return;
  if(document.getElementById('app').style.display==='none')return;
  if(document.getElementById('orderDetailBox').classList.contains('show')||document.getElementById('capModal').classList.contains('show'))return;
  loadOrders(true);
},60000);

function renderDash(){renderHero();renderCal();renderAlerts();renderStrip();renderBars();renderKanban();renderStatus();renderRegion();renderVip();renderRecent()}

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

  var totalQty=0;
  var rows=items.length?items.map(function(i,idx){
    var q=Number(i.quantity||1);totalQty+=q;
    var unit=Number(i.price||0),line=unit*q;
    var weight=i.weight||i.unit||'';
    return '<tr>'+
      '<td class="col-stt">'+(idx+1)+'</td>'+
      '<td class="col-name">'+escapeHtml(i.name||'Sản phẩm')+(weight?'<small>Quy cách: '+escapeHtml(String(weight))+'</small>':'')+'</td>'+
      '<td class="col-qty">'+q+'</td>'+
      '<td class="col-unit">'+money(unit)+'đ</td>'+
      '<td class="col-price">'+money(line)+'đ</td>'+
    '</tr>';
  }).join(''):'<tr><td colspan="5" style="color:#888;text-align:center">Không có sản phẩm</td></tr>';
  var pm=o.paymentMethod||'COD';
  var pmLabel=(pm==='COD')?'Thanh toán khi nhận hàng (COD)':String(pm);
  var track=o.trackingCode||o.billCode||o.jntBillCode||o.trackingNumber||'';
  var viW=['không','một','hai','ba','bốn','năm','sáu','bảy','tám','chín'];
  function w3(n,full){var t=Math.floor(n/100),c=Math.floor(n%100/10),d=n%10,r='';
    if(t>0||full){r+=viW[t]+' trăm'}
    if(c>1){r+=(r?' ':'')+viW[c]+' mươi';if(d===1)r+=' mốt';else if(d===5)r+=' lăm';else if(d>0)r+=' '+viW[d]}
    else if(c===1){r+=(r?' ':'')+'mười';if(d===5)r+=' lăm';else if(d>0)r+=' '+viW[d]}
    else if(d>0){if(r||full)r+=' lẻ';r+=(r?' ':'')+viW[d]}
    return r}
  function moneyWords(n){n=Math.round(Math.abs(Number(n)||0));if(!n)return 'Không đồng';
    var u=['',' nghìn',' triệu',' tỷ'],gs=[];
    while(n>0){gs.push(n%1000);n=Math.floor(n/1000)}
    var out=[];
    for(var i=gs.length-1;i>=0;i--){if(gs[i]>0)out.push(w3(gs[i],i<gs.length-1)+u[i])}
    var r=out.join(' ');
    return r.charAt(0).toUpperCase()+r.slice(1)+' đồng'}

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
        '<div class="inv-row"><span class="k">Họ &amp; tên:</span><span class="v">'+escapeHtml(s.fullName||'—')+'</span></div>'+
        '<div class="inv-row"><span class="k">Số điện thoại:</span><span class="v">'+escapeHtml(s.phone||'—')+'</span></div>'+
        '<div class="inv-row"><span class="k">Địa chỉ nhận:</span><span class="v">'+escapeHtml(s.address||'—')+'</span></div>'+
      '</div>'+
      '<div class="inv-box">'+
        '<h4>Chi tiết đơn hàng</h4>'+
        '<div class="inv-row"><span class="k">Ngày đặt:</span><span class="v">'+dateStr+'</span></div>'+
        '<div class="inv-row"><span class="k">Giờ đặt:</span><span class="v">'+timeStr+'</span></div>'+
        '<div class="inv-row"><span class="k">Kênh đặt:</span><span class="v">Zalo Mini App</span></div>'+
        '<div class="inv-row"><span class="k">Ghi chú:</span><span class="v">'+escapeHtml(o.note||'Không có')+'</span></div>'+
      '</div>'+
    '</div>'+
    '<table class="inv-table">'+
      '<thead><tr>'+
        '<th class="col-stt">STT</th>'+
        '<th class="col-name">Sản phẩm</th>'+
        '<th class="col-qty">SL</th>'+
        '<th class="col-unit">Đơn giá</th>'+
        '<th class="col-price">Thành tiền</th>'+
      '</tr></thead>'+
      '<tbody>'+rows+'</tbody>'+
    '</table>'+
    '<div class="inv-sums">'+
      '<div class="row"><span>Tạm tính ('+totalQty+' sản phẩm)</span><span>'+money(sub)+'đ</span></div>'+
      '<div class="row"><span>Phí vận chuyển</span><span>'+money(ship)+'đ</span></div>'+
      voucherRow+
    '</div>'+
    '<div class="inv-total">'+
      '<span>Tổng thanh toán</span><span>'+money(total)+'đ</span>'+
    '</div>'+
    '<div class="inv-words">Bằng chữ: <b>'+moneyWords(total)+'</b></div>'+
    '<div class="inv-bottom">'+
      '<div class="inv-pay">'+
        '<h4>Thông tin thanh toán &amp; vận chuyển</h4>'+
        '<p>Mã đơn hàng: <b>'+escapeHtml(o.id)+'</b></p>'+
        '<p>Hình thức: <span class="pill">'+escapeHtml(pm==='COD'?'COD – thu tiền khi nhận':pmLabel)+'</span></p>'+
        '<p>Đơn vị vận chuyển: J&amp;T Express'+(track?' · Mã vận đơn: <b>'+escapeHtml(String(track))+'</b>':'')+'</p>'+
        '<p>Tình trạng đơn hàng: <b>'+escapeHtml(statusLabel)+'</b></p>'+
      '</div>'+
      assetImg('stamp.png','inv-stamp-img','Gian hàng chính hãng')+
    '</div>'+
    '</div>'+
    '<div class="inv-thanks-wrap"><div class="inv-thanks">Cảm ơn quý khách đã tin tưởng Thuộc Cô Ba! Vui lòng quay video khi mở hàng để được hỗ trợ đổi trả nhanh nhất. Hotline: <b style="white-space:nowrap">0977322861</b></div></div>'+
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
var selected={},showN=50;
function selCount(){return Object.keys(selected).length}
function syncQ(){var g=document.getElementById('gq'),q=document.getElementById('q');if(g&&q&&g.value!==q.value)g.value=q.value}
function globalSearch(v){document.getElementById('q').value=v;showN=50;if(document.getElementById('viewOrders').classList.contains('hidden'))showView('orders');else applyFilters()}
function updateBulkBar(){
  var n=selCount();
  document.getElementById('bulkN').textContent=n;
  document.getElementById('bulkBar').classList.toggle('show',n>0);
  var list=filteredList(),all=document.getElementById('chkAll');
  if(all){var k=list.filter(function(o){return selected[o.id]}).length;all.checked=list.length>0&&k===list.length;all.indeterminate=k>0&&k<list.length}
}
function toggleSel(id,on){if(on)selected[id]=1;else delete selected[id];var tr=document.querySelector('tr[data-row="'+id+'"]');if(tr)tr.classList.toggle('sel',!!on);updateBulkBar()}
function toggleAllSel(on){filteredList().forEach(function(o){if(on)selected[o.id]=1;else delete selected[o.id]});if(document.getElementById('viewOrders').classList.contains('hidden'))showView('orders');else applyFilters()}
function clearSel(){selected={};applyFilters()}
function rowHtml(o,withChk){
  var s=o.shippingInfo||{},st=o.status||'pending',id=escapeHtml(o.id);
  var d=o.createdAt?new Date(o.createdAt):null;
  var time=d?('<b style="font-weight:700">'+d.toLocaleTimeString('vi-VN',{hour:'2-digit',minute:'2-digit'})+'</b><div class="muted">'+d.toLocaleDateString('vi-VN')+'</div>'):'—';
  var tags='';
  if(o.note)tags+='<br/><span class="tag">📝 '+escapeHtml(o.note)+'</span>';
  if(st==='cancelled'&&o.cancelReason)tags+='<br/><span class="tag bad">Hủy: '+escapeHtml(o.cancelReason)+'</span>';
  var prods=(o.items||[]).map(function(i){return escapeHtml(String(i.name||'SP'))+' ×'+(i.quantity||1)}).join('<br/>')||'—';
  return '<tr'+(withChk?' data-row="'+id+'"':'')+' class="'+(withChk&&selected[o.id]?'sel':'')+'">'+
    (withChk?'<td class="col-chk"><input type="checkbox" class="chk rowchk" data-id="'+id+'"'+(selected[o.id]?' checked':'')+'/></td>':'')+
    '<td><div class="emp">'+avatarHtml(s.fullName)+'<div><div class="nm" data-act="view" data-id="'+id+'">'+escapeHtml(s.fullName||'—')+'</div><div class="id">'+escapeHtml(s.phone||'')+' · <u data-act="view" data-id="'+id+'">'+id+'</u></div></div></div></td>'+
    '<td class="td-prod">'+prods+tags+'</td>'+
    '<td>'+time+'</td>'+
    '<td><div class="td-loc">'+SV.pin+'<span title="'+escapeHtml(regionOf(o))+'">'+escapeHtml(regionOf(o))+'</span></div></td>'+
    '<td><div class="money">'+money(o.total)+'đ</div><span class="pm">'+escapeHtml(o.paymentMethod||'COD')+'</span></td>'+
    '<td><span class="badge '+st+'">'+(STATUS_LABEL[st]||st)+'</span></td>'+
    '<td><button type="button" class="dots" title="Thao tác" data-act="menu" data-id="'+id+'">'+SV.more+'</button></td></tr>';
}
function openRowMenu(btn,id){
  var old=document.getElementById('rowMenu');if(old)old.remove();
  var o=allOrders.find(function(x){return x.id===id});if(!o)return;
  var st=o.status;
  function it(act,stt,label,cls){return '<button type="button" class="'+(cls||'')+(stt&&stt===st?' cur':'')+'" data-act="'+act+'" data-id="'+escapeHtml(id)+'"'+(stt?' data-st="'+stt+'"':'')+'>'+label+'</button>'}
  var m=document.createElement('div');m.id='rowMenu';
  m.innerHTML=it('view','','🧾 Xem hoá đơn')+it('shot','','📷 Chụp ảnh hoá đơn')+'<hr/>'+it('status','preparing','📦 Chuẩn bị hàng')+it('status','shipping','🚚 Đang giao')+it('status','completed','✅ Hoàn tất')+'<hr/>'+it('status','cancelled','✕ Hủy đơn','danger');
  document.body.appendChild(m);
  var r=btn.getBoundingClientRect(),mh=m.offsetHeight,mw=m.offsetWidth;
  var top=r.bottom+6;if(top+mh>window.innerHeight-8)top=Math.max(8,r.top-mh-6);
  m.style.top=top+'px';m.style.left=Math.max(8,Math.min(window.innerWidth-mw-8,r.right-mw))+'px';
}
function applyFilters(){
  var list=sortList(filteredList());renderStats(list);syncQ();renderSpChip();
  var labelMap={today:'Hôm nay','7d':'7 ngày','30d':'30 ngày',all:'Tất cả',custom:'Tùy chọn'};
  document.getElementById('filterInfo').textContent=' · '+(labelMap[rangeMode]||'')+' · '+list.length+'/'+allOrders.length;
  var tbody=document.getElementById('tbody');
  if(!list.length){tbody.innerHTML='<tr><td colspan="8"><div class="empty"><div class="big">🗂️</div>Không có đơn trong bộ lọc</div></td></tr>';document.getElementById('moreBar').innerHTML='';updateBulkBar();if(!document.getElementById('viewDash').classList.contains('hidden'))renderDash();return}
  tbody.innerHTML=list.slice(0,showN).map(function(o){return rowHtml(o,true)}).join('');
  document.getElementById('moreBar').innerHTML=list.length>showN?'<button type="button" class="btn-ghost" data-act="more">Hiển thị thêm '+Math.min(50,list.length-showN)+' đơn · còn '+(list.length-showN)+'</button>':'';
  updateBulkBar();
  if(!document.getElementById('viewDash').classList.contains('hidden'))renderDash();
}

/* ====== Sự kiện (ủy quyền) ====== */
document.addEventListener('click',function(e){
  var menu=document.getElementById('rowMenu');
  var t=e.target.closest?e.target.closest('[data-act]'):null;
  var act=t?t.getAttribute('data-act'):'';
  if(menu&&!(e.target.closest&&e.target.closest('#rowMenu'))&&act!=='menu')menu.remove();
  if(!t)return;
  var id=t.getAttribute('data-id');
  if(act==='menu'){openRowMenu(t,id);return}
  var m2=document.getElementById('rowMenu');if(m2&&m2.contains(t))m2.remove();
  if(act==='view')openOrderDetail(id);
  else if(act==='status')setStatus(id,t.getAttribute('data-st'));
  else if(act==='shot')shotOne(id);
  else if(act==='goto'){document.getElementById('statusFilter').value=t.getAttribute('data-st')||'';window._special=t.getAttribute('data-sp')||'';showN=50;showView('orders')}
  else if(act==='clearsp'){window._special='';applyFilters()}
  else if(act==='sort'){var k=t.getAttribute('data-k');if(sortKey===k)sortDir=-sortDir;else{sortKey=k;sortDir=-1}applyFilters()}
  else if(act==='more'){showN+=50;applyFilters()}
  else if(act==='calnav'){calM+=Number(t.getAttribute('data-d'));if(calM<0){calM=11;calY--}if(calM>11){calM=0;calY++}renderCal()}
  else if(act==='day'){var dv=t.getAttribute('data-d');document.getElementById('fromDate').value=dv;document.getElementById('toDate').value=dv;document.getElementById('statusFilter').value='';window._special='';showN=50;showView('orders');setRange('custom')}
});
document.addEventListener('keydown',function(e){if(e.key==='Escape'){var m=document.getElementById('rowMenu');if(m)m.remove()}});
window.addEventListener('scroll',function(){var m=document.getElementById('rowMenu');if(m)m.remove()},true);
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
async function loadOrders(silent){
  try{
    var res=await fetch('/api/orders');var data=await res.json();var lu=document.getElementById('lastUpdated');if(!res.ok||!Array.isArray(data)){lu.textContent='⚠ Không kết nối được cơ sở dữ liệu ('+((data&&data.error)||'lỗi máy chủ')+') · '+new Date().toLocaleTimeString('vi-VN');lu.style.color='#dc2626';lu.style.fontWeight='700';return}lu.style.color='';lu.style.fontWeight='';
    var prev=window._ids||null;allOrders=data;
    var ids={};data.forEach(function(o){ids[o.id]=1});
    if(prev){var nn=0;data.forEach(function(o){if(!prev[o.id])nn++});if(nn>0)toast('🔔 Có '+nn+' đơn mới!')}
    window._ids=ids;
    document.getElementById('lastUpdated').textContent='Cập nhật '+new Date().toLocaleString('vi-VN')+' · '+allOrders.length+' đơn toàn hệ thống · tự làm mới mỗi 60 giây';
    applyFilters();
  }catch(e){if(!silent)alert('Không tải được đơn: '+e.message)}
}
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


function buildMam(){
  var tray=document.getElementById('mamTray'),box=document.getElementById('mam'),bg=document.getElementById('mamBg');
  if(!tray||!box||tray.firstChild)return;
  function layers(n,side,top,z0,gap){var h='';for(var k=0;k<n;k++){h+='<div class="m-l" style="transform:translateZ('+(z0+k*gap)+'px);background:'+(k<n-1?side:top)+'"></div>'}return h}
  function ring(z,hole,bg){return '<div class="m-l" style="transform:translateZ('+z+'px);background:radial-gradient(closest-side,transparent '+hole+'%,'+bg+' '+(hole+1.2)+'%)"></div>'}
  function U(l,t,w,h,bg,ex){return '<u style="left:'+l+'%;top:'+t+'%;width:'+w+'%;height:'+h+'%;background:'+bg+';'+(ex||'')+'"></u>'}
  var G='#6aa84f';
  var html='<div class="m-shadow"></div>';
  html+=layers(7,'linear-gradient(#a8741f,#5a360c)','',0,1.6);
  html+='<div class="m-l" style="transform:translateZ(11px);background:conic-gradient(from 20deg,#e8b25a,#fff0b8,#c98a2e,#f6d27e,#a9701c,#f2c76a,#e8b25a)"></div>';
  html+='<div class="m-l" style="transform:translateZ(11.5px);inset:5%;background:radial-gradient(circle at 40% 35%,#f7e1a3,#d9a441 62%,#b9812a);box-shadow:inset 0 0 0 3px rgba(120,70,10,.4),inset 0 7px 14px rgba(255,255,255,.35)"></div>';
  html+='<div class="m-l" style="transform:translateZ(11.8px);inset:12%;border-radius:50%;box-shadow:inset 0 0 0 1.5px rgba(120,70,10,.35),0 0 0 1px rgba(255,235,170,.4)"></div>';
  var steam='<div class="m-steam"><i></i><i></i><i></i></div>';
  var side='linear-gradient(#e9e1d2,#b9ad95)',lip='#f7f2e8';
  var RICE='radial-gradient(ellipse at center,#fffefa 0 1.7px,transparent 2.2px) 0 0/6px 5px,radial-gradient(ellipse at center,#e9e0cd 0 1.3px,transparent 1.9px) 3px 2.5px/6px 5px,radial-gradient(circle at 42% 32%,#fff,#efe7d4 82%)';
  var D=[
   {n:'canh',x:112,y:100,w:116,h:116,d:0,deep:9,steam:1,
    food:'radial-gradient(circle at 40% 35%,#f3dc8e,#c99a3a 78%)',
    inner:U(18,22,24,13,'linear-gradient(#f0502e,#b62411)','border-radius:50% 50% 45% 45%;transform:rotate(-24deg)')+U(52,50,23,13,'linear-gradient(#f0502e,#b62411)','border-radius:50% 50% 45% 45%;transform:rotate(30deg)')+U(30,64,22,12,'linear-gradient(#f0502e,#b62411)','border-radius:50% 50% 45% 45%;transform:rotate(8deg)')+U(46,20,20,12,'linear-gradient(#8ccf5a,#3f8f2a)','border-radius:0 90% 0 90%;transform:rotate(20deg)')+U(62,28,16,10,'linear-gradient(#8ccf5a,#3f8f2a)','border-radius:0 90% 0 90%;transform:rotate(-30deg)')+U(14,52,17,10,'linear-gradient(#8ccf5a,#3f8f2a)','border-radius:0 90% 0 90%;transform:rotate(60deg)')+U(40,38,10,10,'rgba(255,255,255,.28)','border-radius:50%;border:1px solid rgba(255,255,255,.6)')+U(64,60,8,8,'rgba(255,255,255,.25)','border-radius:50%;border:1px solid rgba(255,255,255,.55)')+U(24,40,5,7,'#2f7d1f','border-radius:40%')+U(56,70,5,7,'#2f7d1f','border-radius:40%')+U(70,44,5,7,'#2f7d1f','border-radius:40%')},
   {n:'com1',x:252,y:88,w:70,h:70,d:.6,deep:7,steam:1,dome:RICE,food:'radial-gradient(circle,#e8e0cf,#cfc4aa)',inner:''},
   {n:'com2',x:232,y:176,w:64,h:64,d:1.1,deep:7,steam:1,dome:RICE,food:'radial-gradient(circle,#e8e0cf,#cfc4aa)',inner:''},
   {n:'ca',x:6,y:92,w:108,h:78,d:1.6,deep:3,steam:1,
    food:'radial-gradient(ellipse at 42% 38%,#a9652a,#4a220a 82%)',
    inner:U(12,22,58,32,'linear-gradient(170deg,#e0a24e,#9b5a22 55%,#6d3a12)','border-radius:62% 38% 42% 58%/60% 52% 48% 40%;transform:rotate(-10deg);box-shadow:0 3px 4px rgba(0,0,0,.45)')+U(66,18,22,18,'#9b5a22','clip-path:polygon(0 50%,100% 0,78% 50%,100% 100%);transform:rotate(-10deg)')+U(22,28,6,8,'#2b1405','border-radius:50%')+U(20,60,56,30,'linear-gradient(170deg,#d99840,#8c4f1d 55%,#5f3010)','border-radius:60% 40% 40% 60%/55% 55% 45% 45%;transform:rotate(7deg);box-shadow:0 3px 4px rgba(0,0,0,.45)')+U(76,64,20,16,'#8c4f1d','clip-path:polygon(0 50%,100% 0,78% 50%,100% 100%);transform:rotate(7deg)')+U(30,66,6,8,'#2b1405','border-radius:50%')+U(46,16,10,10,'radial-gradient(circle,#ffd24a 0 28%,#e5321d 32%)','border-radius:50%')+U(52,52,9,9,'radial-gradient(circle,#ffd24a 0 28%,#e5321d 32%)','border-radius:50%')+U(36,48,6,6,'#2f9a2f','border-radius:40%')+U(70,44,6,6,'#2f9a2f','border-radius:40%')},
   {n:'rau',x:114,y:14,w:88,h:88,d:2.2,deep:4,steam:0,food:'radial-gradient(circle at 40% 35%,#6fb83f,#2f7a1d 82%)',
    inner:U(12,40,40,15,'linear-gradient(#a6e06a,#3e9028)','border-radius:0 100% 0 100%;transform:rotate(-30deg)')+U(44,22,40,15,'linear-gradient(#a6e06a,#3e9028)','border-radius:0 100% 0 100%;transform:rotate(20deg)')+U(40,56,40,15,'linear-gradient(#a6e06a,#3e9028)','border-radius:0 100% 0 100%;transform:rotate(-5deg)')+U(18,18,34,13,'linear-gradient(#8fd052,#2f8a22)','border-radius:0 100% 0 100%;transform:rotate(50deg)')+U(30,36,44,4,'linear-gradient(90deg,#d9f2a8,#8cc75a)','border-radius:4px;transform:rotate(-14deg)')+U(22,64,40,4,'linear-gradient(90deg,#d9f2a8,#8cc75a)','border-radius:4px;transform:rotate(18deg)')},
   {n:'thit',x:222,y:14,w:76,h:76,d:2.8,deep:4,steam:0,food:'radial-gradient(circle at 40% 35%,#fbf3ea,#e9dccb 82%)',
    inner:U(14,16,66,22,'linear-gradient(#ffd9cc 0 18%,#f6a58f 20%,#e98772 78%,#fff0e6 82%)','border-radius:40%;transform:rotate(-6deg);box-shadow:0 2px 3px rgba(0,0,0,.3)')+U(18,38,66,22,'linear-gradient(#ffd9cc 0 18%,#f6a58f 20%,#e98772 78%,#fff0e6 82%)','border-radius:40%;transform:rotate(3deg);box-shadow:0 2px 3px rgba(0,0,0,.3)')+U(14,60,66,22,'linear-gradient(#ffd9cc 0 18%,#f6a58f 20%,#e98772 78%,#fff0e6 82%)','border-radius:40%;transform:rotate(-4deg);box-shadow:0 2px 3px rgba(0,0,0,.3)')},
   {n:'mam',x:112,y:226,w:56,h:56,d:3.3,deep:6,steam:0,food:'radial-gradient(circle at 40% 35%,#ff9a62,#c93d16 82%)',
    inner:'<i style="left:0;top:0;width:100%;height:100%;border-radius:50%;background:radial-gradient(circle,#ffc79a 0 1px,transparent 1.6px) 0 0/5px 5px,radial-gradient(circle,#8a1d0a 0 1px,transparent 1.6px) 2px 2px/5px 5px"></i>'+U(30,26,16,16,'radial-gradient(circle,#ffd24a 0 26%,#e5321d 30%)','border-radius:50%')+U(52,52,15,15,'radial-gradient(circle,#ffd24a 0 26%,#e5321d 30%)','border-radius:50%')},
   {n:'dua',x:186,y:236,w:48,h:48,d:3.8,deep:4,steam:0,food:'radial-gradient(circle at 40% 35%,#f4e8a0,#c9b24a 82%)',
    inner:U(16,22,30,14,'linear-gradient(#f6f0b0,#cdbb55)','border-radius:50%;transform:rotate(-20deg);border:1px solid #9fb64a')+U(40,44,30,14,'linear-gradient(#e8f0a0,#a7c04a)','border-radius:50%;transform:rotate(30deg);border:1px solid #8fa83a')+U(18,58,28,12,'linear-gradient(#f6f0b0,#cdbb55)','border-radius:50%;transform:rotate(10deg);border:1px solid #9fb64a')},
   {n:'trung',x:30,y:184,w:62,h:62,d:4.2,deep:3,steam:0,food:'radial-gradient(circle at 40% 35%,#ffffff,#ece3d2 82%)',
    inner:U(12,16,74,66,'radial-gradient(circle at 40% 35%,#fff,#f6f1e6)','border-radius:46% 54% 50% 50%/55% 45% 55% 45%;box-shadow:0 2px 4px rgba(0,0,0,.35)')+U(30,32,34,34,'radial-gradient(circle at 35% 30%,#ffe27a,#f2a20c 78%)','border-radius:50%;box-shadow:0 2px 3px rgba(120,60,0,.5)')}
  ];
  D.forEach(function(o){
    var g=o.deep>5?1.45:1.2,top=o.deep;
    var inner='<div class="m-l" style="background:#cfc4aa"></div>';for(var q=1;q<o.deep;q++){inner+=ring(q*g,76,'#d6ccb4')}
    var zr=o.deep*g;
    inner+=ring(zr,74,lip)+ring(zr+1.4,76,'#fffdf7')+ring(zr+2.6,78,'rgba(255,255,255,.95)');
    inner+='<div class="m-food" style="transform:translateZ('+(zr*0.45)+'px);inset:13%;background:'+o.food+'">'+o.inner+'</div>';
    if(o.dome)inner+='<div class="m-dome" style="transform:translateZ('+(zr+3)+'px);left:20%;top:16%;width:60%;height:60%;background:'+o.dome+'"></div>';
    html+='<div class="m-dish" style="left:'+o.x+'px;top:'+o.y+'px;width:'+o.w+'px;height:'+o.h+'px;animation-delay:-'+o.d+'s;transform:translateZ(14px)">'+inner+(o.steam?steam:'')+'</div>';
  });
  html+='<div class="m-stick" style="left:60px;top:292px;width:130px;transform:translateZ(15px) rotate(-8deg)"></div><div class="m-stick" style="left:64px;top:301px;width:130px;transform:translateZ(15px) rotate(-5deg)"></div>';
  html+='<div class="m-jar" style="left:12px;top:224px"><b></b><span></span><em>MẮM RUỐC</em></div>';
  tray.innerHTML=html;
  for(var i=0;i<14;i++){var f=document.createElement('span');f.className='mam-fl'+(i%3===0?' leaf':'');
    f.style.left=(8+Math.random()*84)+'%';f.style.top=(55+Math.random()*40)+'%';f.style.animationDuration=(6+Math.random()*6)+'s';f.style.animationDelay='-'+(Math.random()*8)+'s';bg.appendChild(f)}
  var tilt=document.getElementById('mamTilt');
  box.addEventListener('mousemove',function(e){var r=box.getBoundingClientRect(),px=(e.clientX-r.left)/r.width-.5,py=(e.clientY-r.top)/r.height-.5;
    tilt.style.setProperty('--mx',(px*16)+'deg');tilt.style.setProperty('--my',(-py*10)+'deg')});
  box.addEventListener('mouseleave',function(){tilt.style.setProperty('--mx','0deg');tilt.style.setProperty('--my','0deg')});
  var now=new Date(),h=now.getHours();
  var g=h<11?'Chào buổi sáng':h<14?'Chúc buổi trưa ngon miệng':h<18?'Chào buổi chiều':'Chào buổi tối';
  var dn=['Chủ nhật','Thứ hai','Thứ ba','Thứ tư','Thứ năm','Thứ sáu','Thứ bảy'];
  document.getElementById('mamChips').innerHTML='<b>'+g+', Cô Ba</b><b>'+dn[now.getDay()]+', '+now.getDate()+'/'+(now.getMonth()+1)+'/'+now.getFullYear()+'</b><b>Đặc sản Tam Quan</b>';
}
buildMam();
function startFireworks(ms){
  var cv=document.getElementById('fwCanvas');if(!cv)return;
  var ctx=cv.getContext('2d');if(!ctx)return;
  function fit(){cv.width=window.innerWidth;cv.height=window.innerHeight}
  fit();window.addEventListener('resize',fit);
  cv.style.display='block';
  var parts=[],rockets=[],t0=Date.now(),last=0,raf=0;
  var cols=['#f97316','#fb923c','#fbbf24','#ef4444','#ffffff','#fde68a','#34d399','#60a5fa'];
  function launch(){
    var x=cv.width*(0.12+Math.random()*0.76);
    rockets.push({x:x,y:cv.height,vx:(Math.random()-0.5)*1.4,vy:-(8+Math.random()*4)*(cv.height/800+0.4),ty:cv.height*(0.15+Math.random()*0.3),c:cols[Math.floor(Math.random()*cols.length)]});
  }
  function boom(r){
    var n=60+Math.floor(Math.random()*30),c2=cols[Math.floor(Math.random()*cols.length)];
    for(var i=0;i<n;i++){var a=Math.PI*2*i/n,sp=1.5+Math.random()*3.8;
      parts.push({x:r.x,y:r.y,vx:Math.cos(a)*sp,vy:Math.sin(a)*sp,life:1,d:0.012+Math.random()*0.012,c:Math.random()<0.6?r.c:c2})}
  }
  function frame(){
    var now=Date.now(),el=now-t0;
    ctx.globalCompositeOperation='destination-out';ctx.fillStyle='rgba(0,0,0,0.22)';ctx.fillRect(0,0,cv.width,cv.height);
    ctx.globalCompositeOperation='lighter';
    if(el<ms-900&&now-last>260){launch();if(Math.random()<0.5)launch();last=now}
    for(var i=rockets.length-1;i>=0;i--){var r=rockets[i];r.x+=r.vx;r.y+=r.vy;r.vy+=0.08;
      ctx.beginPath();ctx.fillStyle=r.c;ctx.arc(r.x,r.y,2.2,0,6.283);ctx.fill();
      if(r.vy>=-1||r.y<=r.ty){boom(r);rockets.splice(i,1)}}
    for(var k=parts.length-1;k>=0;k--){var p=parts[k];p.x+=p.vx;p.y+=p.vy;p.vy+=0.045;p.vx*=0.985;p.life-=p.d;
      if(p.life<=0){parts.splice(k,1);continue}
      ctx.globalAlpha=Math.max(p.life,0);ctx.beginPath();ctx.fillStyle=p.c;ctx.arc(p.x,p.y,2,0,6.283);ctx.fill();ctx.globalAlpha=1}
    if(el<ms||parts.length||rockets.length){if(el<ms+2500)raf=requestAnimationFrame(frame);else stop()}else stop();
  }
  function stop(){cancelAnimationFrame(raf);window.removeEventListener('resize',fit);ctx.clearRect(0,0,cv.width,cv.height);cv.style.display='none'}
  frame();
}
function ssoLogin(kind){
  var err=document.getElementById('loginErr');err.textContent='Đang chuyển đến '+(kind==='github'?'GitHub':'Zalo OA')+'...';
  fetch('/auth/providers').then(function(r){return r.json()}).then(function(p){
    if(!p[kind]){err.textContent=(kind==='github'?'GitHub':'Zalo OA')+' chưa được cấu hình trên máy chủ (xem hướng dẫn biến môi trường Railway).';return}
    location.href='/auth/'+kind;
  }).catch(function(){err.textContent='Không kết nối được máy chủ.'});
}
function copyText(t){try{navigator.clipboard.writeText(t);toast('Đã sao chép')}catch(e){}}
function fmtUp(sec){var d=Math.floor(sec/86400),h=Math.floor(sec%86400/3600),m=Math.floor(sec%3600/60);return (d?d+' ngày ':'')+h+' giờ '+m+' phút'}
var OPS={st:null,gh:null,t:0};
function loadOps(){
  var t0=Date.now();
  fetch('/api/status').then(function(r){return r.json()}).then(function(j){j.ms=Date.now()-t0;OPS.st=j;OPS.t=Date.now();renderOps()}).catch(function(){OPS.st={err:1};renderOps()});
  if(!OPS.gh){fetch('https://api.github.com/repos/onghoangdacsan-dot/thuoccoba-zalo-api/commits?per_page=1').then(function(r){return r.json()}).then(function(a){
    if(a&&a[0]){OPS.gh={sha:String(a[0].sha).slice(0,7),msg:String((a[0].commit&&a[0].commit.message)||'').split(String.fromCharCode(10))[0],date:a[0].commit&&a[0].commit.author&&a[0].commit.author.date}}
    renderOps()}).catch(function(){})}
}
function renderOps(){
  var el=document.getElementById('ovOps');if(!el)return;
  var s=OPS.st||{},ok=s.ok,base=location.origin;
  function row(k,v){return '<div><dt>'+k+'</dt><dd title="'+String(v).replace(/"/g,'')+'">'+v+'</dd></div>'}
  var rail='<div class="ops-t"><div class="oh"><div class="oi" style="background:#111827">R</div><div><h4>Railway</h4><span class="st'+(ok?'':' bad')+'"><i></i>'+(ok?'Hoạt động':(OPS.st?'Mất kết nối':'Đang kiểm tra'))+'</span></div></div><dl>'+
    row('Thời gian chạy',ok?fmtUp(s.uptime):'—')+row('Phản hồi API',ok?s.ms+' ms':'—')+
    row('Cơ sở dữ liệu',ok?(s.dbOk?('PostgreSQL · '+s.dbMs+' ms'):'Chưa kết nối'):'—')+row('Node.js',ok?s.node:'—')+
    '</dl><div class="oa"><a href="https://railway.com/dashboard" target="_blank" rel="noopener">Mở Railway</a></div></div>';
  var g=OPS.gh;
  var gh='<div class="ops-t"><div class="oh"><div class="oi" style="background:#24292f">GH</div><div><h4>GitHub</h4><span class="st'+(g?'':' mid')+'"><i></i>'+(g?'Đã đồng bộ':'Đang tải')+'</span></div></div><dl>'+
    row('Kho mã','thuoccoba-zalo-api')+row('Commit mới nhất',g?g.sha:'—')+row('Nội dung',g?g.msg:'—')+row('Cập nhật',g&&g.date?new Date(g.date).toLocaleString('vi-VN'):'—')+
    '</dl><div class="oa"><a href="https://github.com/onghoangdacsan-dot/thuoccoba-zalo-api" target="_blank" rel="noopener">Mở kho mã</a></div></div>';
  var zl='<div class="ops-t"><div class="oh"><div class="oi" style="background:#0068ff">Z</div><div><h4>Zalo Official Account</h4><span class="st'+(ok?'':' mid')+'"><i></i>'+(ok?'Đã kết nối Mini App':'Đang kiểm tra')+'</span></div></div><dl>'+
    row('Mini App ID',ok?s.miniAppId:'—')+row('Đăng nhập OA',ok?(s.zaloOA?'Đã bật':'Chưa cấu hình'):'—')+row('Notify URL','/api/zalo-notify')+row('Cập nhật trạng thái','cod-callback')+
    '</dl><div class="oa"><a href="https://oa.zalo.me" target="_blank" rel="noopener">OA Manager</a><a href="https://developers.zalo.me/apps" target="_blank" rel="noopener">Zalo Developers</a></div></div>';
  var api='<div class="ops-t"><div class="oh"><div class="oi" style="background:#f97316">API</div><div><h4>API Websites</h4><span class="st'+(ok?'':' bad')+'"><i></i>'+(ok?'Đang phục vụ':'Không phản hồi')+'</span></div></div><dl>'+
    row('Tên miền',location.host)+row('GET','/api/orders')+row('POST','/api/zalo-notify')+row('GET','/api/status')+
    '</dl><div class="oa"><button type="button" data-act="copy" data-v="'+base+'/api/zalo-notify">Chép Notify URL</button><a href="'+base+'/api/status" target="_blank" rel="noopener">Xem trạng thái</a></div></div>';
  el.innerHTML='<div class="card-head"><div><h3>Ứng dụng vận hành</h3><p>Tình trạng Railway · GitHub · Zalo OA · API'+(OPS.t?' · cập nhật '+new Date(OPS.t).toLocaleTimeString('vi-VN'):'')+'</p></div><button type="button" class="link" data-act="opsreload">Làm mới</button></div><div class="ops-grid">'+rail+gh+zl+api+'</div>';
}
document.addEventListener('click',function(e){
  var b=e.target.closest?e.target.closest('[data-act]'):null;if(!b)return;
  var a=b.getAttribute('data-act');
  if(a==='sso')ssoLogin(b.getAttribute('data-k'));
  else if(a==='copy')copyText(b.getAttribute('data-v'));
  else if(a==='opsreload'){OPS.gh=null;loadOps()}
  else if(a==='guardmin'){var g=document.getElementById('guard');if(!g)return;
    if(b.classList.contains('gimg')&&!g.classList.contains('min'))return;
    g.classList.toggle('min');try{sessionStorage.setItem('guard_min',g.classList.contains('min')?'1':'0')}catch(x){}}
});
(function(){
  var h=location.hash||'';
  if(h.indexOf('#sso=')===0||h.indexOf('#sso_err=')===0){
    var q={};h.slice(1).split('&').forEach(function(kv){var i=kv.indexOf('=');if(i>0)q[kv.slice(0,i)]=decodeURIComponent(kv.slice(i+1))});
    try{history.replaceState(null,'',location.pathname)}catch(e){}
    if(q.sso){sessionStorage.setItem('admin_pwd',q.sso);try{if(q.n)localStorage.setItem('admin_user',q.n)}catch(e){}window._ssoFresh=true}
    else if(q.sso_err){window._ssoErr=q.sso_err}
  }
})();
if(window._ssoErr){document.getElementById('loginErr').textContent=window._ssoErr}
else if(getPwd()===ADMIN_PASS||getPwd().indexOf('sso.')===0){enterApp(!!window._ssoFresh)}
(function(){try{var u=localStorage.getItem('admin_user');if(u)document.getElementById('usr').value=u}catch(e){}
  [['lgLogo'],['lgLogoSm']].forEach(function(x){var host=document.getElementById(x[0]);if(!host)return;var im=new Image();im.alt='';im.onload=function(){host.textContent='';host.classList.add('has-img');host.appendChild(im)};im.onerror=function(){if(!im.getAttribute('data-t')){im.setAttribute('data-t','1');im.src=GH_ASSETS+'/logo.png'}};im.src=(ASSET_BASE||'')+'/admin-assets/logo.png'})})();
</script>
</body>
</html>`;
}

app.get("/", (req, res) => {
  res.send("Thuộc Cô Ba Zalo API (PostgreSQL) đang chạy ổn định!");
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Server chạy cổng", PORT));
