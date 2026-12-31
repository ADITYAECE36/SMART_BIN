#define TINY_GSM_MODEM_SIM800
#define TINY_GSM_RX_BUFFER 1024

#include <TinyGsmClient.h>
#include <ArduinoHttpClient.h>
#include <HardwareSerial.h>
#include <TinyGPS++.h>
#include <Wire.h>
#include <Preferences.h>
#include <esp_task_wdt.h>

// ─── SIM800L Pins ──────────────────────────
#define MODEM_TX        27
#define MODEM_RX        26
#define MODEM_PWRKEY     4
#define MODEM_POWER_ON  23
#define MODEM_RST        5

// ─── Ultrasonic Pins ───────────────────────
#define TRIG_PIN        18
#define ECHO_PIN        19

// ─── GPS Pins (Neo-6M) ─────────────────────
#define GPS_RX_PIN      32
#define GPS_TX_PIN      33
#define GPS_BAUD        9600

// ─── MAX17048 Battery Monitor ──────────────
#define MAX17048_ADDRESS  0x75   // Standard I2C address for MAX17048
#define SDA_PIN           21
#define SCL_PIN           22

// ─── Bin Depth Calibration ─────────────────
#define BIN_EMPTY_CM    40.0    // Distance (cm) when bin is 0% full  ← SET THIS
#define BIN_FULL_CM      5.0    // Distance (cm) when bin is 100% full ← SET THIS

// ─── Ultrasonic scaling (sensor's real-world max reading) ──
#define SENSOR_MAX_PCT  80.0   // ← Change this to YOUR sensor's max reading

// ─── APN Settings ──────────────────────────
const char apn[]  = "airtelgprs.com";
const char user[] = "";
const char pass[] = "";

// ─── AWS EC2 Settings ──────────────────────
const char* SERVER    = "13.202.180.212";   // CHANGED: direct IP (no HTTPS redirect)
const int   PORT      = 3000;               // CHANGED: backend port
const char* ENDPOINT  = "/data";
const char* DEVICE_ID = "bin-01";

// ─── Timing / behaviour knobs ──────────────
#define GPS_SETUP_TIMEOUT_MS   90000UL   // max time to wait for first fix at boot
#define GPS_FIX_MAX_AGE_MS      5000UL   // how "fresh" a fix must be to be considered live
#define LOOP_INTERVAL_MS        5000UL   // delay between readings
#define WDT_TIMEOUT_SEC            240   // CHANGED: long enough for the whole setup()

#define FAILED_QUEUE_MAX            5    // how many failed payloads to buffer for retry

// ─── Objects ───────────────────────────────
HardwareSerial SerialAT(1);
HardwareSerial SerialGPS(2);
TinyGsm        modem(SerialAT);
TinyGPSPlus    gps;
Preferences    prefs;

bool modemReady = false;

// ─── GPS cache (decoupled from sending) ────
double lastLat        = 0.0;
double lastLng        = 0.0;
bool   hasEverFixed    = false;
unsigned long lastFixMillis = 0;

// ─── Simple retry queue for failed sends ───
String failedQueue[FAILED_QUEUE_MAX];
int    failedQueueCount = 0;

// ═══════════════════════════════════════════
//              MAX17048 FUNCTIONS
// ═══════════════════════════════════════════

uint16_t battReadRegister(uint8_t reg) {
  Wire.beginTransmission(MAX17048_ADDRESS);
  Wire.write(reg);
  Wire.endTransmission(false);
  Wire.requestFrom(MAX17048_ADDRESS, 2);
  if (Wire.available() == 2) {
    uint8_t msb = Wire.read();
    uint8_t lsb = Wire.read();
    return (msb << 8) | lsb;
  }
  return 0;
}

void battWriteRegister(uint8_t reg, uint16_t value) {
  Wire.beginTransmission(MAX17048_ADDRESS);
  Wire.write(reg);
  Wire.write((value >> 8) & 0xFF);
  Wire.write(value & 0xFF);
  Wire.endTransmission();
}

float battReadVoltage() {
  uint16_t raw = battReadRegister(0x02);
  return raw * 0.0001522;
}

