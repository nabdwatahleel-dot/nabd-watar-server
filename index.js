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
const SERVER_VERSION = "2026-11-28-volcano-gdacs-v2";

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


/* ---------------- حالات الطقس (نفس قواميس الواجهة) ---------------- */

const WCODES = {"ar":{"0":["☀️","صافي"],"1":["🌤️","غائم جزئيًا"],"2":["⛅","غائم جزئيًا"],"3":["☁️","غائم"],"45":["🌫️","ضباب"],"48":["🌫️","ضباب متجمد"],"51":["🌦️","رذاذ خفيف"],"53":["🌦️","رذاذ"],"55":["🌧️","رذاذ كثيف"],"56":["🌧️","رذاذ متجمد"],"57":["🌧️","رذاذ متجمد كثيف"],"61":["🌦️","مطر خفيف"],"63":["🌧️","مطر متوسط"],"65":["🌧️","مطر غزير"],"66":["🌧️","مطر متجمد"],"67":["🌧️","مطر متجمد غزير"],"71":["🌨️","ثلج خفيف"],"73":["❄️","ثلج متوسط"],"75":["❄️","ثلج غزير"],"77":["❄️","حبيبات ثلج"],"80":["🌦️","زخات خفيفة"],"81":["🌧️","زخات"],"82":["⛈️","زخات شديدة"],"85":["🌨️","زخات ثلج"],"86":["❄️","زخات ثلج شديدة"],"95":["⛈️","عاصفة رعدية"],"96":["⛈️","عاصفة رعدية وبرد"],"99":["⛈️","عاصفة شديدة وبرد"]},"en":{"0":["☀️","Clear"],"1":["🌤️","Partly cloudy"],"2":["⛅","Partly cloudy"],"3":["☁️","Cloudy"],"45":["🌫️","Fog"],"48":["🌫️","Freezing fog"],"51":["🌦️","Light drizzle"],"53":["🌦️","Drizzle"],"55":["🌧️","Dense drizzle"],"56":["🌧️","Freezing drizzle"],"57":["🌧️","Dense freezing drizzle"],"61":["🌦️","Light rain"],"63":["🌧️","Moderate rain"],"65":["🌧️","Heavy rain"],"66":["🌧️","Freezing rain"],"67":["🌧️","Heavy freezing rain"],"71":["🌨️","Light snow"],"73":["❄️","Moderate snow"],"75":["❄️","Heavy snow"],"77":["❄️","Snow grains"],"80":["🌦️","Light showers"],"81":["🌧️","Showers"],"82":["⛈️","Violent showers"],"85":["🌨️","Snow showers"],"86":["❄️","Heavy snow showers"],"95":["⛈️","Thunderstorm"],"96":["⛈️","Thunderstorm with hail"],"99":["⛈️","Severe thunderstorm with hail"]},"fr":{"0":["☀️","Ciel dégagé"],"1":["🌤️","Partiellement nuageux"],"2":["⛅","Partiellement nuageux"],"3":["☁️","Nuageux"],"45":["🌫️","Brouillard"],"48":["🌫️","Brouillard givrant"],"51":["🌦️","Bruine légère"],"53":["🌦️","Bruine"],"55":["🌧️","Bruine dense"],"56":["🌧️","Bruine verglaçante"],"57":["🌧️","Bruine verglaçante dense"],"61":["🌦️","Pluie légère"],"63":["🌧️","Pluie modérée"],"65":["🌧️","Pluie forte"],"66":["🌧️","Pluie verglaçante"],"67":["🌧️","Pluie verglaçante forte"],"71":["🌨️","Neige légère"],"73":["❄️","Neige modérée"],"75":["❄️","Neige forte"],"77":["❄️","Grains de neige"],"80":["🌦️","Averses légères"],"81":["🌧️","Averses"],"82":["⛈️","Averses violentes"],"85":["🌨️","Averses de neige"],"86":["❄️","Fortes averses de neige"],"95":["⛈️","Orage"],"96":["⛈️","Orage avec grêle"],"99":["⛈️","Orage violent avec grêle"]}};

function weatherLabel(lang, code) {
  const tbl = WCODES[lang] || WCODES.ar;
  return tbl[code] || ["🌤️", lang === "en" ? "Unknown" : lang === "fr" ? "Inconnu" : "غير محدد"];
}

/* ---------------- رسائل جديدة: النشرة اليومية + تغيّرات الطقس + البراكين ---------------- */

const VOLC_LEVEL_NAMES = {
  ar: ["طبيعي", "تنبيه", "تحذير", "خطر"],
  en: ["Normal", "Alert", "Warning", "Danger"],
  fr: ["Normal", "Alerte", "Avertissement", "Danger"]
};

