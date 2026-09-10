/* ============================================================
   خادم إشعارات "نبض وطقس" — Web Push حقيقي وموثوق
   ============================================================
   هذا الخادم هو المسؤول الفعلي عن الفحص الدوري (وليس هاتف
   المستخدم)، لذلك يعمل حتى لو كان تطبيق المستخدم مغلقًا تمامًا
   أو هاتفه في وضع توفير الطاقة — لأن نظام التشغيل (أندرويد
   عبر FCM أو آيفون عبر APNs، والمتصفح يتولى الوسيط) هو من
   يوقظ التطبيق لعرض الإشعار، وليس جافاسكريبت يعمل في الخلفية.
   ============================================================ */

const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const webpush = require("web-push");
const cron = require("node-cron");

const DATA_FILE = path.join(__dirname, "subscriptions.json");
const PORT = process.env.PORT || 3000;

/* ---------------- إعداد VAPID ---------------- */

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_CONTACT =
  process.env.VAPID_CONTACT || "mailto:admin@example.com";

if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
  console.error(
    "خطأ: يجب ضبط VAPID_PUBLIC_KEY و VAPID_PRIVATE_KEY كمتغيرات بيئة قبل التشغيل."
  );
  process.exit(1);
}

webpush.setVapidDetails(
  VAPID_CONTACT,
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY
);

/* ---------------- تخزين الاشتراكات ---------------- */

function loadSubs() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch (e) {
    return {};
  }
}

let writing = false;
let pendingWrite = null;

function saveSubs(subs) {
  if (writing) {
    pendingWrite = subs;
    return;
  }

  writing = true;

  fs.writeFile(
    DATA_FILE,
    JSON.stringify(subs, null, 2),
    (err) => {
      writing = false;

      if (err) {
        console.error("save subscriptions failed:", err.message);
      }

      if (pendingWrite) {
        const next = pendingWrite;
        pendingWrite = null;
        saveSubs(next);
      }
    }
  );
}

let subscriptions = loadSubs();

/* ---------------- خادم الويب ---------------- */

const app = express();

app.use(cors());
app.use(express.json());

/* ---------------- فحص حالة الخادم ---------------- */

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    subscribers: Object.keys(subscriptions).length
  });
});

/* ---------------- مفتاح VAPID العام ---------------- */

app.get("/vapid-public-key", (req, res) => {
  res.json({
    publicKey: VAPID_PUBLIC_KEY
  });
});

/* ---------------- تسجيل الاشتراك ---------------- */

app.post("/subscribe", (req, res) => {
  const {
    subscription,
    lat,
    lon,
    city,
    settings
  } = req.body || {};

  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({
      error: "بيانات الاشتراك ناقصة"
    });
  }

  const key = subscription.endpoint;
  const existing = subscriptions[key] || {};

  subscriptions[key] = {
    subscription,

    lat:
      typeof lat === "number"
        ? lat
        : existing.lat ?? 36.8065,

    lon:
      typeof lon === "number"
        ? lon
        : existing.lon ?? 10.1815,

    city:
      city ||
      existing.city ||
      "موقع غير محدد",

    settings:
      settings ||
      existing.settings ||
      {
        alerts: true
      },

    riskState:
      existing.riskState ||
      {},

    updatedAt: Date.now()
  };

  saveSubs(subscriptions);

  res.json({
    ok: true
  });
});

/* ---------------- إلغاء الاشتراك ---------------- */

app.post("/unsubscribe", (req, res) => {
  const {
    endpoint
  } = req.body || {};

  if (
    endpoint &&
    subscriptions[endpoint]
  ) {
    delete subscriptions[endpoint];
    saveSubs(subscriptions);
  }

  res.json({
    ok: true
  });
});

/* ============================================================
   اختبار إشعار فوري
   ============================================================ */

