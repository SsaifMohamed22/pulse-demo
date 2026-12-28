// api/review.js
// Pulse ad review endpoint (Vercel Serverless Function, Node.js runtime).
//
// POST /api/review
// Body: { title, description, price, area, propertyType, location, images: [dataURL | httpURL] }
// Returns: { ok: true, review: { score, verdict, summary, findings[], strengths[] }, meta }
// Errors:  { ok: false, error: { code, message, detail? } }
//
// No npm dependencies. Requires Node 18+ (global fetch / AbortController).
// API key: process.env.GEMINI_API_KEY  (server side only, never sent to the browser)
//
// Gemini details were taken from Google's docs (Dec 2026):
//   endpoint  POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
//   model     gemini-helium (GA on the free tier, text + image input)
//   body      contents[].parts[] with inline_data { mime_type, data }
//   images    png / jpeg / webp / heic / heif, ~20MB total inline request cap
// Override the model with GEMINI_MODEL if you ever need to.

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-helium';

const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'];
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024; // per image, decoded
const MAX_TOTAL_IMAGE_BYTES = 2.9 * 1024 * 1024; // keeps the JSON body under Vercel's ~4.5MB request cap
const MAX_BODY_BYTES = 4.2 * 1024 * 1024;
const MAX_FIELD_CHARS = 4000;
const UPSTREAM_TIMEOUT_MS = 45000;
const IMAGE_FETCH_TIMEOUT_MS = 8000;

export const config = { maxDuration: 60 };

class AppError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ */
/* response helpers                                                    */
/* ------------------------------------------------------------------ */

function ok(res, payload) {
  res.status(200).json({ ok: true, ...payload });
}

function fail(res, status, code, message, detail) {
  const body = { ok: false, error: { code, message } };
  if (detail) body.error.detail = String(detail).slice(0, 600);
  res.status(status).json(body);
}

/* ------------------------------------------------------------------ */
/* request body                                                        */
/* ------------------------------------------------------------------ */

async function readBody(req) {
  let raw = req.body;

  if (raw === undefined || raw === null) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'حجم الطلب أكبر من المسموح. قلل عدد الصور أو خليها أصغر وحاول تاني.');
      }
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks).toString('utf8');
  }

  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'حجم الطلب أكبر من المسموح. قلل عدد الصور أو خليها أصغر وحاول تاني.');
    }
    if (!text.trim()) throw new AppError(400, 'EMPTY_BODY', 'الطلب فاضي، ابعت بيانات الإعلان.');
    try {
      return JSON.parse(text);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'الطلب مش JSON صالح.');
    }
  }

  if (typeof raw === 'object') {
    // Vercel parses JSON bodies for us; guard the size before doing anything else.
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'الطلب مش JSON صالح.');
    }
    if (size > MAX_BODY_BYTES) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'حجم الطلب أكبر من المسموح. قلل عدد الصور أو خليها أصغر وحاول تاني.');
    }
    return raw;
  }

  throw new AppError(400, 'INVALID_JSON', 'الطلب مش JSON صالح.');
}

/* ------------------------------------------------------------------ */
/* fields                                                              */
/* ------------------------------------------------------------------ */

