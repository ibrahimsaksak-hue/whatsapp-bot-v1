const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const express = require('express');
const fs = require('fs');
const path = require('path');

// ─── مفتاح الذكاء الاصطناعي ───────────────────────────────────────────────────
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  console.error('❌ GEMINI_API_KEY غير موجود!');
  process.exit(1);
}

// ─── نماذج Gemini ─────────────────────────────────────────────────────────────
const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);

const textModel = genAI.getGenerativeModel({
  model: 'gemini-2.5-flash',
  systemInstruction: `أنت مساعد ذكي ومتطور يعمل عبر واتساب. قواعدك:
- أجب دائماً باللغة التي كتب بها المستخدم (عربي/إنجليزي/فرنسي...)
- كن ودوداً ومحترفاً ومختصراً في ردودك
- استخدم الإيموجي بشكل طبيعي لجعل الردود أكثر حيوية
- إذا سُئلت عن معادلات رياضية، اشرح خطوة بخطوة
- إذا سُئلت عن أكواد برمجية، استخدم تنسيق واضح
- تذكر سياق المحادثة وأشر إلى الرسائل السابقة عند الضرورة`
});

const visionModel = genAI.getGenerativeModel({
  model: 'gemini-2.5-flash',
  systemInstruction: `أنت خبير في تحليل الصور بدقة عالية. عند رؤية أي صورة:
- اشرح بالتفصيل ما تراه
- إذا كانت صورة مسألة أو تمرين: حلّه خطوة بخطوة
- إذا كانت وثيقة أو نص: اقرأه وحلله
- إذا كانت صورة طبية: قدّم معلومات عامة وانصح بمراجعة الطبيب
- إذا كانت صورة طعام: قدّر السعرات الحرارية والقيمة الغذائية
- إذا كانت صورة مكان: حدّد المكان إن أمكن وأعطِ معلومات عنه
- أجب باللغة التي يكتب بها المستخدم`
});

// ─── تاريخ المحادثات ──────────────────────────────────────────────────────────
const conversationHistory = new Map();
const MAX_HISTORY = 10;
let botStatus = 'يتصل...';

function getUserHistory(userId) {
  if (!conversationHistory.has(userId)) conversationHistory.set(userId, []);
  return conversationHistory.get(userId);
}

function addToHistory(userId, role, text) {
  const history = getUserHistory(userId);
  history.push({ role, parts: [{ text }] });
  if (history.length > MAX_HISTORY * 2) history.splice(0, 2);
}

// ─── Express Health Check (يشتغل مستقل عن WhatsApp) ─────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (_req, res) => {
  res.json({
    status: '🟢 يعمل',
    bot: 'WhatsApp AI Bot',
    whatsapp: botStatus,
    model: 'Gemini 2.5 Flash',
    uptime: Math.floor(process.uptime()) + ' ثانية',
    users_active: conversationHistory.size,
    time: new Date().toLocaleString('ar-SA')
  });
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => {
  console.log(`✅ Health check server يعمل على البورت ${PORT}`);
});

// ─── مسار الجلسة الصحيح (مطلق دائماً) ─────────────────────────────────────────
const SESSION_DATA_PATH = path.join(__dirname, 'session');
const CHROME_USER_DATA_DIR = path.join(SESSION_DATA_PATH, 'session');

// ─── حذف ملفات قفل Chrome قبل كل تشغيل ──────────────────────────────────────
function cleanChromeLocks() {
  const lockNames = ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort'];
  const dirsToScan = [
    CHROME_USER_DATA_DIR,
    path.join(CHROME_USER_DATA_DIR, 'Default'),
    path.join(__dirname, 'session', 'chrome-data'),
    path.join(process.cwd(), 'session', 'session'),
  ];
  for (const dir of dirsToScan) {
    if (!fs.existsSync(dir)) continue;
    for (const name of lockNames) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) {
        try {
          fs.rmSync(full, { force: true });
          console.log(`🔓 حُذف: ${full}`);
        } catch (_) {}
      }
    }
  }
  console.log(`📂 مسار الجلسة: ${CHROME_USER_DATA_DIR}`);
}

