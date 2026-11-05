/* ============================================================
   خادم إشعارات "نبض وطقس" — Web Push حقيقي وموثوق
   ============================================================
   هذا الخادم هو المسؤول الفعلي عن الفحص الدوري (وليس هاتف
   المستخدم)، لذلك تصل الإشعارات حتى لو كان التطبيق مغلقًا تمامًا:
   نظام التشغيل (أندرويد عبر FCM، آيفون عبر APNs) هو من يوقظ
   التطبيق لعرض الإشعار.

   ما يفعله:
   - يحفظ اشتراكات المستخدمين (موقعهم + إعداداتهم + لغتهم)
   - كل 15 دقيقة: يفحص الطقس لموقع كل مشترك
   - كل 10 دقائق: يفحص الزلازل (USGS) ويحسب مستوى الزلزال
     ومستوى مؤشر التسونامي (للزلازل البحرية فقط) لكل مشترك
   - يرسل الإشعار عند تحقق الشرط فقط، ويمنع التكرار
   - يحذف الاشتراكات المنتهية تلقائيًا

   ملاحظة صادقة: عتبات الزلازل/التسونامي تقديرية وضعها التطبيق،
   وليست إنذارًا رسميًا، وتُذكر هكذا في نص الإشعار نفسه.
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
const VAPID_CONTACT = process.env.VAPID_CONTACT || "mailto:admin@example.com";

if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
  console.error(
    "خطأ: يجب ضبط VAPID_PUBLIC_KEY و VAPID_PRIVATE_KEY كمتغيرات بيئة قبل التشغيل."
  );
  process.exit(1);
}

webpush.setVapidDetails(VAPID_CONTACT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

/* ---------------- تخزين بسيط في ملف JSON ---------------- */
/* يكفي لعدد مستخدمين متوسط. ملاحظة: على الخطة المجانية في Render
   يُمسح القرص عند إعادة النشر/إعادة التشغيل؛ والتطبيق يعيد تسجيل
   اشتراكه تلقائيًا في كل مرة يُفتح فيها. لاستمرارية أقوى استبدل
   الملف بقاعدة بيانات حقيقية. */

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
  fs.writeFile(DATA_FILE, JSON.stringify(subs, null, 2), () => {
    writing = false;
    if (pendingWrite) {
      const next = pendingWrite;
      pendingWrite = null;
      saveSubs(next);
    }
  });
}

let subscriptions = loadSubs();

const status = {
  startedAt: Date.now(),
  lastWeatherCheck: null,
  lastQuakeCheck: null,
  lastQuakeCheckOk: null,
  pushesSent: 0
};

/* ---------------- اللغات (عربي / إنجليزي / فرنسي) ---------------- */

function langOf(entry) {
  const l = entry && entry.settings && entry.settings.lang;
  return l === "en" || l === "fr" ? l : "ar";
}

const LEVEL_NAMES = {
  ar: ["طبيعي", "تنبيه", "توخي الحذر", "خطر", "شديد"],
  en: ["Normal", "Alert", "Caution", "Danger", "Severe"],
  fr: ["Normal", "Alerte", "Prudence", "Danger", "Sévère"]
};

