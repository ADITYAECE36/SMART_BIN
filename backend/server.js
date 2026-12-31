require('dotenv').config({ path: '/home/ubuntu/smart-bin/.env' });
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const JWT_SECRET = process.env.JWT_SECRET || 'smartbin_secret_key_2026';

// ── CLOUDINARY ──
const cloudinary = require('cloudinary').v2;
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'dfgazwq6l',
  api_key: process.env.CLOUDINARY_API_KEY || '191816583936769',
  api_secret: process.env.CLOUDINARY_API_SECRET || 'PKZmlCDS_lWzB_3chHDK-RsKf3g'
});


const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { MongoClient, ObjectId } = require('mongodb');
const app = express();
const server = http.createServer(app);

// ✅ Socket.io setup
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;
console.log("MONGO_URI:", MONGO_URI ? "LOADED YES" : "MISSING!");

app.use(express.json());
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

const PUBLIC_ROUTES = [
  { method:'POST', path:'/data' },
  { method:'POST', path:'/drivers/login' },
  { method:'POST', path:'/auth/login' },
  { method:'POST', path:'/upload-photo' },
  { method:'GET',  path:'/ping' },
  { method:'GET',  path:'/latest' },
  { method:'GET',  path:'/bins/live' },
  { method:'GET',  path:'/drivers' },
  { method:'GET',  path:'/drivers/locations' },
  { method:'GET',  path:'/jobs/active' },
  { method:'GET',  path:'/jobs/today' },
  { method:'GET',  path:'/stats' },
  { method:'GET',  path:'/notifications' },
  { method:'GET',  path:'/reports' },
  { method:'GET',  path:'/pending-verifications' },
];

function checkToken(req, res, next) {
  // Skip auth for static files
  if (req.path.includes('.') || req.path === '/') return next();

  // Skip for exact public routes
  const isPublic = PUBLIC_ROUTES.some(r => r.method === req.method && req.path === r.path);
  if (isPublic) return next();

  // Skip auth for all driver operational routes (jobs, bins, drivers, upload)
  const driverPaths = ['/jobs/', '/bins/', '/drivers/', '/upload-photo', '/pending-verifications'];
  const isDriverRoute = driverPaths.some(p => req.path.startsWith(p) || req.path === p);
  if (isDriverRoute) {
    // Try to decode token but never block driver operations
    const header = req.headers.authorization;
    if (header && header.startsWith('Bearer ')) {
      try { req.user = jwt.verify(header.split(' ')[1], JWT_SECRET); } catch(e) {}
    }
    return next();
  }

  // For admin/supervisor routes - require valid token
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'No token — please login first' });
  }
  const token = header.split(' ')[1];
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch(err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, error: 'Token expired — please login again' });
    }
    return res.status(403).json({ success: false, error: 'Invalid token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'Access denied. Required role: ' + roles.join(' or ') });
    }
    next();
  };
}

app.use(checkToken);

let client;
async function getCol(colName) {
  if (!client) { client = new MongoClient(MONGO_URI); await client.connect(); console.log("MongoDB connected!"); }
  return client.db("iot_db").collection(colName);
}

// ✅ Socket.io connection handler
io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // Driver joins their own room
  socket.on('join_driver', (driverId) => {
    socket.join('driver_' + driverId);
    console.log('Driver joined room:', driverId);
  });

  // Supervisor joins supervisor room
  socket.on('join_supervisor', () => {
    socket.join('supervisors');
    console.log('Supervisor joined room');
  });

  socket.on('disconnect', () => {
    console.log('Socket disconnected:', socket.id);
  });
});

// ✅ Helper to emit alerts
function emitToSupervisors(event, data) {
  io.to('supervisors').emit(event, data);
}
function emitToDriver(driverId, event, data) {
  io.to('driver_' + driverId).emit(event, data);
}