// ─── مسار Chrome ──────────────────────────────────────────────────────────────
const CHROMIUM_PATH = '/nix/store/qa9cnw4v5xkxyip6mb9kxqfq1z4x2dx1-chromium-138.0.7204.100/bin/chromium';

// ─── بناء Client واتساب ───────────────────────────────────────────────────────
function createClient() {
  return new Client({
    authStrategy: new LocalAuth({ dataPath: './session' }),
    puppeteer: {
      headless: true,
      executablePath: CHROMIUM_PATH,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ]
    }
  });
}

let client = createClient();
let restartTimeout = null;
let restartCount = 0;

// ─── إعادة تشغيل تلقائية ─────────────────────────────────────────────────────
function scheduleRestart(delaySec = 10) {
  if (restartTimeout) return;
  restartCount++;
  const delay = Math.min(delaySec * restartCount, 120) * 1000;
  console.log(`🔄 إعادة التشغيل بعد ${delay / 1000} ثانية... (محاولة #${restartCount})`);
  botStatus = `إعادة تشغيل #${restartCount}...`;
  restartTimeout = setTimeout(async () => {
    restartTimeout = null;
    try { await client.destroy(); } catch (_) {}
    cleanChromeLocks();
    client = createClient();
    attachEvents();
    client.initialize();
  }, delay);
}

// ─── بناء السياق النصي من التاريخ ────────────────────────────────────────────
function buildContextPrompt(userId, userMessage) {
  const history = getUserHistory(userId);
  if (history.length === 0) return userMessage;
  let context = 'سياق المحادثة السابقة:\n';
  for (const entry of history) {
    const role = entry.role === 'user' ? 'المستخدم' : 'المساعد';
    const text = entry.parts?.[0]?.text || '';
    context += `${role}: ${text}\n`;
  }
  context += `\nالرسالة الحالية من المستخدم: ${userMessage}`;
  return context;
}

// ─── الرد بالذكاء الاصطناعي ──────────────────────────────────────────────────
async function getAIResponse(userId, userMessage, imageData = null, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      let responseText;

      if (imageData) {
        const parts = [
          { text: userMessage || 'حلّل هذه الصورة بالتفصيل' },
          { inlineData: { data: imageData.data, mimeType: imageData.mimeType } }
        ];
        const result = await visionModel.generateContent(parts);
        responseText = result.response.text();
        addToHistory(userId, 'user', `[صورة] ${userMessage || ''}`);
        addToHistory(userId, 'model', responseText);
      } else {
        const promptWithContext = buildContextPrompt(userId, userMessage);
        const result = await textModel.generateContent(promptWithContext);
        responseText = result.response.text();
        addToHistory(userId, 'user', userMessage);
        addToHistory(userId, 'model', responseText);
      }

      return responseText;

    } catch (error) {
      const is429 = error.message?.includes('429');
      const retryMatch = error.message?.match(/Please retry in (\d+(\.\d+)?)s/);
      const waitSec = retryMatch ? Math.ceil(parseFloat(retryMatch[1])) : 35;

      if (is429 && attempt < retries) {
        console.log(`⏳ حصة API، انتظار ${waitSec}ث (محاولة ${attempt + 1}/${retries})...`);
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }

      console.error(`❌ خطأ Gemini (محاولة ${attempt}):`, error.message?.substring(0, 150));
      if (is429) return '⚠️ الخادم مشغول، أعد المحاولة بعد دقيقة.';
      return '❌ حدث خطأ تقني، يرجى المحاولة مرة أخرى.';
    }
  }
}

// ─── الأوامر الخاصة ───────────────────────────────────────────────────────────
function handleCommand(userId, command) {
  switch (command.trim().toLowerCase()) {
    case '!مسح':
    case '!clear':
      conversationHistory.delete(userId);
      return '🗑️ تم مسح تاريخ المحادثة، نبدأ من جديد!';
    case '!مساعدة':
    case '!help':
      return `🤖 *أوامر البوت:*

📸 *تحليل الصور:* أرسل أي صورة وسأحللها
🗑️ *!مسح / !clear* - مسح تاريخ المحادثة
ℹ️ *!مساعدة / !help* - عرض هذه القائمة

*ما يمكنني مساعدتك به:*
• حل المسائل والتمارين 📚
• تحليل الصور ووصفها 🖼️
• كتابة وتصحيح الأكواد 💻
• الإجابة على أسئلة عامة 🌍
• تحليل النصوص والوثائق 📄`;
    default:
      return null;
  }
}