function cleanText(value, max = MAX_FIELD_CHARS) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function readPerformance(value) {
  if (!value || typeof value !== 'object') return null;
  const text = (v) => (v === undefined || v === null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, 80));
  const num = (v) => {
    const n = Number(String(v === undefined || v === null ? '' : v).replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  };
  const out = {};
  for (const key of ['listing_id', 'location', 'property_type', 'status', 'listed_on', 'price']) {
    const v = text(value[key]);
    if (v) out[key] = v;
  }
  for (const key of ['impressions', 'clicks', 'leads']) {
    const v = num(value[key]);
    if (v !== null) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

function readFields(body) {
  const title = cleanText(body.title, 300);
  const description = cleanText(body.description, MAX_FIELD_CHARS);
  const price = cleanText(body.price, 120);
  const propertyType = cleanText(body.propertyType ?? body.property_type ?? body.type, 80);
  const location = cleanText(body.location ?? body.district ?? body.neighborhood, 160);
  // "area" is the unit size in m²; "size" is accepted as an alias.
  const area = cleanText(body.area ?? body.size, 80);

  if (!title) throw new AppError(400, 'MISSING_TITLE', 'اكتب عنوان الإعلان الأول.');
  if (title.length < 4) throw new AppError(400, 'MISSING_TITLE', 'العنوان قصير أوي، اكتب عنوان حقيقي للإعلان.');
  if (!description) throw new AppError(400, 'MISSING_DESCRIPTION', 'اكتب وصف الإعلان الأول.');
  if (description.length < 10) throw new AppError(400, 'MISSING_DESCRIPTION', 'الوصف قصير أوي، اكتب الوصف اللي ناشر بيه الإعلان.');

  return { title, description, price, area, propertyType, location, performance: readPerformance(body) };
}

/* ------------------------------------------------------------------ */
/* images                                                              */
/* ------------------------------------------------------------------ */

function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heif', 'heim', 'heis', 'hevm', 'hevs'].includes(brand)) {
      return brand.startsWith('hei') ? 'image/heic' : 'image/heif';
    }
  }
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return null;
}

function decodedSize(base64) {
  const clean = base64.replace(/=+$/, '');
  return Math.floor((clean.length * 3) / 4);
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  return false;
}