// SENSOR DATA — with bin full alert
app.post("/data", async (req, res) => {
  try {
    const body = req.body;
    const col = await getCol("sensor_data");

    // ✅ FIX: Calculate fill_pct from distance if not provided
    const binHeight = body.bin_height || body.BIN_HEIGHT || 100; // cm
    const distance  = body.distance || body.distance_mixed || body.dist || 0;

    let newFill = 0;
    if (body.fill_pct && body.fill_pct > 0) {
      // ESP32 already calculated fill_pct
      newFill = body.fill_pct;
    } else if (distance > 0) {
      // Calculate from distance: closer = more full
      newFill = Math.max(0, Math.min(100, (1 - distance / binHeight) * 100));
    }
    newFill = Math.round(newFill * 10) / 10; // round to 1 decimal

    console.log('[data] ' + (body.device_id||'?') + ' dist=' + distance + 'cm fill=' + newFill + '%');

    // Get previous fill level
    const prev = await col.findOne({ device_id: body.device_id || 'bin-01' });
    const prevFill = prev ? (prev.fill_pct || 0) : 0;

    // Determine status from fill level
    const status = newFill >= 90 ? 'full' : newFill >= 70 ? 'warning' : 'ok';

    await col.updateOne(
      { device_id: body.device_id || "bin-01" },
      { $set: {
        lat: body.lat || 0,
        lng: body.lng || 0,
        distance: distance,
        distance_mixed: body.distance_mixed || distance,
        bin_full: newFill >= 90,
        fill_pct: newFill,
        bin_height: binHeight,
        status: status,
        satellites: body.satellites || 0,
        gps_date: body.gps_date || "",
        gps_time: body.gps_time || "",
        device_id: body.device_id || "bin-01",
        device_ts: body.device_ts || Date.now(),
        battery: (body.battery_pct !== undefined && body.battery_pct >= 0) ? parseFloat(body.battery_pct) : null,
        timestamp: new Date()
      }},
      { upsert: true }
    );

    // Also update bins collection (used by dashboard)
    try {
      const bCol = await getCol("bins");
      await bCol.updateOne(
        { device_id: body.device_id || "bin-01" },
        { $set: {
          device_id: body.device_id || "bin-01",
          fill_pct: newFill,
          distance: distance,
          lat: body.lat || 0,
          lng: body.lng || 0,
          status: status,
          bin_height: binHeight,
          battery: (body.battery_pct !== undefined && body.battery_pct >= 0) ? parseFloat(body.battery_pct) : null,
          timestamp: new Date()
        }},
        { upsert: true }
      );
    } catch(e) { console.error('bins update error:', e.message); }

    // ✅ SMART INTERRUPT: Fire interrupt for on-duty drivers when bin crosses 80%
    if (newFill >= 80 && prevFill < 80 && body.lat && body.lng) {
      checkAndFireInterrupt(
        body.device_id || 'bin-01',
        newFill, prevFill,
        body.lat, body.lng
      ).catch(e => console.error('[interrupt hook]', e.message));
    }

    // ✅ ALERT 1: Bin full alert — only emit when crosses 90% threshold
    if (newFill >= 90 && prevFill < 90) {
      const alert = {
        type: 'bin_full',
        device_id: body.device_id || 'bin-01',
        fill_pct: newFill,
        lat: body.lat || 0,
        lng: body.lng || 0,
        message: `🔴 Bin ${body.device_id} is FULL (${newFill.toFixed(1)}%) — needs collection!`,
        timestamp: new Date()
      };
      emitToSupervisors('bin_full_alert', alert);
      console.log('🔴 Bin full alert emitted:', body.device_id);
    }

    res.json({ saved: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/latest", async (req, res) => {
  try { const col = await getCol("sensor_data"); const data = await col.find({}).sort({ timestamp: -1 }).limit(1).toArray(); res.json(data[0] || { message: "No data yet" }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get("/all", async (req, res) => {
  try { const col = await getCol("sensor_data"); const data = await col.find({}).sort({ timestamp: -1 }).limit(100).toArray(); res.json({ success: true, data }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get("/ping", (req, res) => { res.json({ status: "alive", time: new Date() }); });
app.get("/bins/live", async (req, res) => {
  try {
    const col = await getCol("sensor_data");
    const bins = await col.aggregate([{ $sort: { timestamp: -1 } }, { $group: { _id: "$device_id", doc: { $first: "$$ROOT" } } }, { $replaceRoot: { newRoot: "$doc" } }, { $sort: { device_id: 1 } }]).toArray();
    res.json({ success: true, count: bins.length, bins });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/drivers", async (req, res) => {
  try { const col = await getCol("drivers"); const drivers = await col.find({}).sort({ created_at: -1 }).toArray(); res.json({ success: true, count: drivers.length, drivers }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/drivers", async (req, res) => {
  try {
    const { name, phone, vehicle_no, uid } = req.body;
    if (!name || !phone) return res.status(400).json({ success: false, error: "name and phone required" });
    const cleanUid = (uid || "").toString().trim().toUpperCase();
    if (!cleanUid) return res.status(400).json({ success: false, error: "UID is required" });
    const col = await getCol("drivers");
    const existing = await col.findOne({ phone });
    if (existing) return res.status(400).json({ success: false, error: "Phone already registered" });
    const uidExists = await col.findOne({ uid: cleanUid });
    if (uidExists) return res.status(400).json({ success: false, error: "UID already exists: " + cleanUid });
    const driver = { name, phone, vehicle_no:vehicle_no||"", uid:cleanUid,
      vehicle_type: req.body.vehicle_type || 'truck',
      fuel_level: req.body.fuel_level !== undefined ? parseFloat(req.body.fuel_level) : 100,
      fuel_capacity: req.body.fuel_capacity ? parseInt(req.body.fuel_capacity) : 60,
      total_distance_km: 0,
      fuel_log: [],
      status:"available", active:true, created_at:new Date(),
      performanceStats:{ totalCompleted:0, totalPending:0, totalWaiting:0, totalReports:0, totalBinsCollected:0, completedToday:0, completedThisWeek:0 } };
    const result = await col.insertOne(driver);
    res.json({ success: true, driver: { ...driver, _id: result.insertedId } });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/drivers/:id", async (req, res) => {
  try { const col = await getCol("drivers"); await col.deleteOne({ _id: new ObjectId(req.params.id) }); res.json({ success: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/drivers/login", async (req, res) => {
  try {
    const { phone, uid, deviceInfo, appVersion } = req.body;
    if (!phone || !uid) return res.status(400).json({ success: false, error: "Phone and UID required" });
    const col = await getCol("drivers");
    const existing = await col.findOne({ phone: phone.trim(), uid: uid.trim().toUpperCase() });
    if (!existing) return res.status(401).json({ success: false, error: "Invalid phone number or UID" });
    // ✅ Real deactivation check — driven by the `active` flag an admin sets,
    // not by `status`, which just tracks login/job presence and legitimately
    // flips to "offline" on every normal logout. Using status here was the
    // bug: it locked drivers out after their very first logout.
    if (existing.active === false) return res.status(403).json({ success: false, error: "Account inactive." });
    const updateFields = { lastActiveDate: new Date(), workStatus: "online", status: "on_duty" };
    if (deviceInfo) updateFields.deviceInfo = deviceInfo;
    if (appVersion) updateFields.appVersion = appVersion;
    if (!existing.firstLoginDate) updateFields.firstLoginDate = new Date();
    await col.updateOne({ phone: phone.trim(), uid: uid.trim().toUpperCase() }, { $set: updateFields });
    const driver = await col.findOne({ phone: phone.trim(), uid: uid.trim().toUpperCase() });
    const token = jwt.sign(
      { id: driver._id, role: 'driver', name: driver.name, phone: driver.phone, uid: driver.uid },
      JWT_SECRET,
      { expiresIn: '10m' } // ⏱ sliding session: refreshed on every location ping (see /drivers/:id/location)
    );

    // ✅ Notify supervisors in real time that a driver has logged in.
    // The dashboard already has a socket.on('driver_login', ...) handler
    // waiting for this — it was just never being emitted before.
    emitToSupervisors('driver_login', {
      driver_id: driver._id,
      name: driver.name,
      lat: driver.lat || null,
      lng: driver.lng || null,
      status: 'on_duty',
      timestamp: new Date()
    });

    res.json({ success: true, token, driver });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/drivers/:id/location', async (req, res) => {
  try {
    // 🔒 Unlike other driver routes, this one enforces token expiry —
    // it's the heartbeat the 10-minute sliding session depends on.
    const header = req.headers.authorization;
    if (header && header.startsWith('Bearer ')) {
      try {
        jwt.verify(header.split(' ')[1], JWT_SECRET);
      } catch (e) {
        if (e.name === 'TokenExpiredError') {
          return res.status(401).json({ success: false, error: 'Session expired — please sign in again' });
        }
        // malformed token: fall through and let the ping still work,
        // rather than punishing an old app build with no token at all
      }
    }

    const { lat, lng, timestamp } = req.body;
    const col = await getCol('drivers');
    // ✅ Match by _id OR uid — app may send either one
    let query;
    try { query = { _id: new ObjectId(req.params.id) }; }
    catch(e) { query = { uid: req.params.id }; }

    const result = await col.updateOne(query, {
      $set: {
        lat, lng,
        location_updated: new Date(timestamp || Date.now()),
        workStatus: 'online',
        status: 'on_duty',
        lastActiveDate: new Date()
      }
    });

    if (result.matchedCount === 0) {
      // Try the other field as fallback
      const fallback = await col.updateOne(
        { uid: req.params.id },
        { $set: { lat, lng, location_updated: new Date(), workStatus: 'online', status: 'on_duty' } }
      );
      if (fallback.matchedCount === 0) {
        console.log('⚠️ Location update: driver not found for id:', req.params.id);
        return res.json({ success: false, error: 'Driver not found' });
      }
    }

    // ✅ Emit real-time location to supervisors so dashboard updates instantly
    emitToSupervisors('driver_location', {
      driver_id: req.params.id,
      lat, lng,
      timestamp: new Date()
    });

    // ── AUTO FUEL DEDUCTION based on GPS distance ──
    try {
      const updDriver = await col.findOne(query.filter ? query.filter : query);
      if (updDriver && updDriver.lat && updDriver.lng && lat && lng &&
          updDriver.lat !== 0 && updDriver.lng !== 0) {
        const R = 6371;
        const toRad = d => d * Math.PI / 180;
        const dLat = toRad(lat - updDriver.lat), dLng = toRad(lng - updDriver.lng);
        const a = Math.sin(dLat/2)**2 + Math.cos(toRad(updDriver.lat))*Math.cos(toRad(lat))*Math.sin(dLng/2)**2;
        const distKm = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        if (distKm > 0.01 && distKm < 5) { // > 10m and < 5km (sanity check)
          const kplMap = { truck:5, mini_truck:8, auto:12, bike:30 };
          const kpl = kplMap[updDriver.vehicle_type||'truck'] || 5;
          const capacity = updDriver.fuel_capacity || 60;
          const fuelUsedPct = (distKm / kpl / capacity) * 100;
          const prevFuel = updDriver.fuel_level !== undefined ? updDriver.fuel_level : 100;
          const newFuel = Math.max(0, prevFuel - fuelUsedPct);
          const newFuelRounded = Math.round(newFuel * 10) / 10;
          await col.updateOne(query.filter ? query.filter : query, {
            $set: { fuel_level: newFuelRounded },
            $inc: { total_distance_km: distKm }
          });
          // Emit fuel update to supervisors
          emitToSupervisors('fuel_update', {
            driver_id: req.params.id,
            driver_name: updDriver.name,
            fuel_level: newFuelRounded,
            distance_added: distKm,
            total_distance_km: (updDriver.total_distance_km||0) + distKm,
            timestamp: new Date()
          });
          // Critical fuel alert
          if (newFuelRounded <= 15 && prevFuel > 15) {
            emitToSupervisors('fuel_critical', {
              driver_id: updDriver._id,
              driver_name: updDriver.name,
              fuel_level: newFuelRounded,
              message: `🚨 ${updDriver.name} fuel CRITICAL (${Math.round(newFuelRounded)}%) — needs refuel!`,
              timestamp: new Date()
            });
          }
          console.log(`⛽ Fuel: ${updDriver.name} ${prevFuel.toFixed(1)}% → ${newFuelRounded}% (−${distKm.toFixed(3)}km)`);
        }
      }
    } catch(fuelErr) { console.error('Fuel auto-deduct error:', fuelErr.message); }

    console.log('📍 Location updated for driver:', req.params.id, lat, lng);

    // ⏱ Sliding session: reissue a fresh 10-min token on every active ping.
    // As long as the app keeps sending location, the driver stays "logged in".
    // If pings stop (app closed/killed, inactivity), the last-issued token
    // expires naturally 10 minutes later — no server memory of tokens needed.
    let refreshedToken = null;
    try {
      const header = req.headers.authorization;
      if (header && header.startsWith('Bearer ')) {
        const decoded = jwt.verify(header.split(' ')[1], JWT_SECRET, { ignoreExpiration: true });
        refreshedToken = jwt.sign(
          { id: decoded.id, role: 'driver', name: decoded.name, phone: decoded.phone, uid: decoded.uid },
          JWT_SECRET,
          { expiresIn: '10m' }
        );
      }
    } catch (e) { /* malformed token — client will just keep its old one */ }

    res.json({ success: true, token: refreshedToken });
  } catch (err) {
    console.error('Location update error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ✅ Explicit driver logout — marks offline immediately rather than waiting
// for the inactivity sweep, and tells the dashboard in real time.
app.post('/drivers/:id/logout', async (req, res) => {
  try {
    const col = await getCol('drivers');
    let query;
    try { query = { _id: new ObjectId(req.params.id) }; }
    catch(e) { query = { uid: req.params.id }; }

    const driver = await col.findOne(query);
    await col.updateOne(query, { $set: { status: 'offline', workStatus: 'offline' } });

    emitToSupervisors('driver_logout', {
      driver_id: req.params.id,
      name: driver ? driver.name : undefined,
      reason: 'manual',
      timestamp: new Date()
    });

    res.json({ success: true });
  } catch (err) {
    console.error('Driver logout error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ✅ Inactivity sweep — runs every minute. Any driver marked on_duty who
// hasn't pinged /drivers/:id/location (or logged in) in the last 10 minutes
// is auto-marked offline. This is what catches "app closed / killed" —
// no cooperation from the client is required since it's purely based on
// the absence of activity reaching the server.
const INACTIVITY_LIMIT_MS = 10 * 60 * 1000; // 10 minutes
setInterval(async () => {
  try {
    const col = await getCol('drivers');
    const cutoff = new Date(Date.now() - INACTIVITY_LIMIT_MS);
    const staleDrivers = await col.find({
      status: 'on_duty',
      lastActiveDate: { $lt: cutoff }
    }).toArray();

    for (const d of staleDrivers) {
      await col.updateOne({ _id: d._id }, { $set: { status: 'offline', workStatus: 'offline' } });
      emitToSupervisors('driver_logout', {
        driver_id: d._id,
        name: d.name,
        reason: 'inactivity_timeout',
        timestamp: new Date()
      });
      console.log(`⏱ Auto-logged-out (inactive 10m+): ${d.name || d._id}`);
    }
  } catch (err) { console.error('Inactivity sweep error:', err.message); }
}, 60 * 1000); // check every minute

app.get('/drivers/locations', async (req, res) => {
  try { const col = await getCol('drivers'); const drivers = await col.find({}, { projection: { name:1, lat:1, lng:1, status:1, location_updated:1 } }).toArray(); res.json({ success: true, drivers }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/drivers/:id/stats', async (req, res) => {
  try {
    const driverId = req.params.id;
    const since24h = new Date(Date.now() - 24*60*60*1000);
    const since7d = new Date(Date.now() - 7*24*60*60*1000);
    const jCol = await getCol('jobs');
    const jobs = await jCol.find({ $or: [{ driver_id: driverId }, { driver_name: driverId }] }).toArray();
    const today = jobs.filter(j => new Date(j.assigned_at) >= since24h);
    const week = jobs.filter(j => new Date(j.assigned_at) >= since7d);
    const completedTotal = jobs.filter(j => j.status === 'completed').length;
    const completedToday = today.filter(j => j.status === 'completed').length;
    const completedWeek = week.filter(j => j.status === 'completed').length;
    const pendingTotal = jobs.filter(j => ['pending','in_progress','processing'].includes(j.status)).length;
    const waitingTotal = jobs.filter(j => j.bins && j.bins.some(b => b.status === 'waiting_confirmation')).length;
    const totalBinsCollected = jobs.reduce((sum, j) => sum + (j.bins ? j.bins.filter(b => b.collected === true).length : 0), 0);
    const rCol = await getCol('reports');
    const reportsCount = await rCol.countDocuments({ driver_id: driverId });
    res.json({ success: true, driverId, completedTotal, completedToday, completedWeek, pendingTotal, waitingTotal, totalBinsCollected, reportsCount });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/jobs/active", async (req, res) => {
  try { const col = await getCol("jobs"); const jobs = await col.find({ status: { $in: ["pending","in_progress","processing"] } }).sort({ assigned_at: -1 }).toArray(); res.json({ success: true, jobs }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/jobs", async (req, res) => {
  try { const col = await getCol("jobs"); const jobs = await col.find({}).sort({ assigned_at: -1 }).limit(50).toArray(); res.json({ success: true, jobs }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/jobs/today', async (req, res) => {
  try {
    const col = await getCol('jobs');
    const since = new Date(Date.now() - 24*60*60*1000);
    const jobs = await col.find({ assigned_at: { $gte: since } }).sort({ assigned_at: -1 }).toArray();
    const dCol = await getCol('drivers');
    const enriched = await Promise.all(jobs.map(async job => { const driver = job.driver_id ? await dCol.findOne({ _id: job.driver_id }) : null; return { ...job, driver }; }));
    res.json({ success: true, jobs: enriched, since: since.toISOString() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/jobs/history/:driverId', async (req, res) => {
  try {
    const col = await getCol('jobs');
    const since7 = new Date(Date.now() - 7*24*60*60*1000);
    const jobs = await col.find({ $or: [{ driver_id: req.params.driverId }, { driver_name: req.params.driverId }], assigned_at: { $gte: since7 } }).sort({ assigned_at: -1 }).toArray();
    res.json({ success: true, jobs });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ✅ POST /jobs — with job assigned alert
app.post("/jobs", async (req, res) => {
  try {
    const { driver_id, bins } = req.body;
    if (!driver_id || !bins || bins.length === 0) return res.status(400).json({ success: false, error: "driver_id and bins required" });
    const driverCol = await getCol("drivers");
    const driver = await driverCol.findOne({ _id: new ObjectId(driver_id) });
    if (!driver) return res.status(404).json({ success: false, error: "Driver not found" });
    const job = { job_id: "JOB-"+Date.now(), driver_id: new ObjectId(driver_id), driver_name: driver.name, driver_phone: driver.phone, bins: bins.map((b,i) => ({ ...b, order:i+1, collected:false, status:'assigned', collected_at:null })), route: { total_km:0, total_stops:bins.length }, status: "pending", assigned_at: new Date(), completed_at: null };
    const jobCol = await getCol("jobs");
    const result = await jobCol.insertOne(job);
    await driverCol.updateOne({ _id: new ObjectId(driver_id) }, { $set: { status: "on_duty" } });

    // ✅ ALERT 2: Job assigned — notify driver instantly
    emitToDriver(driver.uid, 'job_assigned', {
      type: 'job_assigned',
      job_id: job.job_id,
      total_bins: bins.length,
      message: `🚛 New job assigned: ${bins.length} bins to collect!`,
      timestamp: new Date()
    });
    console.log('🚛 Job assigned alert sent to driver:', driver.uid);

    // ✅ EXPO PUSH NOTIFICATION to driver phone
    if (driver.push_token) {
      await sendPushNotification(
        driver.push_token,
        '🗑️ New Collection Job!',
        `${bins.length} bin${bins.length>1?'s':''} assigned — Tap to start collecting`,
        { type: 'job_assigned', job_id: job.job_id }
      );
      console.log('📲 Push notification sent to:', driver.name);
    } else {
      console.log('⚠️ No push token for driver:', driver.name);
    }

    res.json({ success: true, job: { ...job, _id: result.insertedId } });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════════════════════════════════════════
//   SMART ROUTING — Priority Score + Interrupt System
// ═══════════════════════════════════════════════════════════════

// ── Haversine distance (km) between two GPS points ──
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ── Priority score: combines fill level + proximity ──
// ALPHA = weight for fill level (0–1), BETA = weight for distance (0–1), ALPHA+BETA = 1
function calcPriorityScore(fillPct, distKm, alpha = 0.6, beta = 0.4) {
  if (distKm <= 0) distKm = 0.001;
  return (alpha * fillPct) + (beta * (1 / distKm));
}

// ── GET /smart-route?vehicleLat=&vehicleLng=&minFill=40&alpha=0.6&beta=0.4 ──
// Returns bins scored and ordered using priority formula then nearest-neighbour
app.get('/smart-route', async (req, res) => {
  try {
    const vehicleLat = parseFloat(req.query.vehicleLat || 0);
    const vehicleLng = parseFloat(req.query.vehicleLng || 0);
    const minFill    = parseFloat(req.query.minFill  || 40);
    const alpha      = parseFloat(req.query.alpha    || 0.6);
    const beta       = parseFloat(req.query.beta     || 0.4);

    // 1. Fetch all bins
    const col  = await getCol('sensor_data');
    const bins = await col.aggregate([
      { $sort: { timestamp: -1 } },
      { $group: { _id: '$device_id', doc: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$doc' } }
    ]).toArray();

    // 2. Filter below threshold + score every bin
    const eligible = bins
      .filter(b => (b.fill_pct || 0) >= minFill && b.lat && b.lng)
      .map(b => {
        const dist  = haversineKm(vehicleLat, vehicleLng, b.lat, b.lng);
        const score = calcPriorityScore(b.fill_pct || 0, dist, alpha, beta);
        return { ...b, dist_km: Math.round(dist * 100) / 100, priority_score: Math.round(score * 1000) / 1000 };
      })
      .sort((a, b) => b.priority_score - a.priority_score); // highest priority first

    // 3. Nearest-neighbour ordering (starting from vehicle position)
    let remaining = [...eligible];
    const ordered = [];
    let curLat = vehicleLat, curLng = vehicleLng;

    while (remaining.length > 0) {
      let nearestIdx = 0, nearestDist = Infinity;
      remaining.forEach((b, i) => {
        const d = haversineKm(curLat, curLng, b.lat, b.lng);
        if (d < nearestDist) { nearestDist = d; nearestIdx = i; }
      });
      const next = remaining.splice(nearestIdx, 1)[0];
      ordered.push({ ...next, order: ordered.length + 1, dist_from_prev: Math.round(nearestDist * 100) / 100 });
      curLat = next.lat; curLng = next.lng;
    }

    const total_km = Math.round(ordered.reduce((s, b) => s + (b.dist_from_prev || 0), 0) * 10) / 10;
    res.json({ success: true, count: ordered.length, total_km, bins: ordered });
  } catch (err) {
    console.error('[smart-route]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Active route state per driver (in-memory) ──
// Keyed by driverId: { fullRoute, completedBins, remainingBins, interrupted, interruptBin }
const activeRouteStates = {};

// ── POST /smart-route/start  — driver starts a smart route job ──
app.post('/smart-route/start', async (req, res) => {
  try {
    const { driver_id, bins } = req.body;
    if (!driver_id || !bins || !bins.length)
      return res.status(400).json({ success: false, error: 'driver_id and bins required' });

    activeRouteStates[driver_id] = {
      fullRoute:      [...bins],
      completedBins:  [],
      remainingBins:  [...bins],
      interrupted:    false,
      interruptBin:   null
    };

    console.log(`[smart-route] Started for driver ${driver_id} — ${bins.length} stops`);
    emitToSupervisors('route_started', { driver_id, bins, timestamp: new Date() });
    res.json({ success: true, state: activeRouteStates[driver_id] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /smart-route/state/:driverId  — get current route state ──
app.get('/smart-route/state/:driverId', (req, res) => {
  const state = activeRouteStates[req.params.driverId];
  if (!state) return res.json({ success: false, error: 'No active route state for this driver' });
  res.json({ success: true, state });
});

// ── POST /smart-route/interrupt  — OS-style interrupt: urgent bin fires ──
// Inserts urgentBin at front of remainingBins, saves old position to resume after
app.post('/smart-route/interrupt', async (req, res) => {
  try {
    const { driver_id, urgent_bin } = req.body;
    if (!driver_id || !urgent_bin)
      return res.status(400).json({ success: false, error: 'driver_id and urgent_bin required' });

    // Create state if driver has no active route yet
    if (!activeRouteStates[driver_id]) {
      activeRouteStates[driver_id] = { fullRoute:[], completedBins:[], remainingBins:[], interrupted:false, interruptBin:null };
    }

    const state = activeRouteStates[driver_id];

    // If bin is already in route, just move it to front (reorder)
    const existingIdx = state.remainingBins.findIndex(b => b.device_id === urgent_bin.device_id);
    if (existingIdx !== -1) {
      state.remainingBins.splice(existingIdx, 1);
    }

    // Insert urgent bin at front — like OS interrupt: handle this first, then resume
    state.remainingBins.unshift({ ...urgent_bin, order: 0, interrupted: true });
    state.interrupted    = true;
    state.interruptBin   = urgent_bin;

    // Re-number remaining bins
    state.remainingBins = state.remainingBins.map((b, i) => ({ ...b, order: i + 1 }));

    console.log(`[INTERRUPT] Driver ${driver_id} → urgent bin ${urgent_bin.device_id} (${urgent_bin.fill_pct}%)`);

    // Notify supervisor dashboard
    emitToSupervisors('route_interrupted', {
      driver_id,
      urgent_bin,
      message: `🚨 INTERRUPT: Driver diverted to Bin ${urgent_bin.device_id} (${urgent_bin.fill_pct?.toFixed(1)}% full)`,
      resume_after: state.remainingBins.slice(1),
      timestamp: new Date()
    });

    // Notify the driver
    emitToDriver(driver_id, 'route_interrupted', {
      message: `🚨 Urgent! Go to Bin ${urgent_bin.device_id} first — ${urgent_bin.fill_pct?.toFixed(1)}% full`,
      nextBin: urgent_bin,
      resumeAfter: state.remainingBins.slice(1)
    });

    // Push notification to driver's phone
    try {
      const dCol = await getCol('drivers');
      const driver = await dCol.findOne({ _id: new (require('mongodb').ObjectId)(driver_id) });
      if (driver?.push_token) {
        await sendPushNotification(
          driver.push_token,
          '🚨 Route Interrupted!',
          `Go to Bin ${urgent_bin.device_id} immediately — ${urgent_bin.fill_pct?.toFixed(1)}% full`,
          { type: 'route_interrupt', bin_id: urgent_bin.device_id }
        );
      }
    } catch(e) { console.error('[interrupt push]', e.message); }

    res.json({ success: true, state });
  } catch (err) {
    console.error('[smart-route/interrupt]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /smart-route/collected  — driver collected a bin, move to done ──
// If it was the interrupt bin → resume normal route automatically
app.post('/smart-route/collected', (req, res) => {
  try {
    const { driver_id, device_id } = req.body;
    if (!driver_id || !device_id)
      return res.status(400).json({ success: false, error: 'driver_id and device_id required' });

    const state = activeRouteStates[driver_id];
    if (!state) return res.json({ success: false, error: 'No active route for this driver' });

    // Move bin from remaining → completed
    const idx = state.remainingBins.findIndex(b => b.device_id === device_id);
    if (idx !== -1) {
      const [done] = state.remainingBins.splice(idx, 1);
      state.completedBins.push({ ...done, collected_at: new Date() });
    }

    // Was this the interrupt bin? If yes → resume normal route
    const wasInterrupt = state.interrupted && state.interruptBin?.device_id === device_id;
    if (wasInterrupt) {
      state.interrupted  = false;
      state.interruptBin = null;
      console.log(`[smart-route] Interrupt resolved for driver ${driver_id} — resuming normal route`);
      emitToSupervisors('route_resumed', {
        driver_id,
        message: `✅ Interrupt resolved. Driver resuming normal route`,
        nextBin: state.remainingBins[0] || null,
        timestamp: new Date()
      });
      emitToDriver(driver_id, 'route_resumed', {
        message: '✅ Resuming normal route',
        nextBin: state.remainingBins[0] || null
      });
    }

    const routeComplete = state.remainingBins.length === 0;
    if (routeComplete) {
      emitToSupervisors('smart_route_complete', {
        driver_id,
        total_collected: state.completedBins.length,
        message: `✅ Smart route complete — ${state.completedBins.length} bins collected`,
        timestamp: new Date()
      });
      delete activeRouteStates[driver_id];
    }

    emitToSupervisors('route_state_updated', { driver_id, state: activeRouteStates[driver_id] || null });
    res.json({ success: true, wasInterrupt, routeComplete, state: activeRouteStates[driver_id] || null });
  } catch (err) {
    console.error('[smart-route/collected]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Auto-interrupt watcher: fired whenever a bin crosses 80% threshold ──
// Already hooked into POST /data — calls this after saving sensor data
async function checkAndFireInterrupt(deviceId, newFill, prevFill, binLat, binLng) {
  const INTERRUPT_THRESHOLD = 80;
  const INTERRUPT_RADIUS_KM = 3.0; // only interrupt if bin is within 3km of driver

  if (newFill < INTERRUPT_THRESHOLD || prevFill >= INTERRUPT_THRESHOLD) return; // only fire on crossing

  console.log(`[INTERRUPT CHECK] Bin ${deviceId} crossed ${INTERRUPT_THRESHOLD}% (${prevFill}→${newFill})`);

  try {
    const dCol = await getCol('drivers');
    const activeDrivers = await dCol.find({ status: 'on_duty', lat: { $exists: true }, lng: { $exists: true } }).toArray();

    for (const driver of activeDrivers) {
      if (!driver.lat || !driver.lng) continue;
      const dist = haversineKm(driver.lat, driver.lng, binLat, binLng);

      if (dist <= INTERRUPT_RADIUS_KM) {
        const driverId = driver._id.toString();
        console.log(`[INTERRUPT] Firing for driver ${driver.name} — bin ${deviceId} is ${dist.toFixed(2)}km away`);

        // Call the interrupt logic
        const urgentBin = { device_id: deviceId, fill_pct: newFill, lat: binLat, lng: binLng };

        if (!activeRouteStates[driverId]) {
          activeRouteStates[driverId] = { fullRoute:[], completedBins:[], remainingBins:[], interrupted:false, interruptBin:null };
        }
        const state = activeRouteStates[driverId];
        const existingIdx = state.remainingBins.findIndex(b => b.device_id === deviceId);
        if (existingIdx !== -1) state.remainingBins.splice(existingIdx, 1);
        state.remainingBins.unshift({ ...urgentBin, order: 0, interrupted: true });
        state.remainingBins = state.remainingBins.map((b, i) => ({ ...b, order: i + 1 }));
        state.interrupted  = true;
        state.interruptBin = urgentBin;

        emitToSupervisors('route_interrupted', {
          driver_id:    driverId,
          driver_name:  driver.name,
          urgent_bin:   urgentBin,
          dist_km:      Math.round(dist * 100) / 100,
          message: `🚨 INTERRUPT: ${driver.name} diverted to Bin ${deviceId} (${newFill.toFixed(1)}% full, ${dist.toFixed(2)}km away)`,
          resume_after: state.remainingBins.slice(1),
          timestamp:    new Date()
        });

        emitToDriver(driverId, 'route_interrupted', {
          message: `🚨 Urgent! Bin ${deviceId} hit ${newFill.toFixed(1)}% — go there now!`,
          nextBin:      urgentBin,
          resumeAfter:  state.remainingBins.slice(1)
        });

        if (driver.push_token) {
          await sendPushNotification(
            driver.push_token,
            '🚨 Route Change!',
            `Bin ${deviceId} is ${newFill.toFixed(1)}% full — go there now`,
            { type: 'route_interrupt', bin_id: deviceId }
          );
        }
        break; // only interrupt nearest on-duty driver
      }
    }
  } catch(e) { console.error('[checkAndFireInterrupt]', e.message); }
}

// ✅ DELETE /jobs/:jobId — Supervisor deletes a job
app.delete('/jobs/:jobId', async (req, res) => {
  try {
    const jobCol = await getCol('jobs');
    const driverCol = await getCol('drivers');
    const jobId = req.params.jobId;

    // Find by job_id string (e.g. "JOB-1748294827364")
    let job = await jobCol.findOne({ job_id: jobId });

    // Fallback: try ObjectId
    if (!job && jobId.length === 24) {
      try { job = await jobCol.findOne({ _id: new ObjectId(jobId) }); } catch(e) {}
    }

    if (!job) {
      return res.status(404).json({ success: false, error: 'Job not found: ' + jobId });
    }

    // Free the driver if job is still active
    if (job.status !== 'completed' && job.driver_id) {
      try {
        await driverCol.updateOne(
          { _id: new ObjectId(job.driver_id.toString()) },
          { $set: { status: 'available' } }
        );
      } catch(e) {}
    }

    await jobCol.deleteOne({ _id: job._id });
    emitToSupervisors('job_deleted', { job_id: job.job_id, timestamp: new Date() });
    console.log('🗑 Job deleted:', job.job_id);
    res.json({ success: true, message: 'Job ' + job.job_id + ' deleted' });
  } catch(err) {
    console.error('[deleteJob]', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/jobs/:jobId/bin/:deviceId/collect', async (req, res) => {
  try {
    const col = await getCol('jobs');
    const { gps, photo_url, collected_at } = req.body;
    const result = await col.findOneAndUpdate(
      { job_id: req.params.jobId, 'bins.device_id': req.params.deviceId },
      { $set: { 'bins.$.collected':true, 'bins.$.status':'collected', 'bins.$.collected_at':collected_at||new Date(), 'bins.$.gps':gps||null, 'bins.$.photo_url':photo_url||null, status:'in_progress', updated_at:new Date() } },
      { returnDocument: 'after' }
    );
    const job = result.value || result;
    const allCollected = job && job.bins && job.bins.every(b => b.collected === true || b.status === 'collected');
    if (allCollected && job) {
      await col.updateOne({ job_id: req.params.jobId }, { $set: { status:'completed', completed_at:new Date() } });
      if (job.driver_id) { const dCol = await getCol('drivers'); await dCol.updateOne({ _id: job.driver_id }, { $set: { status:'available' } }); }
    }
    try { const bCol = await getCol('bins'); await bCol.updateOne({ device_id: req.params.deviceId }, { $set: { last_collected:new Date(), status:'ok' } }); } catch(e) {}
    res.json({ success:true, all_collected:allCollected||false });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ✅ PATCH /jobs complete — with job completed alert
app.patch('/jobs/:jobId/complete', async (req, res) => {
  try {
    const col = await getCol('jobs');
    const { driver_name, total_bins } = req.body;
    const job = await col.findOne({ job_id: req.params.jobId });
    await col.updateOne({ job_id: req.params.jobId }, { $set: { status:'completed', completed_at:new Date(), updated_at:new Date() } });

    // ✅ ALERT 3: Driver completed job — notify supervisors instantly
    emitToSupervisors('job_completed', {
      type: 'job_completed',
      job_id: req.params.jobId,
      driver_name: driver_name || 'Driver',
      total_bins: total_bins || 0,
      message: `✅ Driver ${driver_name} completed job ${req.params.jobId}!`,
      timestamp: new Date()
    });
    console.log('✅ Job completed alert sent to supervisors');

    const notifCol = await getCol('notifications');
    await notifCol.insertOne({ type:'job_complete', job_id:req.params.jobId, driver_name:driver_name||'Driver', total_bins:total_bins||0, message:`Job ${req.params.jobId} completed`, timestamp:new Date(), read:false });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// ── EXPO PUSH NOTIFICATIONS ──
async function sendPushNotification(expoPushToken, title, body, data={}) {
  if (!expoPushToken || !expoPushToken.startsWith('ExponentPushToken')) return;
  try {
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: expoPushToken, title, body, data, sound: 'default', priority: 'high' })
    });
    console.log(`[push] Sent to ${expoPushToken}: ${title}`);
  } catch(e) { console.error('[push] Failed:', e.message); }
}

// Save driver push token
app.post('/drivers/:id/push-token', async (req, res) => {
  try {
    const { push_token } = req.body;
    const col = await getCol('drivers');
    await col.updateOne({ _id: new ObjectId(req.params.id) }, { $set: { push_token, push_token_updated: new Date() } });
    res.json({ success: true });
  } catch(err) { res.status(500).json({ success: false, error: err.message }); }
});

app.get('/pending-verifications', async (req, res) => {
  try {
    const jCol = await getCol('jobs');
    // Find all jobs with ANY bin in waiting_confirmation status
    const jobs = await jCol.find({
      'bins.status': 'waiting_confirmation'
    }).sort({ updated_at: -1 }).toArray();

    const items = [];
    jobs.forEach(job => {
      (job.bins || [])
        .filter(b => b.status === 'waiting_confirmation')
        .forEach(bin => {
          items.push({
            _id: job._id,
            job_id: job.job_id,
            device_id: bin.device_id,
            bin_id: bin.device_id,
            driver_id: job.driver_id,
            driver_name: job.driver_name || 'Unknown Driver',
            reason: bin.pending_reason || 'Could not verify collection',
            gps: bin.gps || null,
            photo_url: bin.photo_url || null,
            submitted_at: bin.pending_at || job.updated_at || new Date(),
            fill_pct: bin.fill_pct || 0,
            status: 'pending'
          });
        });
    });

    items.sort((a,b) => new Date(b.submitted_at) - new Date(a.submitted_at));
    res.json({ success: true, items, count: items.length });
  } catch(err) {
    console.error('pending-verifications GET error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/jobs/:jobId/bin/:deviceId/pending-verify', async (req, res) => {
  try {
    const { jobId, deviceId } = req.params;
    const { reason, driver_name, gps, photo_url } = req.body;
    console.log(`[pending-verify] Job:${jobId} Bin:${deviceId} Reason:${reason}`);

    const jCol = await getCol('jobs');

    // Update the specific bin status to waiting_confirmation
    const result = await jCol.updateOne(
      { job_id: jobId, 'bins.device_id': deviceId },
      {
        $set: {
          'bins.$.status': 'waiting_confirmation',
          'bins.$.collected': false,
          'bins.$.pending_reason': reason || 'Verification failed',
          'bins.$.pending_at': new Date(),
          'bins.$.gps': gps || null,
          'bins.$.photo_url': photo_url || null,
          status: 'in_progress',
          updated_at: new Date()
        }
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, error: 'Job or bin not found' });
    }

    console.log(`[pending-verify] Updated successfully`);

    // Notify supervisors via socket
    if (typeof emitToSupervisors === 'function') {
      emitToSupervisors('pending_verification', {
        job_id: jobId,
        device_id: deviceId,
        driver_name: driver_name || 'Driver',
        reason: reason || 'Verification failed',
        gps, photo_url,
        submitted_at: new Date()
      });
    }

    res.json({ success: true, message: 'Pending verification submitted' });
  } catch(err) {
    console.error('[pending-verify] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});


// ✅ PATCH reject — with bin rejected alert to driver
app.patch('/jobs/:jobId/bin/:deviceId/reject', async (req, res) => {
  try {
    const { jobId, deviceId } = req.params;
    const { reason, rejected_by } = req.body;
    console.log(`[reject] Job:${jobId} Bin:${deviceId}`);

    const jCol = await getCol('jobs');

    // Reset bin back to assigned so driver must re-verify
    await jCol.updateOne(
      { job_id: jobId, 'bins.device_id': deviceId },
      {
        $set: {
          'bins.$.status': 'assigned',
          'bins.$.collected': false,
          'bins.$.rejected_reason': reason || 'Rejected by supervisor',
          'bins.$.rejected_by': rejected_by || 'supervisor',
          'bins.$.rejected_at': new Date(),
          updated_at: new Date()
        }
      }
    );

    // Notify the driver to re-verify
    if (typeof io !== 'undefined') {
      // Notify driver via push
      try {
        const driverJob = await jCol.findOne({ job_id: jobId });
        if (driverJob) {
          const driverDoc = await getCol('drivers').then(c => c.findOne({ _id: driverJob.driver_id }));
          if (driverDoc?.push_token) {
            await sendPushNotification(
              driverDoc.push_token,
              '⚠️ Collection Rejected',
              `Bin ${deviceId} was rejected — please re-verify`,
              { job_id: jobId, bin_id: deviceId, type: 'bin_rejected' }
            );
          }
        }
      } catch(e) {}
      io.emit('bin_rejected', {
        job_id: jobId,
        device_id: deviceId,
        message: reason || 'Please re-verify this bin collection'
      });
    }

    res.json({ success: true, message: 'Collection rejected, driver must re-verify' });
  } catch(err) {
    console.error('[reject] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});


app.patch('/jobs/:jobId/bin/:deviceId/approve', async (req, res) => {
  try {
    const { jobId, deviceId } = req.params;
    const { approved_by } = req.body;
    console.log(`[approve] Job:${jobId} Bin:${deviceId}`);

    const jCol = await getCol('jobs');

    // Mark bin as collected + approved
    await jCol.updateOne(
      { job_id: jobId, 'bins.device_id': deviceId },
      {
        $set: {
          'bins.$.status': 'collected',
          'bins.$.collected': true,
          'bins.$.collected_at': new Date(),
          'bins.$.approved_by': approved_by || 'supervisor',
          'bins.$.approved_at': new Date(),
          updated_at: new Date()
        }
      }
    );

    // Check if ALL bins collected — if yes, complete the job
    const job = await jCol.findOne({ job_id: jobId });
    if (job) {
      const allDone = (job.bins || []).every(b => b.status === 'collected' || b.collected === true);
      if (allDone) {
        await jCol.updateOne({ job_id: jobId }, { $set: { status: 'completed', completed_at: new Date() } });
        // Mark driver available
        const dCol = await getCol('drivers');
        if (job.driver_id) await dCol.updateOne({ _id: job.driver_id }, { $set: { status: 'available' } });
      }

      // Update bin fill level to 0 in bins collection
      try {
        const bCol = await getCol('bins');
        await bCol.updateOne({ device_id: deviceId }, { $set: { fill_pct: 0, last_collected: new Date() } });
      } catch(e) {}
    }

    res.json({ success: true, message: 'Collection approved' });
  } catch(err) {
    console.error('[approve] Error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});


app.get('/notifications', async (req, res) => {
  try { const col = await getCol('notifications'); const notes = await col.find({}).sort({ timestamp: -1 }).limit(50).toArray(); res.json({ success:true, notifications:notes, unread:notes.filter(n=>!n.read).length }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/reports', async (req, res) => {
  try { const col = await getCol('reports'); await col.insertOne({ ...req.body, created_at:new Date(), status:'open' }); res.json({ success:true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/reports', async (req, res) => {
  try { const col = await getCol('reports'); const reports = await col.find({}).sort({ created_at: -1 }).limit(50).toArray(); res.json({ success:true, reports }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/feedback', async (req, res) => {
  try { const col = await getCol('feedback'); await col.insertOne({ ...req.body, created_at:new Date() }); res.json({ success:true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.get('/stats', async (req, res) => {
  try {
    const since24 = new Date(Date.now() - 24*60*60*1000);
    const bCol = await getCol('bins'); const jCol = await getCol('jobs'); const dCol = await getCol('drivers');
    const [bins, jobs, drivers] = await Promise.all([bCol.find({}).toArray(), jCol.find({ assigned_at:{ $gte:since24 } }).toArray(), dCol.find({}).toArray()]);
    const full=bins.filter(b=>(b.fill_pct||0)>=90).length, warn=bins.filter(b=>(b.fill_pct||0)>=70&&(b.fill_pct||0)<90).length;
    const offline=bins.filter(b=>!b.timestamp||(new Date()-new Date(b.timestamp))/60000>30).length;
    const completed=jobs.filter(j=>j.status==='completed').length, active=jobs.filter(j=>j.status==='in_progress').length;
    const processing=jobs.filter(j=>j.status==='processing').length, pending=jobs.filter(j=>j.status==='pending').length;
    const totalCollected=jobs.reduce((s,j)=>s+(j.bins?.filter(b=>b.collected).length||0),0);
    const waitingBins=jobs.reduce((s,j)=>s+(j.bins?.filter(b=>b.status==='waiting_confirmation').length||0),0);
    res.json({ success:true, bins:{total:bins.length,full,warn,ok:bins.length-full-warn-offline,offline}, jobs:{total:jobs.length,completed,active,processing,pending,bins_collected:totalCollected,waiting_bins:waitingBins}, drivers:{total:drivers.length,on_duty:drivers.filter(d=>d.status==='on_duty').length}, since:since24.toISOString(), next_reset:new Date(since24.getTime()+24*60*60*1000).toISOString() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

async function cleanupOldHistory() {
  try {
    const since = new Date(Date.now() - 7*24*60*60*1000);
    const col = await getCol('jobs'); const r = await col.deleteMany({ status:'completed', assigned_at:{ $lt:since } });
    if (r.deletedCount > 0) console.log('Cleaned up', r.deletedCount, 'old jobs');
    const nCol = await getCol('notifications'); await nCol.deleteMany({ timestamp:{ $lt:since } });
    const pvCol = await getCol('pending_verifications'); await pvCol.deleteMany({ submitted_at:{ $lt:since } });
  } catch(e) { console.error('Cleanup error:', e); }
}
if (MONGO_URI) { setTimeout(cleanupOldHistory, 5000); setInterval(cleanupOldHistory, 6*60*60*1000); }

app.post('/auth/login', async (req, res) => {
  try {
    const { username, password, role } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, error: 'Username and password required' });
    const col = await getCol('users');
    const user = await col.findOne({ username: username.trim() });
    if (!user) return res.status(401).json({ success: false, error: 'Invalid username or password' });
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(401).json({ success: false, error: 'Invalid username or password' });
    if (role && user.role !== role && user.role !== 'admin') return res.status(403).json({ success: false, error: 'Access denied for this role' });
    const expiry = user.role === 'admin' ? '4h' : user.role === 'supervisor' ? '8h' : '24h';
    const token = jwt.sign({ id: user._id, role: user.role, name: user.name, username: user.username }, JWT_SECRET, { expiresIn: expiry });
    console.log('Login:', user.username, '| Role:', user.role);
    res.json({ success: true, token, user: { name: user.name, role: user.role, username: user.username } });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.get('/auth/verify', (req, res) => { res.json({ success: true, user: req.user }); });

app.get('/auth/users', requireRole('admin'), async (req, res) => {
  try { const col = await getCol('users'); const users = await col.find({}, { projection: { password: 0 } }).toArray(); res.json({ success: true, users }); }
  catch(err) { res.status(500).json({ error: err.message }); }
});

app.post('/auth/create-supervisor', requireRole('admin'), async (req, res) => {
  try {
    const { username, password, name } = req.body;
    if (!username || !password || !name) return res.status(400).json({ success: false, error: 'username, password and name required' });
    const col = await getCol('users');
    const existing = await col.findOne({ username });
    if (existing) return res.status(400).json({ success: false, error: 'Username already exists' });
    const hashed = await bcrypt.hash(password, 10);
    await col.insertOne({ username, password: hashed, role: 'supervisor', name, created_at: new Date() });
    res.json({ success: true, message: 'Supervisor created: ' + username });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

app.delete('/auth/supervisor/:id', requireRole('admin'), async (req, res) => {
  try { const col = await getCol('users'); await col.deleteOne({ _id: new ObjectId(req.params.id), role: 'supervisor' }); res.json({ success: true }); }
  catch(err) { res.status(500).json({ error: err.message }); }
});


// ✅ Emergency alert from supervisor to driver
app.post('/drivers/emergency', async (req, res) => {
  try {
    const { driver_id, driver_name, alert_type, message } = req.body;
    // Broadcast to all supervisors
    emitToSupervisors('emergency_alert', req.body);
    // Also notify the specific driver
    if (driver_id) {
      emitToDriver(driver_id, 'emergency_alert', req.body);
      // Send push notification to driver
      try {
        const col = await getCol('drivers');
        const driver = await col.findOne({ _id: new ObjectId(driver_id) });
        if (driver?.push_token) {
          await sendPushNotification(
            driver.push_token,
            '🚨 Emergency Alert',
            alert_type + (message ? ': ' + message : ''),
            { type: 'emergency', alert_type }
          );
        }
      } catch(e) {}
    }
    console.log('🚨 Emergency alert:', alert_type, '→', driver_name);
    res.json({ ok: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});


// ═══════════════════════════════════════════════════════════════
//   FUEL MANAGEMENT ROUTES
// ═══════════════════════════════════════════════════════════════

// GET all vehicles (auto-built from drivers collection)
app.get('/vehicles', async (req, res) => {
  try {
    const col = await getCol('drivers');
    const drivers = await col.find({}).sort({ created_at: -1 }).toArray();
    const vehicles = drivers.map(d => ({
      _id: d._id,
      driver_name: d.name,
      driver_uid: d.uid,
      driver_phone: d.phone,
      vehicle_no: d.vehicle_no || '—',
      vehicle_type: d.vehicle_type || 'truck',
      fuel_level: d.fuel_level !== undefined ? d.fuel_level : 100,
      fuel_capacity: d.fuel_capacity || 60,
      total_distance_km: d.total_distance_km || 0,
      status: d.status || 'idle',
      lat: d.lat || null,
      lng: d.lng || null,
      location_updated: d.location_updated || null,
    }));
    res.json({ success: true, vehicles });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// PATCH driver fuel — manual top-up OR auto-deduct from GPS
app.patch('/drivers/:id/fuel', async (req, res) => {
  try {
    const { fuel_level, added_litres, distance_added, auto_deduct, topped_up_by } = req.body;
    const col = await getCol('drivers');
    let query;
    try { query = { _id: new ObjectId(req.params.id) }; }
    catch(e) { query = { uid: req.params.id }; }
    const driver = await col.findOne(query);
    if (!driver) return res.status(404).json({ success: false, error: 'Driver not found' });

    const newFuel = Math.max(0, Math.min(100, fuel_level !== undefined ? fuel_level : (driver.fuel_level || 100)));
    const updateFields = { fuel_level: Math.round(newFuel * 10) / 10, fuel_updated_at: new Date() };
    if (distance_added && distance_added > 0) {
      updateFields.total_distance_km = (driver.total_distance_km || 0) + distance_added;
    }

    // Log manual top-ups
    if (!auto_deduct && added_litres) {
      const logEntry = {
        type: 'topup', litres_added: added_litres,
        fuel_before: driver.fuel_level || 100, fuel_after: newFuel,
        topped_up_by: topped_up_by || 'supervisor', timestamp: new Date()
      };
      await col.updateOne(query, {
        $set: updateFields,
        $push: { fuel_log: { $each: [logEntry], $slice: -50 } }
      });
    } else {
      await col.updateOne(query, { $set: updateFields });
    }

    // Emit real-time to supervisors
    emitToSupervisors('fuel_update', {
      driver_id: req.params.id, driver_name: driver.name,
      fuel_level: updateFields.fuel_level,
      total_distance_km: updateFields.total_distance_km || driver.total_distance_km || 0,
      timestamp: new Date()
    });

    // Low fuel alert
    if (updateFields.fuel_level <= 15 && (driver.fuel_level || 100) > 15) {
      emitToSupervisors('fuel_critical', {
        driver_name: driver.name, fuel_level: updateFields.fuel_level,
        message: `🚨 ${driver.name} fuel CRITICAL (${Math.round(updateFields.fuel_level)}%)!`,
        timestamp: new Date()
      });
    }
    console.log(`⛽ Manual fuel: ${driver.name} → ${Math.round(updateFields.fuel_level)}%`);
    res.json({ success: true, fuel_level: updateFields.fuel_level });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// GET fuel log for a driver
app.get('/drivers/:id/fuel-log', async (req, res) => {
  try {
    const col = await getCol('drivers');
    let query;
    try { query = { _id: new ObjectId(req.params.id) }; }
    catch(e) { query = { uid: req.params.id }; }
    const driver = await col.findOne(query, { projection: { fuel_log:1, fuel_level:1, total_distance_km:1, name:1 } });
    if (!driver) return res.status(404).json({ success: false, error: 'Driver not found' });
    res.json({ success: true, fuel_level: driver.fuel_level||100, total_distance_km: driver.total_distance_km||0, fuel_log: (driver.fuel_log||[]).reverse() });
  } catch(err) { res.status(500).json({ error: err.message }); }
});


app.use(express.static("/home/ubuntu/smart-bin"));

// ✅ Use server.listen instead of app.listen for Socket.io
server.listen(PORT, () => { console.log("Server running on port " + PORT + " with Socket.io ✅"); });