// Smooth 1% steps using linear interpolation
float voltageToPercent(float voltage) {
  const float voltageTable[][2] = {
    {4.20, 100}, {4.15, 95},  {4.11, 90},
    {4.08, 85},  {4.02, 80},  {3.98, 75},
    {3.95, 70},  {3.91, 65},  {3.87, 60},
    {3.83, 55},  {3.79, 50},  {3.75, 45},
    {3.71, 40},  {3.67, 35},  {3.63, 30},
    {3.59, 25},  {3.55, 20},  {3.51, 15},
    {3.45, 10},  {3.40, 5},   {3.20, 2},
    {3.00, 0}
  };

  int tableSize = sizeof(voltageTable) / sizeof(voltageTable[0]);

  if (voltage >= voltageTable[0][0])          return 100.0;
  if (voltage <= voltageTable[tableSize-1][0]) return 0.0;

  for (int i = 0; i < tableSize - 1; i++) {
    float v_high = voltageTable[i][0];
    float v_low  = voltageTable[i + 1][0];
    if (voltage <= v_high && voltage >= v_low) {
      float p_high = voltageTable[i][1];
      float p_low  = voltageTable[i + 1][1];
      return p_low + (p_high - p_low) * (voltage - v_low) / (v_high - v_low);
    }
  }
  return 0.0;
}

// Returns battery percentage (0–100), or -1 if sensor not found
float getBatteryPercent() {
  float voltage = battReadVoltage();
  if (voltage < 2.5 || voltage > 4.5) {
    Serial.println("⚠️  Battery sensor read error or not connected!");
    return -1.0;
  }
  return voltageToPercent(voltage);
}

// ═══════════════════════════════════════════
//            GPS FUNCTIONS (DECOUPLED)
// ═══════════════════════════════════════════

void feedGPS() {
  while (SerialGPS.available()) {
    gps.encode(SerialGPS.read());
  }
}

bool gpsHasFix() {
  return gps.location.isValid() && gps.location.age() < GPS_FIX_MAX_AGE_MS;
}

// Non-blocking: call this often. Updates the cached last-known-good
// coordinates whenever a live fix is available. Never blocks.
void updateGPSCache() {
  feedGPS();
  if (gpsHasFix()) {
    lastLat       = gps.location.lat();
    lastLng       = gps.location.lng();
    hasEverFixed  = true;
    lastFixMillis = millis();
  }
}

// Persist last known GPS fix to flash so it survives reboots.
// Rate-limited by caller (don't call every loop — flash has limited write cycles).
void saveGPSToFlash() {
  prefs.begin("gps", false);
  prefs.putDouble("lat", lastLat);
  prefs.putDouble("lng", lastLng);
  prefs.end();
}

void loadGPSFromFlash() {
  prefs.begin("gps", true);
  lastLat = prefs.getDouble("lat", 0.0);
  lastLng = prefs.getDouble("lng", 0.0);
  prefs.end();
  hasEverFixed = (lastLat != 0.0 || lastLng != 0.0);
  if (hasEverFixed) {
    Serial.println("📍 Loaded last known GPS location from flash:");
    Serial.print("   Lat: "); Serial.println(lastLat, 6);
    Serial.print("   Lng: "); Serial.println(lastLng, 6);
  } else {
    Serial.println("📍 No previous GPS fix stored in flash yet.");
  }
}

// Bounded wait for a first fix at boot. NEVER blocks forever.
// Returns true if a live fix was acquired within the timeout.
bool waitForGPSFixTimeout(unsigned long timeoutMs) {
  if (gpsHasFix()) {
    updateGPSCache();
    return true;
  }

  Serial.println("\n⏳ Waiting for GPS satellite fix (bounded)...");
  Serial.println("   (Place device under open sky)");
  Serial.print("   Searching");

  unsigned long start     = millis();
  unsigned long lastPrint = millis();
  int dotCount = 0;

  while (millis() - start < timeoutMs) {
    esp_task_wdt_reset();
    feedGPS();

    if (gpsHasFix()) {
      updateGPSCache();
      saveGPSToFlash();
      Serial.println("\n✅ GPS Fix acquired!");
      Serial.print("✅ Latitude   : "); Serial.println(gps.location.lat(), 6);
      Serial.print("✅ Longitude  : "); Serial.println(gps.location.lng(), 6);
      Serial.print("🛰️  Satellites : "); Serial.println(gps.satellites.value());
      return true;
    }

    if (millis() - lastPrint >= 1000) {
      Serial.print(".");
      dotCount++;
      lastPrint = millis();
      if (dotCount >= 30) {
        Serial.print("\n   Searching");
        dotCount = 0;
      }
    }
  }

  Serial.println("\n⚠️  GPS fix timed out — continuing without a live fix.");
  if (hasEverFixed) {
    Serial.println("   Will use last known GPS location instead.");
  } else {
    Serial.println("   No previous fix available either — lat/lng will be 0,0 until GPS locks.");
  }
  return false;
}