const MSG = {
  ar: {
    storm: ["⛈️ تنبيه عاصفة رعدية", (c) => "تشير بيانات الطقس إلى احتمال عاصفة رعدية في " + c + "."],
    snow: ["❄️ تنبيه ثلوج", (c) => "تشير التوقعات إلى تساقط ثلوج في " + c + "."],
    fog: ["🌫️ تنبيه ضباب كثيف", (c) => "تشير بيانات الطقس إلى ضباب كثيف يقلل الرؤية في " + c + "."],
    wind: ["💨 تنبيه رياح قوية", (c) => "سرعة الرياح أو الهبات مرتفعة حاليًا في " + c + "."],
    heat: ["🌡️ تنبيه حرارة شديدة", (c, t) => "درجة الحرارة الحالية مرتفعة جدًا (" + t + "°) في " + c + "."],
    flood: ["🌊 تنبيه أمطار غزيرة", (c) => "احتمال أمطار غزيرة مرتفع في " + c + " وقد يرفع خطر السيول."],
    quakeTitle: (lvl) => "🌍 زلزال — " + lvl,
    quakeBody: (mag, dist, depth, place) =>
      "قوة " + mag + " على بعد ~" + dist + " كم منك (عمق " + depth + " كم) — " + place + ". المصدر: USGS",
    tsuTitle: (lvl) => "🌊 مؤشر تسونامي — " + lvl,
    tsuBody: (mag, dist) =>
      "زلزال بحري قوة " + mag + " على بعد ~" + dist +
      " كم منك. مؤشر آلي تقريبي وليس إنذارًا رسميًا — تابع مراكز الإنذار الرسمية. المصدر: USGS",
    testTitle: "✅ اختبار نبض وطقس",
    testBody: "الإشعارات الخلفية تعمل. يمكنك إغلاق التطبيق، ستصلك التنبيهات."
  },
  en: {
    storm: ["⛈️ Thunderstorm alert", (c) => "Weather data indicates a possible thunderstorm in " + c + "."],
    snow: ["❄️ Snow alert", (c) => "Forecasts indicate snowfall in " + c + "."],
    fog: ["🌫️ Dense fog alert", (c) => "Weather data indicates dense fog reducing visibility in " + c + "."],
    wind: ["💨 Strong wind alert", (c) => "Wind speed or gusts are currently high in " + c + "."],
    heat: ["🌡️ Extreme heat alert", (c, t) => "The current temperature is very high (" + t + "°) in " + c + "."],
    flood: ["🌊 Heavy rain alert", (c) => "High chance of heavy rain in " + c + " that may raise flood risk."],
    quakeTitle: (lvl) => "🌍 Earthquake — " + lvl,
    quakeBody: (mag, dist, depth, place) =>
      "Magnitude " + mag + ", ~" + dist + " km from you (depth " + depth + " km) — " + place + ". Source: USGS",
    tsuTitle: (lvl) => "🌊 Tsunami indicator — " + lvl,
    tsuBody: (mag, dist) =>
      "Offshore quake, magnitude " + mag + ", ~" + dist +
      " km from you. Approximate automatic indicator, not an official warning — follow official warning centers. Source: USGS",
    testTitle: "✅ Nabd Watar test",
    testBody: "Background notifications work. You can close the app; alerts will reach you."
  },
  fr: {
    storm: ["⛈️ Alerte orage", (c) => "Les données météo indiquent un orage possible à " + c + "."],
    snow: ["❄️ Alerte neige", (c) => "Les prévisions indiquent des chutes de neige à " + c + "."],
    fog: ["🌫️ Alerte brouillard dense", (c) => "Brouillard dense réduisant la visibilité à " + c + "."],
    wind: ["💨 Alerte vent fort", (c) => "Vitesse du vent ou rafales actuellement élevées à " + c + "."],
    heat: ["🌡️ Alerte chaleur extrême", (c, t) => "La température actuelle est très élevée (" + t + "°) à " + c + "."],
    flood: ["🌊 Alerte fortes pluies", (c) => "Forte probabilité de fortes pluies à " + c + " pouvant accroître le risque d'inondation."],
    quakeTitle: (lvl) => "🌍 Séisme — " + lvl,
    quakeBody: (mag, dist, depth, place) =>
      "Magnitude " + mag + ", à ~" + dist + " km de vous (profondeur " + depth + " km) — " + place + ". Source : USGS",
    tsuTitle: (lvl) => "🌊 Indicateur tsunami — " + lvl,
    tsuBody: (mag, dist) =>
      "Séisme en mer, magnitude " + mag + ", à ~" + dist +
      " km de vous. Indicateur automatique approximatif, pas une alerte officielle — suivez les centres d'alerte officiels. Source : USGS",
    testTitle: "✅ Test Nabd Watar",
    testBody: "Les notifications en arrière-plan fonctionnent. Vous pouvez fermer l'application."
  }
};

/* ---------------- خادم الويب ---------------- */

const app = express();
app.use(cors());
app.use(express.json({ limit: "50kb" }));

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    subscribers: Object.keys(subscriptions).length,
    uptimeMinutes: Math.round((Date.now() - status.startedAt) / 60000),
    lastWeatherCheck: status.lastWeatherCheck,
    lastQuakeCheck: status.lastQuakeCheck,
    lastQuakeCheckOk: status.lastQuakeCheckOk,
    pushesSent: status.pushesSent
  });
});