app.get("/test-push", async (req, res) => {
  const keys = Object.keys(subscriptions);

  if (!keys.length) {
    return res.status(404).json({
      ok: false,
      error: "لا يوجد مشترك"
    });
  }

  const key = keys[0];
  const entry = subscriptions[key];

  const result = await sendPush(
    entry,
    "🔔 اختبار الإشعارات",
    "إذا ظهر هذا الإشعار على هاتفك، فإن Web Push يعمل بنجاح.",
    "test-push"
  );

  res.json({
    ok: result === true,
    result
  });
});

/* ============================================================
   دالة إرسال الإشعار
   ============================================================ */

async function sendPush(
  subEntry,
  title,
  body,
  tag
) {
  try {
    await webpush.sendNotification(
      subEntry.subscription,
      JSON.stringify({
        title,
        body,
        tag
      })
    );

    return true;

  } catch (err) {

    if (
      err.statusCode === 404 ||
      err.statusCode === 410
    ) {
      return "expired";
    }

    console.error(
      "push error:",
      err.statusCode,
      err.body || err.message
    );

    return false;
  }
}

/* ============================================================
   تشغيل الخادم
   ============================================================ */

app.listen(PORT, () => {
  console.log(
    "نبض وطقس - خادم Push يعمل على المنفذ " +
    PORT
  );
});

/* ============================================================
   منطق تقييم الخطر
   ============================================================ */

function evaluateDanger(
  current,
  hourlyProb0
) {
  const code =
    current.weather_code;

  const wind =
    Number(
      current.wind_speed_10m || 0
    );

  const gust =
    Number(
      current.wind_gusts_10m || 0
    );

  const temp =
    Number(
      current.temperature_2m || 0
    );

  const rain =
    Number(
      hourlyProb0 || 0
    );

  return {
    storm:
      [95, 96, 99].includes(code),

    snow:
      [71, 73, 75, 77, 85, 86].includes(code),

    heavyRain:
      rain >= 70 ||
      [65, 82].includes(code),

    strongWind:
      gust >= 70 ||
      wind >= 55,

    extremeHeat:
      temp >= 40,

    temp
  };
}

/* ============================================================
   فحص الطقس لكل مشترك
   ============================================================ */

async function checkWeatherForAll() {

  const keys =
    Object.keys(subscriptions);

  let removedAny = false;

  for (const key of keys) {

    const entry =
      subscriptions[key];

    const {
      lat,
      lon,
      city,
      settings,
      riskState
    } = entry;

    if (
      !settings ||
      !settings.alerts
    ) {
      continue;
    }

    try {

      const url =
        "https://api.open-meteo.com/v1/forecast" +
        "?latitude=" +
        encodeURIComponent(lat) +
        "&longitude=" +
        encodeURIComponent(lon) +
        "&current=temperature_2m,wind_speed_10m,wind_gusts_10m,weather_code" +
        "&hourly=precipitation_probability" +
        "&timezone=auto&forecast_days=1";

      const r =
        await fetch(url);

      if (!r.ok) {
        continue;
      }

      const d =
        await r.json();

      const prob0 =
        d.hourly?.precipitation_probability?.[0] ??
        0;

      const danger =
        evaluateDanger(
          d.current,
          prob0
        );

      const checks = [

        [
          "storms",
          danger.storm,
          "⛈️ تنبيه عاصفة رعدية",
          "تشير بيانات الطقس إلى احتمال عاصفة رعدية في " +
            city +
            "."
        ],

        [
          "snow",
          danger.snow,
          "❄️ تنبيه ثلوج",
          "تشير التوقعات إلى تساقط ثلوج في " +
            city +
            "."
        ],

        [
          "wind",
          danger.strongWind,
          "💨 تنبيه رياح قوية",
          "سرعة الرياح أو الهبات مرتفعة حاليًا في " +
            city +
            "."
        ],

        [
          "heat",
          danger.extremeHeat,
          "🌡️ تنبيه حرارة شديدة",
          "درجة الحرارة الحالية مرتفعة جدًا (" +
            Math.round(danger.temp) +
            "°) في " +
            city +
            "."
        ],

        [
          "flood",
          danger.heavyRain,
          "🌊 تنبيه أمطار غزيرة",
          "احتمال أمطار غزيرة مرتفع في " +
            city +
            " وقد يرفع خطر السيول."
        ]

      ];

      for (
        const [
          settingKey,
          isDangerNow,
          title,
          body
        ] of checks
      ) {

        const wasDangerous =
          !!riskState[settingKey];

        if (
          isDangerNow &&
          !wasDangerous &&
          settings[settingKey]
        ) {

          const result =
            await sendPush(
              entry,
              title,
              body,
              settingKey
            );

          if (
            result === "expired"
          ) {

            delete subscriptions[key];

            removedAny = true;

            break;
          }
        }

        riskState[settingKey] =
          isDangerNow;
      }

    } catch (e) {

      console.error(
        "weather check failed for",
        city,
        e.message
      );
    }
  }

  if (
    removedAny ||
    keys.length
  ) {
    saveSubs(subscriptions);
  }
}