// ═══════════════════════════════════════════
//          ULTRASONIC — FILL LEVEL %
// ═══════════════════════════════════════════
float getDistance() {
  // Take 5 readings and use median to filter noise/spikes
  float readings[5];
  int   validCount = 0;

  for (int i = 0; i < 5; i++) {
    digitalWrite(TRIG_PIN, LOW);
    delayMicroseconds(4);
    digitalWrite(TRIG_PIN, HIGH);
    delayMicroseconds(10);
    digitalWrite(TRIG_PIN, LOW);

    long duration = pulseIn(ECHO_PIN, HIGH, 38000);

    if (duration > 0) {
      readings[validCount++] = duration * 0.034 / 2.0;
    }
    delay(15);
  }

  if (validCount == 0) return -1;

  for (int i = 0; i < validCount - 1; i++) {
    for (int j = i + 1; j < validCount; j++) {
      if (readings[j] < readings[i]) {
        float tmp = readings[i];
        readings[i] = readings[j];
        readings[j] = tmp;
      }
    }
  }

  return readings[validCount / 2];
}

float distanceToFillPercent(float distCm) {
  if (distCm >= BIN_EMPTY_CM) return 0.0;
  if (distCm <= BIN_FULL_CM)  return 100.0;

  float rawFill = (BIN_EMPTY_CM - distCm) /
                  (BIN_EMPTY_CM - BIN_FULL_CM) * SENSOR_MAX_PCT;

  float scaledFill = (rawFill / SENSOR_MAX_PCT) * 100.0;

  if (scaledFill < 0.0)   scaledFill = 0.0;
  if (scaledFill > 100.0) scaledFill = 100.0;

  return scaledFill;
}

// ═══════════════════════════════════════════
//        FAILED-SEND RETRY QUEUE HELPERS
// ═══════════════════════════════════════════

void queueFailedPayload(const String &payload) {
  if (failedQueueCount >= FAILED_QUEUE_MAX) {
    // Drop oldest to make room (ring-buffer style)
    for (int i = 1; i < FAILED_QUEUE_MAX; i++) {
      failedQueue[i - 1] = failedQueue[i];
    }
    failedQueueCount = FAILED_QUEUE_MAX - 1;
  }
  failedQueue[failedQueueCount++] = payload;
  Serial.print("🗃️  Queued failed payload for retry. Queue size: ");
  Serial.println(failedQueueCount);
}

bool postPayload(const String &payload) {
  TinyGsmClient freshClient(modem);
  HttpClient    http(freshClient, SERVER, PORT);
  http.setTimeout(10000);

  int err = http.post(ENDPOINT, "application/json", payload);
  if (err != 0) {
    Serial.println("❌ Connection error: " + String(err));
    http.stop();
    return false;
  }

  int    status = http.responseStatusCode();
  String resp   = http.responseBody();
  http.stop();

  if (status == 200) {
    Serial.println("✅ Saved to MongoDB successfully!");
    return true;
  }

  Serial.println("❌ Server returned status: " + String(status));
  Serial.println("   Response : " + resp);
  return false;
}

void retryFailedQueue() {
  if (failedQueueCount == 0) return;
  if (!modem.isGprsConnected()) return;

  Serial.print("🔁 Retrying "); Serial.print(failedQueueCount); Serial.println(" queued payload(s)...");

  int remaining = 0;
  String stillFailed[FAILED_QUEUE_MAX];

  for (int i = 0; i < failedQueueCount; i++) {
    esp_task_wdt_reset();
    if (!postPayload(failedQueue[i])) {
      stillFailed[remaining++] = failedQueue[i];
    }
  }

  for (int i = 0; i < remaining; i++) {
    failedQueue[i] = stillFailed[i];
  }
  failedQueueCount = remaining;
}