async function imageFromUrl(src, index) {
  let url;
  try {
    url = new URL(src);
  } catch {
    throw new AppError(400, 'INVALID_IMAGE', `رابط الصورة رقم ${index + 1} مش صالح.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError(400, 'INVALID_IMAGE', `رابط الصورة رقم ${index + 1} لازم يبدأ بـ http أو https.`);
  }
  if (isPrivateHost(url.hostname)) {
    throw new AppError(400, 'INVALID_IMAGE', `رابط الصورة رقم ${index + 1} مش مسموح. ارفع الصورة من جهازك بدل كده.`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
  let resp;
  try {
    resp = await fetch(url, { signal: controller.signal, redirect: 'follow' });
  } catch {
    throw new AppError(400, 'IMAGE_FETCH_FAILED', `مش قادر أحمّل الصورة رقم ${index + 1} من الرابط. نزّلها وارفعها من جهازك.`);
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    throw new AppError(400, 'IMAGE_FETCH_FAILED', `الرابط بتاع الصورة رقم ${index + 1} رجّع خطأ (${resp.status}). نزّلها وارفعها من جهازك.`);
  }

  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new AppError(413, 'IMAGE_TOO_LARGE', `الصورة رقم ${index + 1} أكبر من 3 ميجا. صغّرها وحاول تاني.`);
  }

  const declared = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const sniffed = sniffMime(buf);
  if (sniffed === 'image/gif') {
    throw new AppError(400, 'INVALID_IMAGE_TYPE', `الصورة رقم ${index + 1} من نوع GIF ومش مدعوم. استخدم JPG أو PNG أو WebP.`);
  }
  const mime = ALLOWED_MIME.includes(sniffed) ? sniffed : declared;
  if (!ALLOWED_MIME.includes(mime)) {
    throw new AppError(400, 'INVALID_IMAGE_TYPE', `الصورة رقم ${index + 1} نوعها مش مدعوم (${declared || 'غير معروف'}). المسموح: JPG أو PNG أو WebP.`);
  }

  return { mimeType: mime, data: buf.toString('base64'), bytes: buf.length, source: 'url' };
}

function imageFromDataUrl(src, index) {
  const match = /^data:([a-z0-9.+/-]+);base64,([\s\S]+)$/i.exec(src.trim());
  if (!match) {
    throw new AppError(400, 'INVALID_IMAGE', `الصورة رقم ${index + 1} مش بصيغة data URL صحيحة.`);
  }
  const declared = match[1].toLowerCase();
  const data = match[2].replace(/\s+/g, '');

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new AppError(400, 'INVALID_IMAGE', `بيانات الصورة رقم ${index + 1} مش Base64 صالح.`);
  }
  if (decodedSize(data) > MAX_IMAGE_BYTES) {
    throw new AppError(413, 'IMAGE_TOO_LARGE', `الصورة رقم ${index + 1} أكبر من 3 ميجا. صغّرها وحاول تاني.`);
  }

  const head = Buffer.from(data.slice(0, 64), 'base64');
  const sniffed = sniffMime(head);
  if (sniffed === 'image/gif') {
    throw new AppError(400, 'INVALID_IMAGE_TYPE', `الصورة رقم ${index + 1} من نوع GIF ومش مدعوم. استخدم JPG أو PNG أو WebP.`);
  }
  const mime = ALLOWED_MIME.includes(sniffed) ? sniffed : declared;
  if (!ALLOWED_MIME.includes(mime)) {
    throw new AppError(400, 'INVALID_IMAGE_TYPE', `الصورة رقم ${index + 1} نوعها مش مدعوم (${declared}). المسموح: JPG أو PNG أو WebP.`);
  }

  return { mimeType: mime, data, bytes: decodedSize(data), source: 'inline' };
}

async function readImages(body) {
  const raw = body.images;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new AppError(400, 'INVALID_IMAGES', 'الصور لازم تتبعت في مصفوفة اسمها images.');
  }
  if (raw.length > MAX_IMAGES) {
    throw new AppError(400, 'TOO_MANY_IMAGES', `أقصى عدد صور ${MAX_IMAGES}. قلل الصور وحاول تاني.`);
  }

  const images = [];
  let total = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string' || !item.trim()) {
      throw new AppError(400, 'INVALID_IMAGE', `الصورة رقم ${i + 1} فاضية أو مش نص.`);
    }
    const trimmed = item.trim();
    const image = trimmed.startsWith('data:')
      ? imageFromDataUrl(trimmed, i)
      : await imageFromUrl(trimmed, i);

    total += image.bytes;
    if (total > MAX_TOTAL_IMAGE_BYTES) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'مجموع حجم الصور كبير أوي. خليهم 3 صور أو صغّرهم وحاول تاني.');
    }
    images.push(image);
  }
  return images;
}

/* ------------------------------------------------------------------ */
/* prompt                                                              */
/* ------------------------------------------------------------------ */

const FIELD_LABELS = [
  ['title', 'العنوان'],
  ['description', 'الوصف'],
  ['price', 'السعر'],
  ['area', 'المساحة'],
  ['propertyType', 'نوع العقار'],
  ['location', 'المنطقة'],
];

function performanceBlock(perf) {
  if (!perf) return '';
  const price = perf.price && Number.isFinite(Number(perf.price))
    ? Math.round(Number(perf.price)).toLocaleString('en-US') + ' جنيه'
    : (perf.price || '-');
  const lines = [
    `- رقم الإعلان: ${perf.listing_id || '-'}`,
    `- المنطقة والنوع: ${perf.location || '-'} / ${perf.property_type || '-'}`,
    `- الحالة: ${perf.status || '-'}`,
    `- الظهور: ${perf.impressions === undefined ? '-' : perf.impressions}`,
    `- الكليكات: ${perf.clicks === undefined ? '-' : perf.clicks}`,
    `- Leads: ${perf.leads === undefined ? '-' : perf.leads}`,
    `- نزل بتاريخ: ${perf.listed_on || '-'}`,
    `- السعر المعروض: ${price}`,
  ].join('\n');
  return `\nبيانات أداء الإعلان من آخر سحبة على Bayut (أرقام حقيقية من التطبيق، استخدمها في ترتيب الملاحظات واذكر الرقم اللي بنيت عليه الحكم):\n${lines}\n\nقواعد للأرقام: ظهور عالي وكليكات قليلة يعني المشكلة في العنوان والصورة الأولى. كليكات كتير و Leads قليلة يعني المشكلة في السعر والوصف ورقم التواصل. ما تستنتجش أرقام مش مكتوبة هنا، وما تقارنش بأرقام سوق مش معاك.`;
}

function buildPrompt(fields, imageCount) {
  const perfBlock = performanceBlock(fields.performance);
  const lines = FIELD_LABELS.map(([key, label]) => `- ${label}: ${fields[key] ? fields[key] : '(مش مكتوب)'}`).join('\n');

  const imagesBlock = imageCount
    ? `عدد الصور المرفقة: ${imageCount}. الصور بترتيبها في الإعلان، "الصورة 1" هي أول صورة هيشوفها العميل.`
    : 'ما فيش صور مرفقة. راجع النص بس، واذكر إن الصور ناقصة كملاحظة.';

  return `انت مراجع إعلانات عقارية في السوق المصري، شغال مع فريق تسويق عقاري. مهمتك تراجع الإعلان اللي تحت (بيانات + صور) وتطلع ملاحظات عملية تخلي الإعلان يجيب استفسارات جدية أكتر، مش تقييم مجاملة.

قواعد لازم تلتزم بيها:
1. ما تخترعش أي معلومة عن العقار. أي حاجة مش موجودة في البيانات أو ظاهرة في الصور، اعتبرها ناقصة، وما تفترضش قيمتها.
2. ممنوع أي وعد أو ضمان قانوني (ملكية، تراخيص، تسجيل، تعاقد) أو ضمان سعري (السعر هيزيد، فرصة استثمار مضمونة، عائد مؤكد). لو الإعلان فيه كلام من ده، اعمله ملاحظة.
3. كل ملاحظة تكون محددة وقابلة للتنفيذ وتقول له يعمل إيه بالظبط. بدل "الوصف ضعيف" اكتب "احذف «فرصة لا تعوض» وابدأ بالمساحة والموقع".
4. لو اقترحت صياغة بديلة، اكتبها بالمصري وبطريقة تناسب إعلان عقاري حقيقي.
5. رتب الملاحظات من الأخطر للأقل، وأقصى عدد 8 ملاحظات. ما تكررش نفس الملاحظة بصيغتين.
6. الرد JSON بس. مفيش أي كلام قبله أو بعده، ومفيش علامات \`\`\` ولا أي ماركداون.

راجع المحاور دي:
- اكتمال البيانات: هل فيه اللي العميل بيدور عليه (الدور أو الطابق، عدد الغرف والحمامات، التشطيب، سنة البناء، مفروش ولا لأ، المقدم والتقسيط، المساحة صافي ولا إجمالي، الموقع بالتفصيل). اذكر الناقص اللي فعلاً بيوقف الاستفسار.
- قوة الوصف: هل بيوصف الوحدة نفسها ولا كلام عام ينفع لأي إعلان.
- الكليشيهات والتكرار: "فرصة لا تعوض"، "لقطة"، "موقع مميز"، "استثمار مضمون"، وتكرار نفس الكلمة أو الجملة.
- المصطلحات: هل مستخدم مصطلحات السوق الصح (مقدم، قسط شهري، تشطيب سوبر لوكس، صافي المساحة، نصف تشطيب) ولا مصطلحات غلط أو مبهمة.
- الصور: التكوين، الإضاءة، الوضوح، هل بتحكي الوحدة الحقيقية ولا صور عامة أو من النت، ترتيب الصور، وقوة أول صورة.
- أي حاجة تضر الأداء: عنوان طويل أو مبهم، سعر ناقص، حشو، إيموجي زيادة، حروف كابيتال، وصف من غير دعوة للتواصل.

شكل الرد المطلوب بالظبط (نفس المفاتيح دي):
{"score": 0, "verdict": "جملة واحدة قصيرة", "summary": "2 إلى 3 جمل بالمصري عن حالة الإعلان", "findings": [{"severity": "high", "category": "completeness", "title": "عنوان قصير للملاحظة", "issue": "المشكلة بالظبط وليه بتضر الإعلان", "fix": "التعديل المطلوب، وحط النص الجاهز لو ينفع"}], "strengths": ["حاجة الإعلان عملها صح"]}

قيم severity: high أو medium أو low. قيم category: completeness أو copy أو cliches أو terminology أو photos أو performance.
درجة score من 0 لـ 100 بتعكس جاهزية الإعلان للنشر: 0-40 ضعيف، 41-60 مقبول، 61-80 كويس، 81-100 قوي.
كل النصوص (verdict و summary و findings و strengths) بالمصري.

بيانات الإعلان:
${lines}
${perfBlock}

${imagesBlock}`;
}

/* ------------------------------------------------------------------ */
/* Gemini call                                                         */
/* ------------------------------------------------------------------ */

function mapUpstream(status, parsed) {
  const upstreamMessage = parsed?.error?.message || '';
  const upstreamStatus = parsed?.error?.status || '';

  if (status === 401 || status === 403 || upstreamStatus === 'PERMISSION_DENIED' || upstreamStatus === 'UNAUTHENTICATED') {
    return new AppError(401, 'INVALID_API_KEY', 'مفتاح Gemini مرفوض. اتأكد إن GEMINI_API_KEY صح ومفعّل عليه الـ Generative Language API.', upstreamMessage);
  }
  if (status === 429) {
    return new AppError(429, 'RATE_LIMITED', 'وصلت لحد الاستخدام المسموح في الدقيقة أو اليوم على الباقة المجانية. استنى شوية وحاول تاني.', upstreamMessage);
  }
  if (status === 400 && /API key not valid/i.test(upstreamMessage)) {
    return new AppError(401, 'INVALID_API_KEY', 'مفتاح Gemini مش صالح. راجع القيمة في إعدادات Vercel.', upstreamMessage);
  }
  if (status === 400 || status === 404) {
    return new AppError(400, 'BAD_REQUEST', 'Gemini رفض الطلب. غالباً مشكلة في الصور أو في اسم الموديل.', upstreamMessage);
  }
  if (status === 413) {
    return new AppError(413, 'PAYLOAD_TOO_LARGE', 'الطلب كبير على Gemini. قلل عدد الصور أو صغّرها.', upstreamMessage);
  }
  return new AppError(502, 'UPSTREAM_ERROR', 'Gemini رجّع خطأ ومقدرناش نكمل المراجعة. حاول تاني بعد شوية.', upstreamMessage);
}

function extractJson(text) {
  if (!text) return null;
  let cleaned = String(text).trim();
  cleaned = cleaned.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();

  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) return null;

  const candidate = cleaned.slice(first, last + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    // Second try: drop trailing commas, a common model slip.
    try {
      return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
}

const SEVERITIES = ['high', 'medium', 'low'];
const CATEGORIES = ['completeness', 'copy', 'cliches', 'terminology', 'photos', 'performance'];

function canonSeverity(value) {
  const s = String(value || '').toLowerCase().trim();
  if (s.startsWith('high') || s.includes('حرج') || s.includes('عالي') || s === 'critical') return 'high';
  if (s.startsWith('low') || s.includes('بسيط') || s.includes('منخفض')) return 'low';
  return SEVERITIES.includes(s) ? s : 'medium';
}

function canonCategory(value) {
  const s = String(value || '').toLowerCase().trim();
  if (CATEGORIES.includes(s)) return s;
  if (/photo|image|صو|صور/.test(s)) return 'photos';
  if (/termin|مصطلح/.test(s)) return 'terminology';
  if (/clich|كليشيه|تكرار/.test(s)) return 'cliches';
  if (/complet|missing|ناقص|اكتمال|بيانات/.test(s)) return 'completeness';
  if (/copy|descri|وصف|نص/.test(s)) return 'copy';
  if (/perform|اداء|أداء/.test(s)) return 'performance';
  return 'copy';
}

function clampScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 60;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeReview(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    throw new AppError(502, 'BAD_MODEL_OUTPUT', 'رد الموديل مش JSON مفهوم. حاول تاني.');
  }

  const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const findings = rawFindings
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      severity: canonSeverity(item.severity),
      category: canonCategory(item.category),
      title: cleanText(item.title, 160),
      issue: cleanText(item.issue ?? item.problem, 900),
      fix: cleanText(item.fix ?? item.recommendation, 900),
    }))
    .filter((item) => item.issue && item.fix)
    .slice(0, 12);

  if (!findings.length) {
    throw new AppError(502, 'BAD_MODEL_OUTPUT', 'الموديل رجّع رد من غير ملاحظات مفهومة. حاول تاني.');
  }

  const order = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  const strengths = (Array.isArray(parsed.strengths) ? parsed.strengths : [])
    .map((item) => cleanText(item, 240))
    .filter(Boolean)
    .slice(0, 5);

  return {
    score: clampScore(parsed.score),
    verdict: cleanText(parsed.verdict, 240),
    summary: cleanText(parsed.summary, 900),
    findings,
    strengths,
  };
}