app.get("/vapid-public-key", (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

app.post("/subscribe", (req, res) => {
  const { subscription, lat, lon, city, settings } = req.body || {};

  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: "بيانات الاشتراك ناقصة" });
  }

  const key = subscription.endpoint;
  const existing = subscriptions[key] || {};

  const okLat = typeof lat === "number" && lat >= -90 && lat <= 90;
  const okLon = typeof lon === "number" && lon >= -180 && lon <= 180;

  subscriptions[key] = {
    subscription,
    lat: okLat ? lat : existing.lat ?? 36.8065,
    lon: okLon ? lon : existing.lon ?? 10.1815,
    city: typeof city === "string" && city ? city.slice(0, 80) : existing.city || "موقع غير محدد",
    settings: settings && typeof settings === "object" ? settings : existing.settings || { alerts: true },
    riskState: existing.riskState || {},
    updatedAt: Date.now()
  };

  saveSubs(subscriptions);
  res.json({ ok: true });
});

app.post("/unsubscribe", (req, res) => {
  const { endpoint } = req.body || {};
  if (endpoint && subscriptions[endpoint]) {
    delete subscriptions[endpoint];
    saveSubs(subscriptions);
  }
  res.json({ ok: true });
});

/* اختبار فعلي للإشعار الخلفي: يرسل إشعارًا بعد ١٥ ثانية حتى تتمكن
   من إغلاق التطبيق وتتأكد أن الإشعار يصل. مرة واحدة كل دقيقة. */
const lastTest = {};

app.post("/test-push", (req, res) => {
  const { endpoint } = req.body || {};
  const entry = endpoint && subscriptions[endpoint];

  if (!entry) {
    return res.status(404).json({ ok: false, error: "الاشتراك غير موجود على الخادم" });
  }

  if (lastTest[endpoint] && Date.now() - lastTest[endpoint] < 60000) {
    return res.status(429).json({ ok: false, error: "انتظر دقيقة بين كل اختبار والآخر" });
  }

  lastTest[endpoint] = Date.now();

  const m = MSG[langOf(entry)];

  setTimeout(async () => {
    const r = await sendPush(entry, m.testTitle, m.testBody, "test");
    if (r === "expired") {
      delete subscriptions[endpoint];
      saveSubs(subscriptions);
    }
  }, 15000);

  res.json({ ok: true, delaySeconds: 15 });
});

/* ---------------- منطق تقييم الطقس ---------------- */

function evaluateDanger(current, hourlyProb0) {
  const code = current.weather_code;
  const wind = Number(current.wind_speed_10m || 0);
  const gust = Number(current.wind_gusts_10m || 0);
  const temp = Number(current.temperature_2m || 0);
  const rain = Number(hourlyProb0 || 0);

  return {
    storm: [95, 96, 99].includes(code),
    snow: [71, 73, 75, 77, 85, 86].includes(code),
    fog: [45, 48].includes(code),
    heavyRain: rain >= 70 || [65, 82].includes(code),
    strongWind: gust >= 70 || wind >= 55,
    extremeHeat: temp >= 40,
    temp
  };
}

async function sendPush(subEntry, title, body, tag) {
  try {
    await webpush.sendNotification(
      subEntry.subscription,
      JSON.stringify({ title, body, tag })
    );
    status.pushesSent++;
    return true;
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      /* الاشتراك لم يعد صالحًا (المستخدم أزال التطبيق أو منع الإذن) */
      return "expired";
    }
    console.error("push error:", err.statusCode, err.body || err.message);
    return false;
  }
}

/* فحص الطقس لكل مشترك */