// ═══════════════════════════════════════════
//              SETUP
// ═══════════════════════════════════════════
void setup() {
  Serial.begin(115200);
  delay(3000);

  // ─── Watchdog (works on ESP32 core 2.x and 3.x) ───
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  esp_task_wdt_config_t wdt_config = {
    .timeout_ms     = WDT_TIMEOUT_SEC * 1000,
    .idle_core_mask = 0,
    .trigger_panic  = true
  };
  if (esp_task_wdt_reconfigure(&wdt_config) != ESP_OK) {
    esp_task_wdt_init(&wdt_config);
  }
#else
  esp_task_wdt_init(WDT_TIMEOUT_SEC, true);
#endif
  esp_task_wdt_add(NULL);

  // ─── Ultrasonic Setup ──────────────────
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  digitalWrite(TRIG_PIN, LOW);

  // ─── I2C + Battery Monitor Setup ───────
  Wire.begin(SDA_PIN, SCL_PIN);
  battWriteRegister(0x06, 0x4000);  // Quick-start command
  delay(1000);
  Serial.println("✅ MAX17048 Battery Monitor Ready!");

  // ─── GPS Setup ─────────────────────────
  SerialGPS.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  Serial.println("✅ GPS Serial started on RX=32, TX=33");
  loadGPSFromFlash();   // recover last known location immediately, before any fix

  Serial.println("================================");
  Serial.println("   Smart Bin → AWS EC2 Cloud    ");
  Serial.println("================================");
  Serial.println("Initializing GSM...");

  // ─── Modem Pin Setup ───────────────────
  pinMode(MODEM_PWRKEY,   OUTPUT);
  pinMode(MODEM_POWER_ON, OUTPUT);
  pinMode(MODEM_RST,      OUTPUT);

  digitalWrite(MODEM_POWER_ON, HIGH);
  digitalWrite(MODEM_RST,      HIGH);

  SerialAT.begin(9600, SERIAL_8N1, MODEM_RX, MODEM_TX);
  delay(3000);

  // ─── Power ON Sequence ─────────────────
  digitalWrite(MODEM_PWRKEY, LOW);
  delay(1000);
  digitalWrite(MODEM_PWRKEY, HIGH);
  delay(2000);
  digitalWrite(MODEM_PWRKEY, LOW);
  delay(5000);

  Serial.println("\n--- Modem Info ---");
  Serial.println(modem.getModemInfo());

  Serial.println("\n--- Waiting for Network ---");
  if (!modem.waitForNetwork()) {
    Serial.println("❌ Network failed! Restarting...");
    delay(3000);
    ESP.restart();
  }
  Serial.println("✅ Network OK!");

  int signal = modem.getSignalQuality();
  Serial.print("✅ Signal Quality: ");
  Serial.println(signal);

  Serial.println("\n--- Connecting GPRS ---");
  if (!modem.gprsConnect(apn, user, pass)) {
    Serial.println("❌ GPRS Failed! Restarting...");
    delay(3000);
    ESP.restart();
  }
  Serial.println("✅ GPRS Connected!");
  Serial.print("✅ IP Address: ");
  Serial.println(modem.localIP());

  Serial.println("\n--- Checking EC2 Server ---");
  TinyGsmClient testClient(modem);
  if (testClient.connect(SERVER, PORT)) {
    Serial.println("✅ EC2 server reachable!");
    testClient.stop();
  } else {
    Serial.println("⚠️  EC2 not reachable yet — continuing anyway");
  }

  // ─── GPS: bounded wait only, never blocks forever ──
  waitForGPSFixTimeout(GPS_SETUP_TIMEOUT_MS);

  Serial.println("\n================================");
  Serial.println("  Setup Done! Sending Data...   ");
  Serial.println("================================\n");

  modemReady = true;
}

// ═══════════════════════════════════════════
//              SEND TO AWS
// ═══════════════════════════════════════════
void sendToAWS(float distCm, float fillPercent, bool binFull, float battPercent) {

  // Non-blocking — just refresh cache if a live fix happens to be available
  updateGPSCache();

  bool  liveGpsValid = gpsHasFix();
  long  gpsAgeSec     = hasEverFixed ? (long)((millis() - lastFixMillis) / 1000) : -1;

  if (!modem.isGprsConnected()) {
    Serial.println("⚠️  GPRS dropped! Reconnecting...");
    if (!modem.gprsConnect(apn, user, pass)) {
      Serial.println("❌ GPRS reconnect failed — skipping this reading");
      return;
    }
    Serial.println("✅ GPRS reconnected!");
    delay(2000);
  }

  // ─── Build JSON Payload ────────────────
  String payload = "{";
  payload += "\"device_id\":\""   + String(DEVICE_ID)                    + "\",";
  payload += "\"lat\":"           + String(lastLat, 6)                   + ",";
  payload += "\"lng\":"           + String(lastLng, 6)                   + ",";
  payload += "\"has_location\":"  + String(hasEverFixed ? "true" : "false") + ",";
  payload += "\"gps_valid\":"     + String(liveGpsValid ? "true" : "false") + ",";
  payload += "\"gps_age_sec\":"   + String(gpsAgeSec)                    + ",";
  payload += "\"distance_cm\":"   + String(distCm, 2)                    + ",";
  payload += "\"distance\":"      + String(distCm, 2)                    + ",";
  payload += "\"fill_level\":"    + String(fillPercent, 1)               + ",";
  payload += "\"fill_pct\":"      + String(fillPercent, 1)               + ",";
  payload += "\"satellites\":"    + String(gps.satellites.value())       + ",";
  payload += "\"bin_full\":"      + String(binFull ? "true" : "false")   + ",";
  payload += "\"battery_pct\":"   + String(battPercent, 0)               + ",";
  payload += "\"battery\":"       + String(battPercent, 0)               + ",";
  payload += "\"device_ts\":"     + String(millis());
  payload += "}";

  Serial.println("📦 Payload  : " + payload);
  Serial.println("📡 Sending to AWS EC2...");

  bool ok = postPayload(payload);
  if (!ok) {
    Serial.println("⚠️  Send failed — queueing for retry next cycle");
    queueFailedPayload(payload);
  } else {
    // If we got a live fix this cycle, persist it (rate-limited: only on successful send)
    if (liveGpsValid) {
      saveGPSToFlash();
    }
    // Opportunistically flush any previously queued failures
    retryFailedQueue();
  }
}