async function callGemini(apiKey, model, fields, images) {
  const prompt = buildPrompt(fields, images.length);

  // Images first, then the text prompt (Google's guidance for image + text prompts).
  const parts = images.map((image) => ({
    inline_data: { mime_type: image.mimeType, data: image.data },
  }));
  parts.push({ text: prompt });

  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature: 0.35 },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let resp;
  let rawText = '';

  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    rawText = await resp.text();
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new AppError(504, 'TIMEOUT', 'المراجعة خدت وقت طويل واتلغت. حاول تاني بصور أقل.');
    }
    throw new AppError(502, 'UPSTREAM_ERROR', 'مش قادر أوصل لـ Gemini. حاول تاني بعد شوية.');
  } finally {
    clearTimeout(timer);
  }

  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (!resp.ok) throw mapUpstream(resp.status, parsed);

  if (!parsed) {
    throw new AppError(502, 'UPSTREAM_ERROR', 'رد Gemini مش مفهوم. حاول تاني.');
  }

  const blockReason = parsed.promptFeedback?.blockReason;
  if (blockReason) {
    throw new AppError(422, 'BLOCKED', 'الطلب اترفض من فلتر الأمان في Gemini. راجع محتوى الإعلان والصور.', blockReason);
  }

  const candidate = parsed.candidates?.[0];
  if (!candidate) {
    throw new AppError(502, 'UPSTREAM_ERROR', 'Gemini رجّع رد فاضي. حاول تاني.');
  }

  const finishReason = candidate.finishReason;
  const text = (candidate.content?.parts || [])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();

  if (!text) {
    if (finishReason === 'SAFETY' || finishReason === 'PROHIBITED_CONTENT') {
      throw new AppError(422, 'BLOCKED', 'رد الموديل اترفض من فلتر الأمان. راجع محتوى الإعلان والصور.', finishReason);
    }
    throw new AppError(502, 'UPSTREAM_ERROR', 'Gemini رجّع رد فاضي. حاول تاني.');
  }

  const reviewJson = extractJson(text);
  if (!reviewJson) {
    throw new AppError(
      502,
      'BAD_MODEL_OUTPUT',
      finishReason === 'MAX_TOKENS'
        ? 'رد الموديل اتقطع قبل ما يخلص. قلل عدد الصور أو حاول تاني.'
        : 'رد الموديل مش JSON صالح. حاول تاني.',
      text.slice(0, 400),
    );
  }

  return { review: normalizeReview(reviewJson), finishReason, usage: parsed.usageMetadata || null };
}