async function checkWeatherForAll() {
  const keys = Object.keys(subscriptions);
  let changed = false;

  for (const key of keys) {
    const entry = subscriptions[key];
    if (!entry) continue;

    const { lat, lon, city, settings } = entry;
    entry.riskState = entry.riskState || {};
    const riskState = entry.riskState;

    if (!settings || !settings.alerts) continue;

    const m = MSG[langOf(entry)];

    try {
      const url =
        "https://api.open-meteo.com/v1/forecast" +
        "?latitude=" + encodeURIComponent(lat) +
        "&longitude=" + encodeURIComponent(lon) +
        "&current=temperature_2m,wind_speed_10m,wind_gusts_10m,weather_code" +
        "&hourly=precipitation_probability" +
        "&timezone=auto&forecast_days=1";

      const r = await fetch(url);
      if (!r.ok) continue;
      const d = await r.json();
      const prob0 = d.hourly?.precipitation_probability?.[0] ?? 0;
      const danger = evaluateDanger(d.current, prob0);

      const checks = [
        ["storms", danger.storm, m.storm[0], m.storm[1](city)],
        ["snow", danger.snow, m.snow[0], m.snow[1](city)],
        ["fog", danger.fog, m.fog[0], m.fog[1](city)],
        ["wind", danger.strongWind, m.wind[0], m.wind[1](city)],
        ["heat", danger.extremeHeat, m.heat[0], m.heat[1](city, Math.round(danger.temp))],
        ["flood", danger.heavyRain, m.flood[0], m.flood[1](city)]
      ];

      let expired = false;

      for (const [settingKey, isDangerNow, title, body] of checks) {
        const wasDangerous = !!riskState["w_" + settingKey];
        if (isDangerNow && !wasDangerous && settings[settingKey]) {
          const result = await sendPush(entry, title, body, "w_" + settingKey);
          if (result === "expired") {
            delete subscriptions[key];
            expired = true;
            changed = true;
            break;
          }
        }
        riskState["w_" + settingKey] = isDangerNow;
      }

      if (!expired) changed = true;
    } catch (e) {
      console.error("weather check failed for", city, e.message);
    }
  }

  status.lastWeatherCheck = Date.now();
  if (changed) saveSubs(subscriptions);
}

/* ---------------- الزلازل والتسونامي ---------------- */
/* المستويات: 0 طبيعي، 1 تنبيه، 2 توخي الحذر، 3 خطر، 4 شديد.
   نفس منطق التطبيق تمامًا. العتبات تقديرية وليست معيارًا رسميًا. */

function distanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isOffshoreQuake(props) {
  if (!props) return false;
  if (Number(props.tsunami) === 1) return true;
  const place = String(props.place || "");
  return /\b(sea|ocean|gulf|strait|ridge|trench|rise|channel|seamount|offshore)\b|fracture zone|off the (coast|east|west|north|south)/i.test(
    place
  );
}

function quakeRiskLevel(mag, dist) {
  if ((mag >= 7 && dist <= 300) || (mag >= 6 && dist <= 60)) return 4;
  if ((mag >= 6 && dist <= 300) || (mag >= 5 && dist <= 80) || (mag >= 7 && dist <= 800)) return 3;
  if ((mag >= 5 && dist <= 250) || (mag >= 4 && dist <= 60) || (mag >= 6 && dist <= 700)) return 2;
  if ((mag >= 4 && dist <= 200) || (mag >= 3 && dist <= 50) || (mag >= 5 && dist <= 500)) return 1;
  return 0;
}

function tsunamiRiskLevel(mag, depth, dist) {
  if (!(depth <= 100) || mag < 6) return 0;
  if ((mag >= 8 && dist <= 3000) || (mag >= 7.5 && dist <= 1000)) return 4;
  if ((mag >= 7.5 && dist <= 3000) || (mag >= 7 && dist <= 1500)) return 3;
  if ((mag >= 7 && dist <= 3000) || (mag >= 6.5 && dist <= 1000)) return 2;
  if ((mag >= 6.5 && dist <= 2500) || (mag >= 6 && dist <= 600)) return 1;
  return 0;
}

const QUAKE_PUSH_MAX_AGE_H = 3;
const TSUNAMI_PUSH_MAX_AGE_H = 6;