/* ============================================================
   حساب المسافة بين نقطتين
   ============================================================ */

function distanceKm(
  lat1,
  lon1,
  lat2,
  lon2
) {

  const R = 6371;

  const dLat =
    ((lat2 - lat1) *
      Math.PI) /
    180;

  const dLon =
    ((lon2 - lon1) *
      Math.PI) /
    180;

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(
      (lat1 * Math.PI) /
        180
    ) *
    Math.cos(
      (lat2 * Math.PI) /
        180
    ) *
    Math.sin(dLon / 2) ** 2;

  return (
    R *
    2 *
    Math.atan2(
      Math.sqrt(a),
      Math.sqrt(1 - a)
    )
  );
}

/* ============================================================
   فحص الزلازل الكبيرة
   ============================================================ */

async function checkEarthquakes() {

  try {

    const url =
      "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_hour.geojson";

    const r =
      await fetch(url);

    if (!r.ok) {
      return;
    }

    const d =
      await r.json();

    const feats =
      d.features || [];

    if (!feats.length) {
      return;
    }

    let changed = false;

    for (
      const key of
      Object.keys(subscriptions)
    ) {

      const entry =
        subscriptions[key];

      if (
        !entry.settings ||
        !entry.settings.earthquake
      ) {
        continue;
      }

      for (
        const f of feats
      ) {

        const [
          eqLon,
          eqLat
        ] =
          f.geometry.coordinates;

        const mag =
          f.properties?.mag ?? 0;

        if (mag < 5) {
          continue;
        }

        const dist =
          distanceKm(
            entry.lat,
            entry.lon,
            eqLat,
            eqLon
          );

        if (dist > 1500) {
          continue;
        }

        const notifiedKey =
          "eq_" + f.id;

        if (
          entry.riskState[
            notifiedKey
          ]
        ) {
          continue;
        }

        const result =
          await sendPush(
            entry,

            "🌍 زلزال بقوة " +
              mag.toFixed(1),

            (
              f.properties?.place ||
              "حدث زلزالي مسجل حديثًا"
            ) +
              " (على بعد ~" +
              Math.round(dist) +
              " كم تقريبًا)",

            notifiedKey
          );

        if (
          result === "expired"
        ) {

          delete subscriptions[key];

          changed = true;

          break;
        }

        entry.riskState[
          notifiedKey
        ] = true;

        changed = true;
      }
    }

    if (changed) {
      saveSubs(subscriptions);
    }

  } catch (e) {

    console.error(
      "earthquake check failed",
      e.message
    );
  }
}

/* ============================================================
   الجدولة الدورية
   ============================================================ */

/* كل 15 دقيقة: فحص الطقس */

cron.schedule(
  "*/15 * * * *",
  () => {
    checkWeatherForAll();
  }
);

/* كل ساعة: فحص الزلازل الكبيرة */

cron.schedule(
  "0 * * * *",
  () => {
    checkEarthquakes();
  }
);

/* ============================================================
   فحص أولي عند إقلاع الخادم
   ============================================================ */

checkWeatherForAll();
checkEarthquakes();