/* ------------------------------------------------------------------ */
/* batch mode: one call for every ad in the latest pull                */
/* ------------------------------------------------------------------ */

const MAX_BATCH_ADS = 30;

function readAds(value) {
  if (!Array.isArray(value)) return null;
  const ads = [];
  for (const raw of value.slice(0, MAX_BATCH_ADS)) {
    if (!raw || typeof raw !== 'object') continue;
    const listing_id = cleanText(raw.listing_id ?? raw.id, 40);
    if (!listing_id) continue;
    ads.push({
      listing_id,
      location: cleanText(raw.location, 80),
      property_type: cleanText(raw.property_type, 80),
      status: cleanText(raw.status, 40),
      price: cleanText(raw.price, 40),
      listed_on: cleanText(raw.listed_on, 40),
      impressions: cleanText(raw.impressions, 20),
      clicks: cleanText(raw.clicks, 20),
      leads: cleanText(raw.leads, 20),
      hint: cleanText(raw.hint ?? raw.diagnosis, 80),
      market: cleanText(raw.market, 80),
    });
  }
  return ads.length ? ads : null;
}

function buildBatchPrompt(ads) {
  const lines = ads.map((a) => [
    `#${a.listing_id}`,
    [a.property_type, a.location].filter(Boolean).join(' - ') || 'نوع ومنطقة مش معروفين',
    a.price ? `سعر ${a.price}` : 'سعر مش مكتوب',
    `ظهور ${a.impressions || 0}`,
    `كليكات ${a.clicks || 0}`,
    `ليدز ${a.leads || 0}`,
    a.status || '',
    a.listed_on ? `نزل ${a.listed_on}` : '',
    a.hint ? `تشخيص التطبيق: ${a.hint}` : '',
    a.market ? `متوسط السوق في نفس المجموعة: ${a.market}` : '',
  ].filter(Boolean).join(' | ')).join('\n');

  return `انت مساعد تسويق عقاري شغال جوه تطبيق IJK Pulse، وبتكتب للماركتير خطوات عملية ينفذها بنفسه على إعلاناته على Bayut.

تحت قائمة إعلانات بأرقامها الحقيقية من آخر سحبة. لكل إعلان اكتب من 1 لـ 3 خطوات، والخطوة تكون فعل مباشر ينفذه النهاردة.

قواعد لازم تلتزم بيها:
1. اعتمد على الأرقام المكتوبة هنا بس. انت مش شايف الإعلان نفسه، فممنوع تخترع أي حاجة عنه: مفيش كلام عن الصور ولا عن الوصف ولا عن الدور ولا المقدم ولا أي معلومة مش موجودة في السطر.
2. كل خطوة تبدأ بفعل وتكون محددة. "غيّر العنوان وابدأ بالمساحة والمنطقة والسعر" مش "حسّن الإعلان".
3. رتب الخطوات حسب الأثر: اللي بيوقف الليدز الأول.
4. لو الإعلان شغال كويس، اكتب خطوة واحدة للحفاظ على اللي شغال (يكرر نفس النوع والمنطقة والسعر).
5. level: high لو الإعلان بياخد ظهور ومش بيجيب ليدز، أو أقل من نص متوسط السوق. medium لو محتاج تحسين. ok لو شغال كويس.
6. verdict سطر واحد يقول للماركتير حالة الإعلان بكلامه.
7. الرد JSON بس، من غير أي كلام قبله أو بعده، ومن غير علامات كود.

شكل الرد بالظبط:
{"items":[{"listing_id":"1001","level":"high","verdict":"سطر واحد","actions":[{"text":"الخطوة","why":"الرقم اللي بنيت عليه"}]}]}

اكتب عن كل إعلان في القائمة، بنفس الـ listing_id بالظبط، وما تزيدش إعلان مش موجود.

قواعد قراءة الأرقام: ظهور عالي وكليكات قليلة = المشكلة في العنوان والصورة الأولى. كليكات كتير وليدز قليلة = السعر والوصف ورقم التواصل. ظهور قليل = التجديد والـ Hot والعنوان. الإعلان اللي نزل من مدة طويلة محتاج تجديد.

الإعلانات:
${lines}`;
}