// ─── ربط أحداث الواتساب ───────────────────────────────────────────────────────
function attachEvents() {
  client.on('qr', (qr) => {
    console.log('\n📱 امسح رمز QR للاتصال:\n');
    qrcode.generate(qr, { small: true });
    botStatus = 'في انتظار مسح QR';
  });

  client.on('authenticated', () => {
    console.log('🔐 تم التحقق من الهوية!');
    botStatus = 'تم التحقق';
  });

  client.on('ready', () => {
    restartCount = 0;
    botStatus = 'متصل ✅';
    console.log('✅ البوت متصل ويعمل!');
    console.log('🤖 Gemini 2.5 Flash جاهز للردود الذكية وتحليل الصور\n');
  });

  client.on('auth_failure', (msg) => {
    console.error('❌ فشل المصادقة:', msg);
    botStatus = 'فشل المصادقة';
    scheduleRestart(15);
  });

  client.on('disconnected', (reason) => {
    console.log('⚠️ انقطع الاتصال:', reason);
    botStatus = 'منقطع';
    scheduleRestart(10);
  });

  client.on('message_create', async (message) => {
    if (message.fromMe) return;

    const userId = message.from;
    const userText = (message.body || '').trim();
    const msgType = message.type;

    const ignoredTypes = ['call_log', 'e2e_notification', 'notification_template', 'poll_creation'];
    if (ignoredTypes.includes(msgType)) return;

    console.log(`📨 [${msgType}] من ${userId.split('@')[0]}: ${userText.substring(0, 60) || '[بدون نص]'}`);

    if (userText.startsWith('!')) {
      const commandReply = handleCommand(userId, userText);
      if (commandReply) { await message.reply(commandReply); return; }
    }

    try {
      const chat = await message.getChat();
      await chat.sendStateTyping();

      let imageData = null;
      if (message.hasMedia && ['image', 'document', 'sticker'].includes(msgType)) {
        try {
          const media = await message.downloadMedia();
          if (media && media.mimetype?.startsWith('image/')) {
            imageData = { data: media.data, mimeType: media.mimetype };
            console.log(`🖼️ صورة [${media.mimetype}]`);
          }
        } catch (mediaErr) {
          console.error('⚠️ خطأ تحميل الصورة:', mediaErr.message);
        }
      }

      if (!userText && !imageData && ['ptt', 'audio', 'video'].includes(msgType)) {
        await message.reply('⚠️ لا أستطيع معالجة الرسائل الصوتية، يرجى إرسال نص أو صورة.');
        return;
      }

      if (!userText && !imageData) return;

      const aiReply = await getAIResponse(userId, userText, imageData);
      if (aiReply) {
        await message.reply(aiReply);
        console.log(`✅ ردّ على ${userId.split('@')[0]}: ${aiReply.substring(0, 60)}...`);
      }
    } catch (err) {
      console.error('❌ خطأ عام:', err.message);
      try { await message.reply('❌ حدث خطأ، يرجى إعادة المحاولة.'); } catch (_) {}
    }
  });
}

// ─── حماية العملية من الانهيار الكامل ────────────────────────────────────────
process.on('uncaughtException', (err) => {
  console.error('🚨 خطأ غير متوقع:', err.message);
  scheduleRestart(10);
});

process.on('unhandledRejection', (reason) => {
  const msg = String(reason);
  console.error('🚨 وعد مرفوض:', msg.substring(0, 200));
  scheduleRestart(10);
});

// ─── تشغيل البوت ──────────────────────────────────────────────────────────────
console.log('🚀 تشغيل بوت واتساب الذكي...');
console.log('🌐 Chrome: Chromium 138');
console.log('⏳ يرجى الانتظار...\n');

cleanChromeLocks();
attachEvents();
client.initialize();

// ─── إيقاف نظيف ──────────────────────────────────────────────────────────────
async function shutdown() {
  console.log('\n🛑 إيقاف البوت...');
  if (restartTimeout) clearTimeout(restartTimeout);
  try { await client.destroy(); } catch (_) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