const MSG2 = {
  ar: {
    testPrefix: "🧪 اختبار — ",
    testNote: "هذا إشعار تجريبي وليس تحذيرًا حقيقيًا.",
    dailyTitle: "نبض وطقس – طقس اليوم في منطقتك",
    dailyBody: (o) =>
      "درجة الحرارة: " + o.t + "°C\nالحالة: " + o.state + "\nالعظمى: " + o.max + "°C\nالصغرى: " + o.min +
      "°C\nاحتمال الأمطار: " + o.pr + "%\nسرعة الرياح: " + o.wind + " كم/س\n📍 " + o.city,
    rainSoonTitle: "🌧️ الأمطار تقترب",
    rainSoonBody: (city, h, p) =>
      "تشير التوقعات إلى بدء هطول أمطار في " + city + " خلال ~" + h + (h === 1 ? " ساعة" : " ساعات") + " (احتمال " + p + "%).",
    rainStartedTitle: "🌧️ بدأ هطول الأمطار",
    rainStartedBody: (city) => "رُصد هطول أمطار الآن في " + city + ".",
    tempUpTitle: "🌡️ ارتفاع كبير في الحرارة",
    tempUpBody: (city, a, b) => "من " + a + "° إلى حوالي " + b + "° خلال الساعات الست القادمة في " + city + ".",
    tempDownTitle: "🥶 انخفاض كبير في الحرارة",
    tempDownBody: (city, a, b) => "من " + a + "° إلى حوالي " + b + "° خلال الساعات الست القادمة في " + city + ".",
    volcTitle: (lvl) => "🌋 نشاط بركاني — " + lvl,
    volcBody: (o) =>
      "بركان " + o.name + (o.country ? " (" + o.country + ")" : "") + " على بعد ~" + o.dist + " كم منك. " +
      (o.official
        ? "مستوى التنبيه الرسمي (" + o.source + "): " + o.alertLevel + "."
        : "مؤشر آلي من تقارير النشاط البركاني (NASA EONET / Smithsonian) وليس إنذارًا رسميًا.") +
      (o.windToward ? " الرياح العليا تميل نحو موقعك (قد تنقل الرماد إن وُجد انبعاث)." : "") +
      " راجع السلطات المحلية.",
    volcTestBody: "إشعار تجريبي لنشاط بركاني. لا يوجد بركان نشط حقيقي مرتبط بهذا الإشعار."
  },
  en: {
    testPrefix: "🧪 TEST — ",
    testNote: "This is a test notification, not a real warning.",
    dailyTitle: "Nabd Watar – today's weather in your area",
    dailyBody: (o) =>
      "Temperature: " + o.t + "°C\nCondition: " + o.state + "\nHigh: " + o.max + "°C\nLow: " + o.min +
      "°C\nChance of rain: " + o.pr + "%\nWind: " + o.wind + " km/h\n📍 " + o.city,
    rainSoonTitle: "🌧️ Rain is approaching",
    rainSoonBody: (city, h, p) =>
      "Rain is forecast to start in " + city + " within ~" + h + (h === 1 ? " hour" : " hours") + " (" + p + "% chance).",
    rainStartedTitle: "🌧️ Rain has started",
    rainStartedBody: (city) => "Rain is falling now in " + city + ".",
    tempUpTitle: "🌡️ Sharp temperature rise",
    tempUpBody: (city, a, b) => "From " + a + "° to about " + b + "° within the next 6 hours in " + city + ".",
    tempDownTitle: "🥶 Sharp temperature drop",
    tempDownBody: (city, a, b) => "From " + a + "° to about " + b + "° within the next 6 hours in " + city + ".",
    volcTitle: (lvl) => "🌋 Volcanic activity — " + lvl,
    volcBody: (o) =>
      o.name + " volcano" + (o.country ? " (" + o.country + ")" : "") + ", ~" + o.dist + " km from you. " +
      (o.official
        ? "Official alert level (" + o.source + "): " + o.alertLevel + "."
        : "Automatic indicator from volcanic-activity reports (NASA EONET / Smithsonian), not an official warning.") +
      (o.windToward ? " Upper-level winds lean toward your location (may carry ash if there is an emission)." : "") +
      " Check local authorities.",
    volcTestBody: "Test notification for volcanic activity. No real active volcano is linked to this notification."
  },
  fr: {
    testPrefix: "🧪 TEST — ",
    testNote: "Ceci est une notification de test, pas une vraie alerte.",
    dailyTitle: "Nabd Watar – météo du jour dans votre région",
    dailyBody: (o) =>
      "Température : " + o.t + "°C\nConditions : " + o.state + "\nMax : " + o.max + "°C\nMin : " + o.min +
      "°C\nRisque de pluie : " + o.pr + "%\nVent : " + o.wind + " km/h\n📍 " + o.city,
    rainSoonTitle: "🌧️ La pluie approche",
    rainSoonBody: (city, h, p) =>
      "La pluie devrait commencer à " + city + " d'ici ~" + h + (h === 1 ? " heure" : " heures") + " (" + p + " % de risque).",
    rainStartedTitle: "🌧️ La pluie a commencé",
    rainStartedBody: (city) => "Il pleut actuellement à " + city + ".",
    tempUpTitle: "🌡️ Forte hausse de température",
    tempUpBody: (city, a, b) => "De " + a + "° à environ " + b + "° dans les 6 prochaines heures à " + city + ".",
    tempDownTitle: "🥶 Forte baisse de température",
    tempDownBody: (city, a, b) => "De " + a + "° à environ " + b + "° dans les 6 prochaines heures à " + city + ".",
    volcTitle: (lvl) => "🌋 Activité volcanique — " + lvl,
    volcBody: (o) =>
      "Volcan " + o.name + (o.country ? " (" + o.country + ")" : "") + ", à ~" + o.dist + " km de vous. " +
      (o.official
        ? "Niveau d'alerte officiel (" + o.source + ") : " + o.alertLevel + "."
        : "Indicateur automatique issu des rapports d'activité volcanique (NASA EONET / Smithsonian), pas une alerte officielle.") +
      (o.windToward ? " Les vents en altitude se dirigent vers votre position (peuvent transporter des cendres en cas d'émission)." : "") +
      " Consultez les autorités locales.",
    volcTestBody: "Notification de test pour l'activité volcanique. Aucun volcan réellement actif n'est lié à cette notification."
  }
};

function m2(entry) {
  return MSG2[langOf(entry)];
}

/* دوال مساعدة للوقت المحلي (Open-Meteo يعيد توقيت الموقع نفسه مع timezone=auto) */

function hourIndexFrom(d) {
  const times = (d.hourly && d.hourly.time) || [];
  const cur = d.current && d.current.time;
  if (!cur) return 0;
  const key = String(cur).slice(0, 13);
  const i = times.findIndex((t) => String(t).slice(0, 13) === key);
  return i >= 0 ? i : 0;
}