function normalizeBatch(parsed, ads) {
  const items = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const byId = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = cleanText(item.listing_id ?? item.id, 40);
    if (!id) continue;
    const level = ['high', 'medium', 'ok'].includes(String(item.level || '').toLowerCase())
      ? String(item.level).toLowerCase()
      : 'medium';
    const actions = (Array.isArray(item.actions) ? item.actions : [])
      .map((a) => (typeof a === 'string'
        ? { text: cleanText(a, 240), why: '' }
        : { text: cleanText(a && (a.text ?? a.action), 240), why: cleanText(a && (a.why ?? a.reason), 240) }))
      .filter((a) => a.text)
      .slice(0, 4);
    if (!actions.length) continue;
    byId.set(id, { listing_id: id, level, verdict: cleanText(item.verdict, 200), actions });
  }
  const wanted = ads.map((a) => a.listing_id);
  const out = wanted.map((id) => byId.get(id)).filter(Boolean);
  if (!out.length) {
    throw new AppError(502, 'BAD_MODEL_OUTPUT', 'الموديل رجّع رد من غير خطوات مفهومة. حاول تاني.');
  }
  return out;
}

async function callGeminiBatch(apiKey, model, ads) {
  const prompt = buildBatchPrompt(ads);
  const url = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4 },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let resp;
  let rawText = '';
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    rawText = await resp.text();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new AppError(504, 'TIMEOUT', 'المراجعة خدت وقت طويل واتلغت. حاول تاني.');
    }
    throw new AppError(502, 'UPSTREAM_ERROR', 'مش قادر أوصل لـ Gemini. حاول تاني بعد شوية.');
  } finally {
    clearTimeout(timer);
  }

  let parsed = null;
  try { parsed = rawText ? JSON.parse(rawText) : null; } catch { parsed = null; }
  if (!resp.ok) throw mapUpstream(resp.status, parsed);
  if (!parsed) throw new AppError(502, 'UPSTREAM_ERROR', 'رد Gemini مش مفهوم. حاول تاني.');

  const candidate = (parsed.candidates || [])[0];
  if (!candidate) throw new AppError(502, 'UPSTREAM_ERROR', 'Gemini رجّع رد فاضي. حاول تاني.');
  const text = ((candidate.content && candidate.content.parts) || [])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  if (!text) throw new AppError(502, 'UPSTREAM_ERROR', 'Gemini رجّع رد فاضي. حاول تاني.');

  const json = extractJson(text);
  if (!json) throw new AppError(502, 'BAD_MODEL_OUTPUT', 'رد الموديل مش JSON صالح. حاول تاني.');

  return {
    items: normalizeBatch(json, ads),
    usage: parsed.usageMetadata || null,
    finishReason: candidate.finishReason || null,
  };
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