// ═══════════════════════════════════════════
//              MAIN LOOP
// ═══════════════════════════════════════════
void loop() {
  esp_task_wdt_reset();
  feedGPS();

  if (!modemReady) {
    Serial.println("❌ Modem not ready! Restarting...");
    delay(3000);
    ESP.restart();
  }

  Serial.println("─────────────────────────────────");

  // ─── Read Ultrasonic ───────────────────
  float dist = getDistance();

  if (dist < 0) {
    Serial.println("⚠️  Ultrasonic sensor error — skipping this reading");
    delay(2000);
    return;
  }

  float fillPercent = distanceToFillPercent(dist);
  bool  binFull     = (fillPercent >= 90.0);  // 90%+ = treat as full

  // ─── Read Battery ──────────────────────
  float battVoltage = battReadVoltage();
  float battPercent = getBatteryPercent();

  // ─── Print All Readings ────────────────
  Serial.print("📏 Distance   : "); Serial.print(dist, 2);        Serial.println(" cm");
  Serial.print("🗑️  Fill Level : "); Serial.print(fillPercent, 1); Serial.println(" %");
  Serial.print("🗑️  Bin Full   : "); Serial.println(binFull ? "YES 🔴" : "NO  🟢");
  Serial.print("🔋 Battery V  : "); Serial.print(battVoltage, 2); Serial.println(" V");

  if (battPercent >= 0) {
    Serial.print("🔋 Battery %  : "); Serial.print(battPercent, 0); Serial.println(" %");
    if      (battPercent == 100) Serial.println("🔋 Status     : Full");
    else if (battPercent >= 80)  Serial.println("🔋 Status     : Good");
    else if (battPercent >= 50)  Serial.println("🔋 Status     : Medium");
    else if (battPercent >= 20)  Serial.println("🔋 Status     : Low");
    else if (battPercent >= 10)  Serial.println("🔋 Status     : Very Low");
    else                         Serial.println("🔋 Status     : CRITICAL! Charge Now");
  } else {
    Serial.println("🔋 Battery    : Sensor not detected");
    battPercent = -1;
  }

  // ─── GPS Status (non-blocking, informational only) ──
  updateGPSCache();
  if (gpsHasFix()) {
    Serial.print("📍 GPS Live   : ");
    Serial.print(gps.location.lat(), 6);
    Serial.print(", ");
    Serial.println(gps.location.lng(), 6);
    Serial.print("🛰️  Satellites : ");
    Serial.println(gps.satellites.value());
  } else if (hasEverFixed) {
    long ageSec = (millis() - lastFixMillis) / 1000;
    Serial.print("📍 GPS Cached : ");
    Serial.print(lastLat, 6);
    Serial.print(", ");
    Serial.print(lastLng, 6);
    Serial.print("  (age: ");
    Serial.print(ageSec);
    Serial.println("s)");
  } else {
    Serial.println("📍 GPS        : No fix yet — sending without location");
  }

  // ─── Send to AWS (never blocked by GPS) ────
  sendToAWS(dist, fillPercent, binFull, battPercent);

  Serial.println("⏳ Next reading in 5 seconds...");
  Serial.println("─────────────────────────────────\n");

  // ─── Keep feeding GPS + watchdog during wait ───
  unsigned long waitStart = millis();
  while (millis() - waitStart < LOOP_INTERVAL_MS) {
    esp_task_wdt_reset();
    feedGPS();
    delay(10);
  }
}