function cooldownOk(st, key, ms, now) {
  if (!st[key] || now - st[key] > ms) {
    st[key] = now;
    return true;
  }
  return false;
}

function buildDailyBulletin(entry, d, idx) {
  const lang = langOf(entry);
  const L = MSG2[lang];
  const w = weatherLabel(lang, d.current.weather_code);
  const daily = d.daily || {};
  const o = {
    t: Math.round(d.current.temperature_2m),
    state: w[1],
    max: Math.round(daily.temperature_2m_max ? daily.temperature_2m_max[0] : d.current.temperature_2m),
    min: Math.round(daily.temperature_2m_min ? daily.temperature_2m_min[0] : d.current.temperature_2m),
    pr: Math.round(
      (daily.precipitation_probability_max && daily.precipitation_probability_max[0] != null
        ? daily.precipitation_probability_max[0]
        : d.hourly && d.hourly.precipitation_probability && d.hourly.precipitation_probability[idx]) || 0
    ),
    wind: Math.round(d.current.wind_speed_10m || 0),
    city: entry.city
  };
  return { title: w[0] + " " + L.dailyTitle, body: L.dailyBody(o) };
}

/* ---------------- خادم الويب ---------------- */

const app = express();
app.use(cors());
app.use(express.json({ limit: "50kb" }));