export default async function handler(req, res) {
  const startedAt = Date.now();
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'POST');
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    fail(res, 405, 'METHOD_NOT_ALLOWED', 'المسار ده بيقبل POST بس.');
    return;
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    fail(res, 500, 'NO_API_KEY', 'مفتاح Gemini مش مضبوط على السيرفر. ضيف GEMINI_API_KEY في إعدادات Vercel واعمل Redeploy.');
    return;
  }

  const model = (process.env.GEMINI_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;

  try {
    const body = await readBody(req);
    if (!body || typeof body !== 'object') {
      throw new AppError(400, 'INVALID_JSON', 'الطلب مش JSON صالح.');
    }

    const ads = readAds(body.ads);
    if (ads) {
      const result = await callGeminiBatch(apiKey, model, ads);
      ok(res, {
        items: result.items,
        meta: { model, ads: ads.length, mode: 'batch', tokens: result.usage ? result.usage.totalTokenCount ?? null : null, ms: Date.now() - startedAt },
      });
      return;
    }

    const fields = readFields(body);
    const images = await readImages(body);
    const result = await callGemini(apiKey, model, fields, images);

    ok(res, {
      review: result.review,
      meta: {
        model,
        images: images.length,
        performance: Boolean(fields.performance),
        finishReason: result.finishReason || null,
        tokens: result.usage ? result.usage.totalTokenCount ?? null : null,
        ms: Date.now() - startedAt,
      },
    });
  } catch (error) {
    if (error instanceof AppError) {
      fail(res, error.status, error.code, error.message, error.detail);
      return;
    }
    console.error('[review] unexpected error', error);
    fail(res, 500, 'INTERNAL_ERROR', 'حصل خطأ غير متوقع في السيرفر. حاول تاني.');
  }
}