async function checkEarthquakes() {
  try {
    const url =
      "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson";
    const r = await fetch(url);
    if (!r.ok) {
      status.lastQuakeCheckOk = false;
      return;
    }
    const d = await r.json();
    const feats = d.features || [];

    status.lastQuakeCheck = Date.now();
    status.lastQuakeCheckOk = true;

    const now = Date.now();
    const liveIds = new Set(feats.map((f) => f.id));
    let changed = false;

    for (const key of Object.keys(subscriptions)) {
      const entry = subscriptions[key];
      if (!entry || !entry.settings || !entry.settings.alerts) continue;

      entry.riskState = entry.riskState || {};
      const st = entry.riskState;

      /* تنظيف حالات الأحداث التي خرجت من الخلاصة (منع تضخم الملف) */
      for (const k of Object.keys(st)) {
        if (
          (k.startsWith("eq_") && !liveIds.has(k.slice(3))) ||
          (k.startsWith("tsu_") && !liveIds.has(k.slice(4)))
        ) {
          delete st[k];
          changed = true;
        }
      }

      const wantQuake = !!entry.settings.earthquake;
      const wantTsunami = !!entry.settings.tsunami;
      if (!wantQuake && !wantTsunami) continue;

      const lang = langOf(entry);
      const m = MSG[lang];
      const names = LEVEL_NAMES[lang];
      let expired = false;

      for (const f of feats) {
        const p = f.properties || {};
        const c = (f.geometry && f.geometry.coordinates) || [];
        const mag = Number(p.mag);
        const eLon = c[0];
        const eLat = c[1];
        let depth = Number(c[2]);
        if (!isFinite(depth)) depth = 10;
        if (!isFinite(mag) || typeof eLat !== "number" || typeof eLon !== "number") continue;

        const dist = distanceKm(entry.lat, entry.lon, eLat, eLon);
        const ageH = p.time ? (now - p.time) / 3600000 : 0;
        const magTxt = mag.toFixed(1);
        const distTxt = Math.round(dist);

        /* ---- الزلزال نفسه ---- */
        if (wantQuake && ageH <= QUAKE_PUSH_MAX_AGE_H) {
          const lvl = quakeRiskLevel(mag, dist);
          const kk = "eq_" + f.id;
          const prev = Number(st[kk]) || 0;
          if (lvl > 0 && lvl > prev) {
            const res = await sendPush(
              entry,
              m.quakeTitle(names[lvl]),
              m.quakeBody(magTxt, distTxt, depth.toFixed(0), p.place || ""),
              kk
            );
            if (res === "expired") {
              delete subscriptions[key];
              expired = true;
              changed = true;
              break;
            }
            if (res === true) {
              st[kk] = lvl;
              changed = true;
            }
          }
        }

        /* ---- مؤشر التسونامي (الزلازل البحرية فقط) ---- */
        if (wantTsunami && ageH <= TSUNAMI_PUSH_MAX_AGE_H && isOffshoreQuake(p)) {
          const lvl = tsunamiRiskLevel(mag, depth, dist);
          const kk = "tsu_" + f.id;
          const prev = Number(st[kk]) || 0;
          if (lvl > 0 && lvl > prev) {
            const res = await sendPush(
              entry,
              m.tsuTitle(names[lvl]),
              m.tsuBody(magTxt, distTxt),
              kk
            );
            if (res === "expired") {
              delete subscriptions[key];
              expired = true;
              changed = true;
              break;
            }
            if (res === true) {
              st[kk] = lvl;
              changed = true;
            }
          }
        }
      }

      if (expired) continue;
    }

    if (changed) saveSubs(subscriptions);
  } catch (e) {
    status.lastQuakeCheckOk = false;
    console.error("earthquake check failed", e.message);
  }
}

/* ---------------- التشغيل ---------------- */

function start() {
  app.listen(PORT, () => {
    console.log("نبض وطقس - خادم Push يعمل على المنفذ " + PORT);
  });

  /* كل 15 دقيقة: الطقس — كل 10 دقائق: الزلازل والتسونامي */
  cron.schedule("*/15 * * * *", () => {
    checkWeatherForAll();
  });

  cron.schedule("*/10 * * * *", () => {
    checkEarthquakes();
  });

  /* فحص أولي عند إقلاع الخادم */
  checkWeatherForAll();
  checkEarthquakes();
}

if (require.main === module) {
  start();
}

module.exports = {
  quakeRiskLevel,
  tsunamiRiskLevel,
  isOffshoreQuake,
  checkEarthquakes,
  checkWeatherForAll,
  evaluateDanger,
  webpush,
  status,
  getSubs: () => subscriptions,
  setSubs: (s) => {
    subscriptions = s;
  },
  app
};