app.get("/", (req, res) => {
  res.json({ app: "nabd-watar-push-server", version: SERVER_VERSION, health: "/health" });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    version: SERVER_VERSION,
    subscribers: Object.keys(subscriptions).length,
    uptimeMinutes: Math.round((Date.now() - status.startedAt) / 60000),
    lastWeatherCheck: status.lastWeatherCheck,
    lastQuakeCheck: status.lastQuakeCheck,
    lastQuakeCheckOk: status.lastQuakeCheckOk,
    pushesSent: status.pushesSent,
    volcano: {
      updatedAt: volcanoStore.updatedAt,
      gdacs: { ok: volcanoStore.gdacs.ok, count: volcanoStore.gdacs.count, error: volcanoStore.gdacs.error },
      usgs: { ok: volcanoStore.hans.ok, count: volcanoStore.hans.count, error: volcanoStore.hans.error },
      eonet: {
        ok: volcanoStore.eonet.ok,
        count: volcanoStore.eonet.count,
        error: volcanoStore.eonet.error,
        newestReportDaysAgo: volcanoStore.eonet.newestAgeDays === null ? null : Math.round(volcanoStore.eonet.newestAgeDays)
      }
    }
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
  const { endpoint, kind } = req.body || {};
  const entry = endpoint && subscriptions[endpoint];

  if (!entry) {
    return res.status(404).json({ ok: false, error: "الاشتراك غير موجود على الخادم" });
  }

  if (lastTest[endpoint] && Date.now() - lastTest[endpoint] < 60000) {
    return res.status(429).json({ ok: false, error: "انتظر دقيقة بين كل اختبار والآخر" });
  }

  lastTest[endpoint] = Date.now();

  setTimeout(async () => {
    const lang = langOf(entry);
    const m = MSG[lang];
    const L = MSG2[lang];
    let title = m.testTitle;
    let body = m.testBody;
    let tag = "test";

    if (kind === "volcano") {
      /* إشعار تجريبي صريح: لا يرتبط بأي بركان حقيقي */
      title = L.testPrefix + L.volcTitle(VOLC_LEVEL_NAMES[lang][2]);
      body = L.volcTestBody + "\n" + L.testNote;
      tag = "test_volcano";
    } else if (kind === "daily") {
      try {
        const d = await fetchWeatherFor(entry);
        if (d && d.current) {
          const b = buildDailyBulletin(entry, d, hourIndexFrom(d));
          title = L.testPrefix + b.title;
          body = b.body + "\n" + L.testNote;
          tag = "test_daily";
        }
      } catch (e) {
        /* نكتفي بالإشعار العام */
      }
    }

    const r = await sendPush(entry, title, body, tag);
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

/* فحص الطقس لكل مشترك: تنبيهات الخطر + النشرة اليومية 08:00 بالتوقيت المحلي
   + اقتراب/بدء الأمطار + تغيّر الحرارة الكبير (مع منع التكرار) */

const DAILY_START_HOUR = 8;   /* 08:00 بتوقيت موقع المستخدم */
const DAILY_END_HOUR = 11;    /* إن تأخر الخادم (نوم/إعادة تشغيل) تُرسل النشرة قبل 11:00 فقط */

async function fetchWeatherFor(entry) {
  const url =
    "https://api.open-meteo.com/v1/forecast" +
    "?latitude=" + encodeURIComponent(entry.lat) +
    "&longitude=" + encodeURIComponent(entry.lon) +
    "&current=temperature_2m,weather_code,wind_speed_10m,wind_gusts_10m,precipitation" +
    "&hourly=temperature_2m,precipitation_probability,precipitation" +
    "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
    "&timezone=auto&forecast_days=2";
  const r = await fetch(url);
  if (!r.ok) return null;
  return r.json();
}

async function checkWeatherForAll() {
  const keys = Object.keys(subscriptions);
  let changed = false;

  for (const key of keys) {
    const entry = subscriptions[key];
    if (!entry) continue;

    const { city, settings } = entry;
    entry.riskState = entry.riskState || {};
    const riskState = entry.riskState;

    if (!settings || !settings.alerts) continue;

    const m = MSG[langOf(entry)];
    const L = m2(entry);

    try {
      const d = await fetchWeatherFor(entry);
      if (!d || !d.current) continue;

      const idx = hourIndexFrom(d);
      const hourly = d.hourly || {};
      const prob0 = (hourly.precipitation_probability && hourly.precipitation_probability[idx]) ?? 0;
      const danger = evaluateDanger(d.current, prob0);
      const nowMs = Date.now();

      const queue = []; /* [tag, title, body] — تُرسل بالترتيب */

      /* ---- تنبيهات الخطر (انتقال من آمن إلى خطر فقط) ---- */
      const checks = [
        ["storms", danger.storm, m.storm[0], m.storm[1](city)],
        ["snow", danger.snow, m.snow[0], m.snow[1](city)],
        ["fog", danger.fog, m.fog[0], m.fog[1](city)],
        ["wind", danger.strongWind, m.wind[0], m.wind[1](city)],
        ["heat", danger.extremeHeat, m.heat[0], m.heat[1](city, Math.round(danger.temp))],
        ["flood", danger.heavyRain, m.flood[0], m.flood[1](city)]
      ];

      for (const [settingKey, isDangerNow, title, body] of checks) {
        const wasDangerous = !!riskState["w_" + settingKey];
        if (isDangerNow && !wasDangerous && settings[settingKey]) {
          queue.push(["w_" + settingKey, title, body]);
        }
        riskState["w_" + settingKey] = isDangerNow;
      }

      /* ---- النشرة اليومية الساعة 08:00 محليًا ---- */
      const localTime = String(d.current.time || "");
      const localDate = localTime.slice(0, 10);
      const localHour = Number(localTime.slice(11, 13));

      if (
        settings.daily !== false &&
        localDate &&
        localHour >= DAILY_START_HOUR &&
        localHour < DAILY_END_HOUR &&
        riskState.dailySent !== localDate
      ) {
        const b = buildDailyBulletin(entry, d, idx);
        queue.push(["daily_" + localDate, b.title, b.body]);
        riskState.dailySent = localDate;
      }

      /* ---- اقتراب الأمطار / بدايتها ---- */
      const rainingNow = Number(d.current.precipitation || 0) >= 0.1;

      if (settings.rainSoon !== false) {
        let soonHours = 0;
        let soonProb = 0;

        if (!rainingNow) {
          for (let k = 1; k <= 3; k++) {
            const p = Number((hourly.precipitation_probability || [])[idx + k] || 0);
            const mm = Number((hourly.precipitation || [])[idx + k] || 0);
            if (p >= 60 || mm >= 0.3) {
              soonHours = k;
              soonProb = p;
              break;
            }
          }
        }

        if (soonHours && cooldownOk(riskState, "t_rainSoon", 4 * 3600000, nowMs)) {
          queue.push(["rainSoon", L.rainSoonTitle, L.rainSoonBody(city, soonHours, Math.round(soonProb))]);
        } else if (
          rainingNow &&
          !riskState.w_raining &&
          !(riskState.t_rainSoon && nowMs - riskState.t_rainSoon < 90 * 60000) &&
          cooldownOk(riskState, "t_rainStarted", 3 * 3600000, nowMs)
        ) {
          queue.push(["rainStarted", L.rainStartedTitle, L.rainStartedBody(city)]);
        }
      }

      riskState.w_raining = rainingNow;

      /* ---- تغيّر الحرارة الكبير خلال 6 ساعات ---- */
      if (settings.tempChange !== false) {
        const temps = (hourly.temperature_2m || [])
          .slice(idx, idx + 7)
          .filter((x) => typeof x === "number");
        const cur = Number(d.current.temperature_2m);

        if (temps.length >= 4 && isFinite(cur)) {
          const maxN = Math.max(...temps);
          const minN = Math.min(...temps);

          if (maxN - cur >= 8 && cooldownOk(riskState, "t_tempUp", 8 * 3600000, nowMs)) {
            queue.push(["tempUp", L.tempUpTitle, L.tempUpBody(city, Math.round(cur), Math.round(maxN))]);
          } else if (cur - minN >= 8 && cooldownOk(riskState, "t_tempDown", 8 * 3600000, nowMs)) {
            queue.push(["tempDown", L.tempDownTitle, L.tempDownBody(city, Math.round(cur), Math.round(minN))]);
          }
        }
      }

      /* ---- الإرسال ---- */
      let expired = false;
      for (const [tag, title, body] of queue) {
        const result = await sendPush(entry, title, body, tag);
        if (result === "expired") {
          delete subscriptions[key];
          expired = true;
          break;
        }
      }

      changed = true;
      if (expired) continue;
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

const haversineKm = distanceKm;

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

/* ============================================================
   مراقبة البراكين 🌋
   المصادر (تُجلب من الخادم لا من المتصفح):
   1) GDACS (الأمم المتحدة + المفوضية الأوروبية) — أحداث بركانية حالية بمستويات Green/Orange/Red
      https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=VO&alertlevel=green;orange;red
   2) USGS HANS — مستويات التنبيه الرسمية للبراكين الأمريكية (ADVISORY/WATCH/WARNING)
      https://volcanoes.usgs.gov/hans-public/api/volcano/getElevatedVolcanoes
   3) NASA EONET — فهرس براكين (مبني على تقارير Smithsonian). تحققتُ من صيغته الحقيقية: يتأخر
      تحديثه شهورًا (أحداث مفتوحة بتواريخ قديمة)، لذلك لا يُعتمد عليه وحده كمصدر "نشاط حالي".
   حدود صادقة:
   - الحالة 🔴 تتطلب مستوى تنبيه رسميًا (USGS أو GDACS)؛ مصدر EONET أقصاه 🟠.
   - بيانات الرماد الرسمية (VAAC) غير مدمجة؛ نعرض فقط ملاحظة اتجاه الرياح العليا.
   - إن لم نملك مصدرًا حاليًا يغطي موقع المستخدم نقول "غير متاح" ولا نقول "طبيعي".
   ============================================================ */

const EONET_VOLCANO_URL = "https://eonet.gsfc.nasa.gov/api/v3/events?category=volcanoes&status=open";
const HANS_ELEVATED_URL = "https://volcanoes.usgs.gov/hans-public/api/volcano/getElevatedVolcanoes";
const VOLCANO_REFRESH_MS = 30 * 60 * 1000;
const VOLCANO_STALE_MS = 3 * 3600 * 1000;
const EONET_CURRENT_DAYS = 45; /* أقدم تقرير EONET نعدّه "نشاطًا حاليًا" */

function gdacsVolcanoUrl(now) {
  const d = (ms) => new Date(ms).toISOString().slice(0, 10);
  return (
    "https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=VO" +
    "&alertlevel=green;orange;red&fromdate=" + d(now - 90 * 86400000) +
    "&todate=" + d(now + 86400000) + "&pagesize=100"
  );
}

/* إحداثيات تقريبية احتياطية للبراكين الأمريكية الرئيسية (تُستخدم فقط إن لم يوفّر المصدر إحداثيات) */
const US_VOLCANO_COORDS = {
  kilauea: [19.421, -155.287], maunaloa: [19.475, -155.608], hualalai: [19.692, -155.87],
  sthelens: [46.2, -122.18], rainier: [46.853, -121.76], hood: [45.374, -121.696],
  baker: [48.777, -121.813], glacierpeak: [48.112, -121.113], adams: [46.206, -121.49],
  shasta: [41.409, -122.194], lassen: [40.492, -121.508], threesisters: [44.103, -121.769],
  newberry: [43.722, -121.229], cratelake: [42.93, -122.12], mazama: [42.93, -122.12],
  medicinelake: [41.611, -121.554], longvalley: [37.7, -118.87], yellowstone: [44.43, -110.67],
  spurr: [61.299, -152.251], redoubt: [60.485, -152.743], augustine: [59.363, -153.43],
  iliamna: [60.032, -153.09], katmai: [58.279, -154.982], novarupta: [58.265, -155.157],
  veniaminof: [56.198, -159.388], pavlof: [55.417, -161.894], shishaldin: [54.756, -163.97],
  westdahl: [54.518, -164.65], akutan: [54.134, -165.986], makushin: [53.891, -166.923],
  okmok: [53.43, -168.132], cleveland: [52.825, -169.945], greatsitkin: [52.076, -176.111],
  kanaga: [51.923, -177.168], tanaga: [51.885, -178.146], gareloi: [51.79, 178.794],
  semisopochnoi: [51.93, 179.58], korovin: [52.38, -174.155], wrangell: [62.0, -144.019],
  aniakchak: [56.88, -158.17]
};

function normName(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\bsaint\b/g, "st")
    .replace(/\b(mount|mt|volcano|volcanic|center|centre|caldera|field|complex|stratovolcano)\b/g, " ")
    .replace(/[^a-z0-9]/g, "");
}

function emptySrc() {
  return { ok: null, at: null, lastGoodAt: null, count: 0, error: null, items: [] };
}

const volcanoStore = {
  eonet: Object.assign(emptySrc(), { newestAgeDays: null }),
  hans: emptySrc(),
  gdacs: emptySrc(),
  updatedAt: null,
  refreshing: null
};

async function httpJson(url, ms) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms || 15000) : null;
  try {
    const r = await fetch(url, {
      signal: ctrl ? ctrl.signal : undefined,
      headers: { "User-Agent": "NabdWatar/1.0 (volcano-monitor)", Accept: "application/json" }
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function validCoord(lat, lon) {
  return typeof lat === "number" && typeof lon === "number" &&
    isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

function parseEonet(j, now) {
  const out = [];
  for (const ev of (j && j.events) || []) {
    const geoms = (ev.geometry || []).filter(
      (g) => g && Array.isArray(g.coordinates) && g.coordinates.length >= 2 && (!g.type || g.type === "Point")
    );
    if (!geoms.length) continue;
    geoms.sort((a, b) => new Date(b.date) - new Date(a.date));
    const g = geoms[0];
    const lon = Number(g.coordinates[0]);
    const lat = Number(g.coordinates[1]);
    if (!validCoord(lat, lon)) continue;

    const title = String(ev.title || "");
    const parts = title.split(",");
    const name = parts[0].replace(/\s+Volcano$/i, "").trim() || title;
    const country = parts.slice(1).join(",").trim();
    const t = new Date(g.date).getTime();

    out.push({
      id: "eonet_" + ev.id,
      key: normName(name),
      name,
      country,
      lat,
      lon,
      official: false,
      offLevel: 0,
      ageDays: isFinite(t) ? Math.max(0, (now - t) / 86400000) : 999,
      lastReportAt: isFinite(t) ? t : null,
      source: "NASA EONET",
      sources: (ev.sources || []).map((s) => s.id).filter(Boolean)
    });
  }
  return out;
}

/* GDACS: GeoJSON FeatureCollection. الحقول المستعملة: properties.name/eventname، alertlevel
   (Green/Orange/Red)، iscurrent، todate/fromdate/datemodified، country، eventid، geometry.Point */
function parseGdacs(j, now) {
  const feats = Array.isArray(j) ? j : (j && (j.features || j.events)) || [];
  const out = [];

  for (const f of feats) {
    const p = (f && f.properties) || f || {};
    const type = String(p.eventtype || p.event_type || "").toUpperCase();
    if (type && type !== "VO" && !/volcan/i.test(type)) continue;

    const cls = String(p.Class || p.class || "");
    if (/poly/i.test(cls)) continue; /* نتجاهل مضلعات المنطقة المتأثرة ونأخذ نقطة المركز فقط */

    const g = (f && f.geometry) || {};
    let lon = NaN;
    let lat = NaN;
    if (g.type === "Point" && Array.isArray(g.coordinates)) {
      lon = Number(g.coordinates[0]);
      lat = Number(g.coordinates[1]);
    } else if (p.latitude !== undefined && p.longitude !== undefined) {
      lat = Number(p.latitude);
      lon = Number(p.longitude);
    }
    if (!validCoord(lat, lon)) continue;

    const alert = String(p.alertlevel || p.episodealertlevel || "").toLowerCase();
    const lvl = alert === "red" ? 3 : alert === "orange" ? 2 : alert === "green" ? 1 : 0;
    if (!lvl) continue;

    const isCurrent = String(p.iscurrent).toLowerCase() === "true";
    const lastMs = Date.parse(p.todate || p.datemodified || p.fromdate || "");
    const ageDays = isFinite(lastMs) ? Math.max(0, (now - lastMs) / 86400000) : isCurrent ? 0 : 999;
    if (!isCurrent && ageDays > 14) continue; /* نريد الأحداث الحالية أو الحديثة جدًا فقط */

    const name = String(p.name || p.eventname || "").trim() || String(p.description || "").trim();
    if (!name) continue;

    out.push({
      id: "gdacs_" + (p.eventid || normName(name)),
      key: normName(name),
      name,
      country: String(p.country || "").trim(),
      lat,
      lon,
      official: true,
      offLevel: lvl,
      alertLevel: alert.charAt(0).toUpperCase() + alert.slice(1),
      colorCode: null,
      observatory: null,
      noticeUrl: null,
      ageDays,
      lastReportAt: isFinite(lastMs) ? lastMs : null,
      source: "GDACS",
      sources: ["GDACS"]
    });
  }
  return out;
}

function parseHans(j, eonetItems, now) {
  const arr = Array.isArray(j) ? j : (j && (j.volcanoes || j.data || j.results)) || [];
  const out = [];
  const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

  for (const v of arr) {
    const name = v.volcano_name || v.vName || v.name;
    if (!name) continue;

    const alert = String(v.alert_level || "").toUpperCase();
    const color = String(v.color_code || "").toUpperCase();
    let lvl = 0;
    if (alert === "WARNING" || color === "RED") lvl = 3;
    else if (alert === "WATCH" || color === "ORANGE") lvl = 2;
    else if (alert === "ADVISORY" || color === "YELLOW") lvl = 1;
    if (!lvl) continue;

    const key = normName(name);
    let lat = num(v.latitude ?? v.lat);
    let lon = num(v.longitude ?? v.lon ?? v.long);

    if (!validCoord(lat, lon)) {
      const hit = (eonetItems || []).find((e) => e.key === key);
      if (hit) {
        lat = hit.lat;
        lon = hit.lon;
      }
    }
    if (!validCoord(lat, lon) && US_VOLCANO_COORDS[key]) {
      lat = US_VOLCANO_COORDS[key][0];
      lon = US_VOLCANO_COORDS[key][1];
    }

    const sentMs = isFinite(num(v.sent_unixtime))
      ? Number(v.sent_unixtime) * 1000
      : Date.parse(v.sent_utc || "");

    out.push({
      id: "usgs_" + (v.vnum || key),
      key,
      name,
      country: "USA",
      lat: validCoord(lat, lon) ? lat : null,
      lon: validCoord(lat, lon) ? lon : null,
      official: true,
      offLevel: lvl,
      alertLevel: alert || null,
      colorCode: color || null,
      observatory: v.obs_fullname || v.obs_abbr || null,
      noticeUrl: v.notice_url || null,
      ageDays: isFinite(sentMs) ? Math.max(0, (now - sentMs) / 86400000) : 0,
      lastReportAt: isFinite(sentMs) ? sentMs : null,
      source: "USGS HANS",
      sources: ["USGS"]
    });
  }
  return out;
}

async function refreshVolcanoData() {
  if (volcanoStore.refreshing) return volcanoStore.refreshing;

  volcanoStore.refreshing = (async () => {
    const now = Date.now();

    /* نجلب المصادر الثلاثة بالتوازي لتقليل الزمن (الخادم المجاني بطيء) */
    const [e, h, g] = await Promise.allSettled([
      httpJson(EONET_VOLCANO_URL, 20000),
      httpJson(HANS_ELEVATED_URL, 20000),
      httpJson(gdacsVolcanoUrl(now), 20000)
    ]);

    const fail = (src, r) =>
      Object.assign(src, { ok: false, at: now, error: String((r.reason && r.reason.message) || r.reason) });

    if (e.status === "fulfilled") {
      try {
        const items = parseEonet(e.value, now);
        const newest = items.length ? Math.min(...items.map((x) => x.ageDays)) : null;
        Object.assign(volcanoStore.eonet, {
          ok: true, at: now, lastGoodAt: now, count: items.length, error: null, items, newestAgeDays: newest
        });
      } catch (err) {
        fail(volcanoStore.eonet, { reason: err });
      }
    } else fail(volcanoStore.eonet, e);

    if (h.status === "fulfilled") {
      try {
        const items = parseHans(h.value, volcanoStore.eonet.items, now);
        Object.assign(volcanoStore.hans, { ok: true, at: now, lastGoodAt: now, count: items.length, error: null, items });
      } catch (err) {
        fail(volcanoStore.hans, { reason: err });
      }
    } else fail(volcanoStore.hans, h);

    if (g.status === "fulfilled") {
      try {
        const items = parseGdacs(g.value, now);
        Object.assign(volcanoStore.gdacs, { ok: true, at: now, lastGoodAt: now, count: items.length, error: null, items });
      } catch (err) {
        fail(volcanoStore.gdacs, { reason: err });
      }
    } else fail(volcanoStore.gdacs, g);

    volcanoStore.updatedAt = now;

    const s = (x) => (x.ok ? "ok(" + x.count + ")" : "FAIL(" + x.error + ")");
    console.log(
      "[volcano] gdacs=" + s(volcanoStore.gdacs) + " usgs=" + s(volcanoStore.hans) +
        " eonet=" + s(volcanoStore.eonet) +
        (volcanoStore.eonet.newestAgeDays != null ? " eonetNewest=" + Math.round(volcanoStore.eonet.newestAgeDays) + "d" : "")
    );
  })().finally(() => {
    volcanoStore.refreshing = null;
  });

  return volcanoStore.refreshing;
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const r = (x) => (x * Math.PI) / 180;
  const y = Math.sin(r(lon2 - lon1)) * Math.cos(r(lat2));
  const x = Math.cos(r(lat1)) * Math.sin(r(lat2)) - Math.sin(r(lat1)) * Math.cos(r(lat2)) * Math.cos(r(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function angDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

const upperWindCache = new Map();

/* الرياح عند ~3 كم (700 hPa) فوق موقع البركان — بيانات نموذج Open-Meteo، وليست رصد رماد */
async function upperWindAt(vlat, vlon) {
  const key = vlat.toFixed(1) + "," + vlon.toFixed(1);
  const hit = upperWindCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.v;

  let v = null;
  try {
    const j = await httpJson(
      "https://api.open-meteo.com/v1/forecast?latitude=" + vlat.toFixed(3) + "&longitude=" + vlon.toFixed(3) +
        "&hourly=wind_speed_700hPa,wind_direction_700hPa&wind_speed_unit=kmh&forecast_days=1&timezone=UTC",
      10000
    );
    const h = new Date().getUTCHours();
    const dir = j.hourly && j.hourly.wind_direction_700hPa && j.hourly.wind_direction_700hPa[h];
    const spd = j.hourly && j.hourly.wind_speed_700hPa && j.hourly.wind_speed_700hPa[h];
    if (typeof dir === "number" && typeof spd === "number") v = { from: dir, speedKmh: spd };
  } catch (e) {
    v = null;
  }
  upperWindCache.set(key, { at: Date.now(), v });
  return v;
}

async function windTowardUser(it, lat, lon) {
  const w = await upperWindAt(it.lat, it.lon);
  if (!w) return null;
  const toDir = (w.from + 180) % 360; /* الاتجاه الذي تذهب إليه الرياح */
  const bearing = bearingDeg(it.lat, it.lon, lat, lon);
  return {
    toward: angDiff(toDir, bearing) <= 45 && w.speedKmh >= 15,
    fromDeg: Math.round(w.from),
    speedKmh: Math.round(w.speedKmh)
  };
}

/* مستوى البركان بالنسبة للمستخدم: 0 طبيعي، 1 تنبيه، 2 تحذير، 3 خطر.
   المصادر الرسمية (USGS/GDACS) تتبع مستوى تنبيهها والمسافة. غير الرسمي (EONET) يتبع حداثة
   تقرير النشاط والمسافة (حتى "تحذير" كحد أقصى)، ولا يُعدّ إنذارًا رسميًا. */
function volcanoItemLevel(it, dist, windToward) {
  const f = windToward ? 1.3 : 1;

  if (it.official) {
    const L = it.offLevel;
    if (L === 1) return dist <= 300 * f ? 1 : 0;
    if (L === 2) return dist <= 250 * f ? 2 : dist <= 700 * f ? 1 : 0;
    if (L === 3) return dist <= 200 * f ? 3 : dist <= 500 * f ? 2 : dist <= 1000 * f ? 1 : 0;
    return 0;
  }

  /* مصدر غير رسمي (EONET): لا يحمل مستوى خطورة، فأقصى حالة له "تحذير" (2).
     حالة "خطر" (3) تتطلب مستوى تنبيه رسميًا — المسافة وحدها ليست دليلًا. */
  const age = it.ageDays;
  if (dist <= 100 * f && age <= 14) return 2;
  if (dist <= 300 * f && age <= EONET_CURRENT_DAYS) return 1;
  return 0;
}

function inUSRegion(lat, lon) {
  return (lon <= -65 && lon >= -180 && lat >= 17 && lat <= 72) || (lon >= 170 && lat >= 50 && lat <= 56);
}

function publicVolcano(it) {
  return {
    id: it.id,
    name: it.name,
    country: it.country || "",
    lat: Math.round(it.lat * 100) / 100,
    lon: Math.round(it.lon * 100) / 100,
    distKm: Math.round(it.dist),
    level: it.level || 0,
    official: !!it.official,
    alertLevel: it.alertLevel || null,
    colorCode: it.colorCode || null,
    observatory: it.observatory || null,
    noticeUrl: it.noticeUrl || null,
    ageDays: Math.round(it.ageDays * 10) / 10,
    lastReportAt: it.lastReportAt || null,
    source: it.source,
    wind: it.wind || null
  };
}

/* دمج المصادر بأولوية: USGS (مرصد محلي) ثم GDACS ثم EONET — بركان واحد لا يُحسب مرتين */
function allVolcanoItems(ok) {
  const seen = new Set();
  const out = [];
  const add = (list) => {
    for (const it of list) {
      if (it.lat === null || seen.has(it.key)) continue;
      seen.add(it.key);
      out.push(it);
    }
  };
  if (ok.hans) add(volcanoStore.hans.items);
  if (ok.gdacs) add(volcanoStore.gdacs.items);
  if (ok.eonet) add(volcanoStore.eonet.items);
  return out;
}

async function volcanoStatusFor(lat, lon) {
  const now = Date.now();
  const e = volcanoStore.eonet;
  const h = volcanoStore.hans;
  const g = volcanoStore.gdacs;
  const fresh = (s) => !!(s.lastGoodAt && now - s.lastGoodAt <= VOLCANO_STALE_MS);
  const ok = { eonet: fresh(e), hans: fresh(h), gdacs: fresh(g) };

  /* EONET "صالح كمصدر نشاط حالي" فقط إن كان أحدث تقرير فيه حديثًا */
  const eonetCurrent = ok.eonet && e.newestAgeDays !== null && e.newestAgeDays <= EONET_CURRENT_DAYS;

  const sources = [
    { id: "gdacs", name: "GDACS", ok: ok.gdacs, updatedAt: g.lastGoodAt, count: g.count },
    { id: "usgs", name: "USGS HANS", ok: ok.hans, updatedAt: h.lastGoodAt, count: h.count },
    {
      id: "eonet", name: "NASA EONET", ok: ok.eonet, stale: ok.eonet && !eonetCurrent,
      newestAgeDays: e.newestAgeDays === null ? null : Math.round(e.newestAgeDays),
      updatedAt: e.lastGoodAt, count: e.count
    }
  ];
  const lastGoodAt = Math.max(e.lastGoodAt || 0, h.lastGoodAt || 0, g.lastGoodAt || 0) || null;

  if (!ok.eonet && !ok.hans && !ok.gdacs) return { state: "unavailable", sources, lastGoodAt };

  const items = allVolcanoItems(ok).map((it) => ({
    ...it,
    dist: haversineKm(lat, lon, it.lat, it.lon),
    current: it.official || it.ageDays <= EONET_CURRENT_DAYS
  }));

  const near = items.filter((x) => x.dist <= 1500 && x.current).sort((a, b) => a.dist - b.dist).slice(0, 3);
  for (const it of near) it.wind = await windTowardUser(it, lat, lon);

  let best = null;
  for (const it of items) {
    it.level = volcanoItemLevel(it, it.dist, !!(it.wind && it.wind.toward));
    if (it.level > 0 && (!best || it.level > best.level || (it.level === best.level && it.dist < best.dist))) {
      best = it;
    }
  }

  /* التغطية: نقول "طبيعي" فقط إن كان لدينا مصدر حالي يغطي موقع المستخدم:
     GDACS (عالمي)، أو EONET حديث، أو USGS لمستخدم داخل مناطق أمريكا */
  const covered = ok.gdacs || eonetCurrent || (ok.hans && inUSRegion(lat, lon));
  if (!best && !covered) return { state: "unavailable", sources, lastGoodAt };

  const currentItems = items.filter((x) => x.current);
  const nearestAny = currentItems.length ? currentItems.reduce((a, b) => (a.dist <= b.dist ? a : b)) : null;

  return {
    state: "ok",
    level: best ? best.level : 0,
    official: best ? best.official : false,
    volcano: best ? publicVolcano(best) : null,
    nearest: nearestAny ? publicVolcano(nearestAny) : null,
    totalActive: currentItems.length,
    partial: !(ok.gdacs && ok.hans),
    sources,
    updatedAt: lastGoodAt
  };
}

app.get("/volcano-status", async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);

  if (!validCoord(lat, lon)) {
    return res.status(400).json({ state: "error", error: "lat/lon غير صالحة" });
  }

  try {
    if (!volcanoStore.updatedAt || Date.now() - volcanoStore.updatedAt > VOLCANO_REFRESH_MS) {
      await refreshVolcanoData();
    }
    res.json(await volcanoStatusFor(lat, lon));
  } catch (e) {
    res.status(500).json({ state: "unavailable", error: "internal" });
  }
});

/* إشعارات البراكين: مرة واحدة لكل بركان عند أول بلوغ مستوى، وتُعاد فقط عند ارتفاع المستوى.
   لا نرسل المستوى 1 (تنبيه) إلا من USGS الرسمي، لتجنب الإزعاج. */
async function checkVolcanoes() {
  try {
    await refreshVolcanoData();
    const liveIds = new Set(
      volcanoStore.eonet.items.concat(volcanoStore.hans.items, volcanoStore.gdacs.items).map((x) => x.id)
    );
    let changed = false;

    for (const key of Object.keys(subscriptions)) {
      const entry = subscriptions[key];
      if (!entry || !entry.settings || !entry.settings.alerts || entry.settings.volcano === false) continue;

      entry.riskState = entry.riskState || {};
      const st = entry.riskState;

      for (const k of Object.keys(st)) {
        if (k.startsWith("vol_") && !liveIds.has(k.slice(4))) {
          delete st[k];
          changed = true;
        }
      }

      const s = await volcanoStatusFor(entry.lat, entry.lon);
      if (s.state !== "ok" || !s.volcano || s.level < 1) continue;
      if (s.level === 1 && s.volcano.source !== "USGS HANS") continue;

      const kk = "vol_" + s.volcano.id;
      const prev = Number(st[kk]) || 0;
      if (s.level <= prev) continue;

      const lang = langOf(entry);
      const Lm = MSG2[lang];
      const res = await sendPush(
        entry,
        Lm.volcTitle(VOLC_LEVEL_NAMES[lang][s.level]),
        Lm.volcBody({
          name: s.volcano.name,
          country: s.volcano.country,
          dist: s.volcano.distKm,
          official: s.volcano.official,
          source: s.volcano.source,
          alertLevel: s.volcano.alertLevel,
          windToward: !!(s.volcano.wind && s.volcano.wind.toward)
        }),
        kk
      );

      if (res === "expired") {
        delete subscriptions[key];
        changed = true;
      } else if (res === true) {
        st[kk] = s.level;
        changed = true;
      }
    }

    if (changed) saveSubs(subscriptions);
  } catch (e) {
    console.error("volcano check failed", e.message);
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

  /* كل 30 دقيقة: البراكين */
  cron.schedule("*/30 * * * *", () => {
    checkVolcanoes();
  });

  /* فحص أولي عند إقلاع الخادم */
  checkWeatherForAll();
  checkEarthquakes();
  setTimeout(checkVolcanoes, 5000);
}

if (require.main === module) {
  start();
}

module.exports = {
  parseEonet,
  parseHans,
  parseGdacs,
  SERVER_VERSION,
  normName,
  volcanoItemLevel,
  volcanoStatusFor,
  refreshVolcanoData,
  checkVolcanoes,
  volcanoStore,
  buildDailyBulletin,
  hourIndexFrom,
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
